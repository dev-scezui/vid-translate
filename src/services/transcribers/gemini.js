import fs from "node:fs/promises";
import { config } from "../../config.js";
import { callWithRetry } from "../../lib/apiRetry.js";

/*
 * Transcription with speaker labels, through Gemini's native API (its
 * OpenAI-compatible endpoint doesn't offer this). Each chunk is uploaded with
 * the Files API, transcribed with word timestamps, then deleted.
 */

const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
// Where one speaker's words are cut into separate segments.
const PAUSE_SEC = 0.8;
const MAX_SEGMENT_SEC = 10; // generous, so slow singing isn't cut mid-phrase
const MAX_SEGMENT_CHARS = 84;
const SENTENCE_END = /[.!?。！？…]$/u;
// A segment that is already long is also cut at a comma.
const CLAUSE_END = /[,;:，、；：]$/u;
const CLAUSE_CUT_CHARS = 60;
// Chinese and Japanese are written without spaces between words.
const NO_SPACE = /[　-ヿ㐀-鿿＀-￯]/u;

async function send(url, { headers, ...init }) {
  const res = await fetch(url, { ...init, headers: { "x-goog-api-key": config.transcription.apiKey, ...headers } });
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

/**
 * Group words into segments, one speaker each. Words are kept in the order the
 * API sends them: when people talk at once it gives one speaker's sentence, then
 * the other's, so sorting by time would shuffle the two together.
 */
function toSegments(words) {
  const segments = [];
  let cur = null;
  for (const w of words) {
    const text = w.text?.trim();
    if (!text) continue;
    // Offsets look like "8.100s".
    const start = Number.parseFloat(w.start_offset ?? "0") || 0;
    const end = Math.max(start, Number.parseFloat(w.end_offset ?? "0") || 0);
    const sep = cur && NO_SPACE.test(cur.text.at(-1)) && NO_SPACE.test(text[0]) ? "" : " ";
    const joins =
      cur &&
      cur.speaker === w.speaker &&
      start >= cur.start &&
      start - cur.end < PAUSE_SEC &&
      end - cur.start <= MAX_SEGMENT_SEC &&
      cur.text.length + sep.length + text.length <= MAX_SEGMENT_CHARS &&
      !SENTENCE_END.test(cur.text) &&
      !(CLAUSE_END.test(cur.text) && cur.text.length >= CLAUSE_CUT_CHARS);
    if (joins) {
      cur.text += sep + text;
      cur.end = Math.max(cur.end, end);
    } else {
      cur = { start, end, text, speaker: w.speaker };
      segments.push(cur);
    }
  }
  return segments;
}

/** Same arguments and result as transcribe() in ../transcribe.js, plus `speaker` on each segment. */
export async function transcribe(chunks, { signal, onProgress = () => {} } = {}) {
  const { apiKey, baseURL, model } = config.transcription;
  if (!apiKey) throw new Error("Set GEMINI_API_KEY to transcribe with Gemini");
  const { origin } = new URL(baseURL);
  const retry = { service: `Transcription (${model})`, signal, stallMs: REQUEST_TIMEOUT_MS, onRetry: (warning) => onProgress({ warning }) };

  const segments = [];
  for (const [i, { file, offsetSec, durationSec }] of chunks.entries()) {
    onProgress({
      fraction: chunks.length > 1 ? i / chunks.length : null,
      detail: `Waiting for ${model}` + (chunks.length > 1 ? ` · part ${i + 1} of ${chunks.length}` : ""),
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
              transcription_config: { mode: { type: "verbatim", diarization_mode: "speaker", timestamp_granularities: ["word"] } },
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
    for (const s of toSegments(words)) {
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
