import fs from "node:fs";
import OpenAI from "openai";
import { config } from "../config.js";
import { callWithRetry } from "../lib/apiRetry.js";
import { toSegments } from "../lib/segments.js";
import * as gemini from "./transcribers/gemini.js";

let client;
function getClient() {
  const { apiKey, baseURL } = config.providers.whisper;
  if (!apiKey) {
    throw new Error("Set GROQ_API_KEY (or TRANSCRIBE_API_KEY for another provider) to enable transcription");
  }
  // Retries are handled by callWithRetry so they can be reported.
  client ??= new OpenAI({ apiKey, baseURL, maxRetries: 0 });
  return client;
}

/**
 * How the audio must be cut for a provider: `maxBytes` per upload (most hosted
 * Whisper endpoints cap uploads at 25 MB) and `maxSec` per request (or none).
 */
export function uploadLimits(provider) {
  return provider === "gemini"
    ? { maxBytes: Infinity, maxSec: gemini.MAX_CHUNK_SEC }
    : { maxBytes: config.providers.whisper.maxUploadBytes, maxSec: undefined };
}

// A self-hosted Whisper on CPU can take minutes per chunk.
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

const WORDLIKE = /[\p{L}\p{N}]/u;
const MARKS_AFTER = /^[^\s\p{L}\p{N}]*/u;

/**
 * Pair each timed word with its stretch of the segment's text, so it keeps the
 * text's punctuation and spacing (some APIs strip punctuation from words).
 * Returns null when the words and the text don't line up.
 */
function alignWords(text, words) {
  const out = [];
  let from = 0;
  for (const w of words) {
    const word = w.word?.trim();
    if (!word) continue;
    const at = text.indexOf(word, from);
    if (at < 0 || WORDLIKE.test(text.slice(from, at))) return null;
    const to = at + word.length + MARKS_AFTER.exec(text.slice(at + word.length))[0].length;
    const piece = text.slice(from, to);
    // Inside a segment, keep the text's own spacing (Thai, for one, has none between words).
    const sep = out.length ? (/^\s/.test(piece) ? " " : "") : undefined;
    out.push({ text: piece, sep, start: w.start, end: w.end });
    from = to;
  }
  if (!out.length || WORDLIKE.test(text.slice(from))) return null;
  out.at(-1).text += text.slice(from);
  return out;
}

/**
 * Re-cut Whisper's segments at pauses and sentence ends using word timestamps,
 * which are much more precise than segment times. The text comes from the
 * segments and the timing from the words. A segment whose words don't line up
 * with its text is kept as it is.
 * @param {{start: number, end: number, text: string}[]} segments in time order
 * @param {{word: string, start: number, end: number}[]} words in time order
 * @returns {{start: number, end: number, text: string}[]}
 */
export function splitAtWords(segments, words) {
  const out = [];
  let run = [];
  const flush = () => {
    out.push(...toSegments(run).map(({ start, end, text }) => ({ start, end, text })));
    run = [];
  };
  // A word belongs to the segment its midpoint falls in.
  const mid = (w) => (w.start + w.end) / 2;
  let next = 0;
  for (const seg of segments) {
    while (next < words.length && mid(words[next]) < seg.start) next++;
    const own = [];
    while (next < words.length && mid(words[next]) < seg.end) own.push(words[next++]);
    const aligned = own.length ? alignWords(seg.text, own) : null;
    if (aligned) {
      run.push(...aligned);
    } else {
      flush();
      out.push({ start: seg.start, end: seg.end, text: seg.text.trim() });
    }
  }
  flush();
  return out;
}

/**
 * Transcribe audio chunks in order and stitch them together, with timestamps.
 * Timestamps need a model that supports response_format "verbose_json"
 * (Groq's whisper-large-v3*, OpenAI's whisper-1, faster-whisper servers). Models
 * without it (gpt-4o-*-transcribe) get one segment per audio chunk.
 * Segments are re-cut at word timestamps when the API returns them.
 * With the Gemini provider, segments also carry a `speaker` label and may
 * overlap in time; see ./transcribers/gemini.js.
 * @param {{file: string, offsetSec: number, durationSec: number}[]} chunks
 * @param {{transcriber: {provider: "whisper"|"gemini", model: string}, languages?: string[],
 *   signal?: AbortSignal, onProgress?: (progress: object) => void}} opts
 *   transcriber is the model to use (see models.js). languages are ISO-639-1
 *   hints, e.g. ["en", "tl"]. Whisper takes only one, so with several it detects.
 * @returns {Promise<{text: string, language: string|null, segments: {start: number, end: number, text: string, speaker?: string}[]}>}
 */
export async function transcribe(chunks, { transcriber, languages = [], signal, onProgress = () => {} }) {
  const { provider, model } = transcriber;
  if (provider === "gemini") return gemini.transcribe(chunks, { model, languages, signal, onProgress });
  const language = languages.length === 1 ? languages[0] : undefined;
  const openai = getClient();
  const verbose = !/gpt-4o.*transcribe/i.test(model);

  const texts = [];
  const segments = [];
  let detectedLanguage = language ?? null;

  const service = `Transcription (${new URL(config.providers.whisper.baseURL).host})`;
  for (const [i, { file, offsetSec, durationSec }] of chunks.entries()) {
    // The API reports nothing while it works, so progress moves once per chunk.
    onProgress({
      fraction: chunks.length > 1 ? i / chunks.length : null,
      detail: chunks.length > 1 ? `Listening to part ${i + 1} of ${chunks.length}` : "Listening to the audio",
    });
    const res = await callWithRetry(
      (attempt) =>
        openai.audio.transcriptions.create(
          {
            file: fs.createReadStream(file),
            model,
            response_format: verbose ? "verbose_json" : "json",
            // Both are needed: segments carry the punctuated text, words the precise timing.
            ...(verbose ? { timestamp_granularities: ["word", "segment"] } : {}),
            ...(language ? { language } : {}),
            ...config.providers.whisper.extraFields,
          },
          { signal: attempt.signal },
        ),
      { service, signal, stallMs: REQUEST_TIMEOUT_MS, onRetry: (warning) => onProgress({ warning }) },
    );
    texts.push(res.text.trim());
    detectedLanguage ??= res.language ?? null;
    if (res.segments?.length) {
      const spoken = res.segments.filter((s) => s.text.trim());
      for (const s of splitAtWords(spoken, res.words ?? [])) {
        segments.push({ start: s.start + offsetSec, end: s.end + offsetSec, text: s.text });
      }
    } else if (res.text.trim()) {
      segments.push({ start: offsetSec, end: offsetSec + durationSec, text: res.text.trim() });
    }
  }

  return { text: texts.join(" ").trim(), language: detectedLanguage, segments };
}
