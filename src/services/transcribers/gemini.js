import fs from "node:fs/promises";
import { config } from "../../config.js";
import { callWithRetry } from "../../lib/apiRetry.js";
import { geminiLocales } from "../../lib/languages.js";
import { toSegments } from "../../lib/segments.js";

/*
 * Transcription with speaker labels, through Gemini's native API (its
 * OpenAI-compatible endpoint doesn't offer this). Each chunk is uploaded with
 * the Files API, transcribed with word timestamps, then deleted.
 */

const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

// With speaker labels on, gemini-transcribe-1 takes at most 15 minutes of audio per
// request (gemini-3.5-transcribe: 30). Parts can come out slightly over this length.
export const MAX_CHUNK_SEC = 14 * 60;

// Offsets look like "8.100s".
const seconds = (offset) => Number.parseFloat(offset ?? "0") || 0;

async function send(url, { headers, ...init }) {
  const res = await fetch(url, { ...init, headers: { "x-goog-api-key": config.providers.gemini.apiKey, ...headers } });
  if (!res.ok) {
    const body = await res.text();
    throw Object.assign(new Error(`${res.status} ${body}`), { status: res.status, headers: res.headers });
  }
  return res;
}

async function upload(audio, origin, signal) {
  const start = await send(`${origin}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(audio.length),
      "X-Goog-Upload-Header-Content-Type": "audio/mpeg",
    },
    body: JSON.stringify({ file: { display_name: "vid-translate" } }),
    signal,
  });
  const res = await send(start.headers.get("x-goog-upload-url"), {
    method: "POST",
    headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: audio,
    signal,
  });
  return (await res.json()).file;
}

/** Same arguments and result as transcribe() in ../transcribe.js (with `model` for the transcriber), plus `speaker` on each segment. */
export async function transcribe(chunks, { model, languages = [], signal, onProgress = () => {} }) {
  const { apiKey, baseURL } = config.providers.gemini;
  if (!apiKey) throw new Error("Set GEMINI_API_KEY to transcribe with Gemini");
  const { origin } = new URL(baseURL);
  const locales = geminiLocales(languages);
  const retry = { service: `Transcription (${model})`, signal, stallMs: REQUEST_TIMEOUT_MS, onRetry: (warning) => onProgress({ warning }) };

  const segments = [];
  for (const [i, { file, offsetSec, durationSec }] of chunks.entries()) {
    onProgress({
      fraction: chunks.length > 1 ? i / chunks.length : null,
      detail: chunks.length > 1 ? `Listening to part ${i + 1} of ${chunks.length}` : "Listening to the audio",
    });
    const audio = await fs.readFile(file);
    const uploaded = await callWithRetry((attempt) => upload(audio, origin, attempt.signal), retry);
    let body;
    try {
      body = await callWithRetry(async (attempt) => {
        const res = await send(`${origin}/v1beta/interactions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            input: [{ type: "audio", uri: uploaded.uri, mime_type: "audio/mpeg" }],
            generation_config: {
              transcription_config: {
                // Without codes, the API detects the languages itself.
                ...(locales.length ? { language_codes: locales } : {}),
                mode: { type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] },
              },
            },
          }),
          signal: attempt.signal,
        });
        return res.json();
      }, retry);
    } finally {
      // Don't leave the user's audio on Google's side. It expires on its own if this fails.
      await send(`${origin}/v1beta/${uploaded.name}`, { method: "DELETE", signal: AbortSignal.timeout(15_000) }).catch((err) =>
        console.warn(`could not delete the uploaded audio: ${err.message}`),
      );
    }
    if (body.status !== "completed") throw new Error(`${retry.service} did not finish (status: ${body.status})`);

    const content = (body.steps ?? []).flatMap((s) => s.content ?? []);
    const words = content.flatMap((c) => c.annotations ?? []).filter((a) => a.type === "word_info");
    const text = content.map((c) => c.text ?? "").join(" ").trim();
    if (text && !words.length) throw new Error(`${retry.service} returned no word timestamps`);
    const timed = words.map((w) => ({ text: w.text, start: seconds(w.start_offset), end: seconds(w.end_offset), speaker: w.speaker }));
    for (const s of toSegments(timed)) {
      // Speaker labels restart in every request, so tell the parts' labels apart.
      const speaker = s.speaker && chunks.length > 1 ? `${i}/${s.speaker}` : s.speaker;
      segments.push({
        start: offsetSec + Math.min(s.start, durationSec),
        end: offsetSec + Math.min(s.end, durationSec),
        text: s.text,
        speaker,
      });
    }
  }

  segments.sort((a, b) => a.start - b.start);
  // The response doesn't say which language it heard.
  return { text: segments.map((s) => s.text).join(" "), language: null, segments };
}
