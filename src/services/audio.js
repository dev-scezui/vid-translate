import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import { run } from "../lib/exec.js";

// Each function takes an optional AbortSignal that kills the ffmpeg process.

// Mono 16 kHz at 32 kbps is plenty for speech recognition: ~14 MB per hour.
const AUDIO_ARGS = ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "32k"];
const CHUNK_SECONDS = 10 * 60;

// Cut rumble below the voice range, then even out the volume so quiet speech is
// audible. m=10 caps the boost at 20 dB, so near-silence isn't blown up into noise.
const HIGHPASS = "highpass=f=80";
const LEVEL = "dynaudnorm=f=250:g=15:p=0.95:m=10";
const CLEANUP_FILTERS = {
  off: null,
  light: [HIGHPASS, LEVEL],
  // Also reduces steady background noise (hiss, fans), tracking its level (tn=1).
  denoise: [HIGHPASS, "afftdn=nr=12:nf=-50:tn=1", LEVEL],
};

/** Strip the video track, clean up the sound and re-encode to a small speech-friendly MP3. */
export async function extractAudio(inputFile, dir, signal, { durationSec, onProgress = () => {} } = {}) {
  const out = path.join(dir, "audio.mp3");
  const filters = CLEANUP_FILTERS[config.audioCleanup];
  const args = [
    "-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-i", inputFile,
    ...(filters ? ["-af", filters.join(",")] : []),
    ...AUDIO_ARGS, out,
  ];
  await run(config.ffmpegPath, args, {
    signal,
    onLine: (line) => {
      const done = Number(/^out_time_us=(\d+)/.exec(line)?.[1]) / 1e6;
      if (Number.isNaN(done)) return;
      onProgress({
        fraction: durationSec ? Math.min(1, done / durationSec) : null,
        detail: `${Math.round(done)}s${durationSec ? ` of ${Math.round(durationSec)}s` : ""} converted`,
      });
    },
  });
  return out;
}

export async function getDuration(file) {
  const out = await run(config.ffprobePath, [
    "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file,
  ]);
  return Number.parseFloat(out) || 0;
}

/**
 * Split audio into chunks under the transcription limits: upload size, and
 * length when `maxSec` is given.
 * Returns [{ file, offsetSec }] so segment timestamps can be re-based.
 */
export async function splitForUpload(audioFile, dir, maxBytes, totalSec, signal, { maxSec = Infinity } = {}) {
  const { size } = await fs.stat(audioFile);
  if (size <= maxBytes && totalSec <= maxSec) return [{ file: audioFile, offsetSec: 0, durationSec: totalSec }];

  // A length limit allows longer parts than the size-based default.
  const chunkSec = Number.isFinite(maxSec) ? maxSec : CHUNK_SECONDS;
  const pattern = path.join(dir, "chunk_%03d.mp3");
  await run(config.ffmpegPath, [
    "-y", "-hide_banner", "-loglevel", "error", "-i", audioFile,
    "-f", "segment", "-segment_time", String(chunkSec), "-c", "copy", pattern,
  ], { signal });
  const files = (await fs.readdir(dir)).filter((f) => f.startsWith("chunk_")).sort();
  return files.map((f, i) => ({
    file: path.join(dir, f),
    offsetSec: i * chunkSec,
    durationSec: Math.min(chunkSec, totalSec - i * chunkSec),
  }));
}
