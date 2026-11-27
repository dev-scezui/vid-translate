import fs from "node:fs";
import OpenAI from "openai";
import { config } from "../config.js";
import { callWithRetry } from "../lib/apiRetry.js";
import * as gemini from "./transcribers/gemini.js";

let client;
function getClient() {
  if (!config.transcription.apiKey) {
    throw new Error("Set GROQ_API_KEY (or TRANSCRIBE_API_KEY for another provider) to enable transcription");
  }
  // Retries are handled by callWithRetry so they can be reported.
  client ??= new OpenAI({ apiKey: config.transcription.apiKey, baseURL: config.transcription.baseURL, maxRetries: 0 });
  return client;
}

// A self-hosted Whisper on CPU can take minutes per chunk.
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Transcribe audio chunks in order and stitch them together, with timestamps.
 * Timestamps need a model that supports response_format "verbose_json"
 * (Groq's whisper-large-v3*, OpenAI's whisper-1, faster-whisper servers). Models
 * without it (gpt-4o-*-transcribe) get one segment per audio chunk.
 * With TRANSCRIBE_PROVIDER=gemini, segments also carry a `speaker` label and may
 * overlap in time; see ./transcribers/gemini.js.
 * @param {{file: string, offsetSec: number, durationSec: number}[]} chunks
 * @param {{language?: string, signal?: AbortSignal, onProgress?: (progress: object) => void}} opts
 *   language is an ISO-639-1 hint, e.g. "es" (not used by the Gemini provider).
 * @returns {Promise<{text: string, language: string|null, segments: {start: number, end: number, text: string, speaker?: string}[]}>}
 */
export async function transcribe(chunks, { language, signal, onProgress = () => {} } = {}) {
  if (config.transcription.provider === "gemini") return gemini.transcribe(chunks, { signal, onProgress });
  const openai = getClient();
  const { model } = config.transcription;
  const verbose = !/gpt-4o.*transcribe/i.test(model);

  const texts = [];
  const segments = [];
  let detectedLanguage = language ?? null;

  const service = `Transcription (${new URL(config.transcription.baseURL).host})`;
  for (const [i, { file, offsetSec, durationSec }] of chunks.entries()) {
    // The API reports nothing while it works, so progress moves once per chunk.
    onProgress({
      fraction: chunks.length > 1 ? i / chunks.length : null,
      detail: `Waiting for ${model}` + (chunks.length > 1 ? ` · part ${i + 1} of ${chunks.length}` : ""),
    });
    const res = await callWithRetry(
      (attempt) =>
        openai.audio.transcriptions.create(
          {
            file: fs.createReadStream(file),
            model,
            response_format: verbose ? "verbose_json" : "json",
            ...(verbose ? { timestamp_granularities: ["segment"] } : {}),
            ...(language ? { language } : {}),
            ...config.transcription.extraFields,
          },
          { signal: attempt.signal },
        ),
      { service, signal, stallMs: REQUEST_TIMEOUT_MS, onRetry: (warning) => onProgress({ warning }) },
    );
    texts.push(res.text.trim());
    detectedLanguage ??= res.language ?? null;
    if (res.segments?.length) {
      for (const s of res.segments) {
        if (s.text.trim()) segments.push({ start: s.start + offsetSec, end: s.end + offsetSec, text: s.text.trim() });
      }
    } else if (res.text.trim()) {
      segments.push({ start: offsetSec, end: offsetSec + durationSec, text: res.text.trim() });
    }
  }

  return { text: texts.join(" ").trim(), language: detectedLanguage, segments };
}
