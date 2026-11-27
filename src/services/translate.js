import { config } from "../config.js";
import * as claude from "./translators/claude.js";
import * as gemini from "./translators/gemini.js";

// Each provider has its own request flow: `translateChunk` and `parallelRequests`.
const PROVIDERS = { claude, gemini };

const SEGMENTS_PER_REQUEST = 100;
const CONTEXT_SEGMENTS = 5;

/**
 * Translate timed segments with the configured provider, keeping one translation
 * per segment so subtitle timing is preserved.
 * @param {{start: number, end: number, text: string}[]} segments
 * @returns {Promise<{start: number, end: number, text: string, translation: string}[]>}
 */
export async function translateSegments(segments, { targetLanguage, sourceLanguage, signal, onProgress = () => {} }) {
  const { translateChunk, parallelRequests } = PROVIDERS[config.translation.provider];
  const indexed = segments.map((s, id) => ({ ...s, id }));
  const chunks = [];
  for (let i = 0; i < indexed.length; i += SEGMENTS_PER_REQUEST) {
    chunks.push({
      items: indexed.slice(i, i + SEGMENTS_PER_REQUEST).filter((s) => s.text.trim()),
      context: indexed.slice(Math.max(0, i - CONTEXT_SEGMENTS), i),
    });
  }

  const total = chunks.reduce((sum, c) => sum + c.items.length, 0);
  const done = chunks.map(() => 0); // lines received so far, per chunk
  let reported = -1;
  function report() {
    const lines = done.reduce((a, b) => a + b, 0);
    if (lines === reported) return;
    reported = lines;
    onProgress({
      fraction: total ? lines / total : null,
      detail: `${lines} of ${total} lines` + (lines ? "" : ` · waiting for ${config.translation.model}`),
    });
  }

  const translations = new Map();
  // If one request fails, stop the others instead of letting them run on.
  const failed = new AbortController();
  const opts = {
    targetLanguage,
    sourceLanguage,
    signal: signal ? AbortSignal.any([signal, failed.signal]) : failed.signal,
    onRetry: (warning) => onProgress({ warning }),
  };
  let next = 0;
  async function worker() {
    while (next < chunks.length) {
      const index = next++;
      const { items, context } = chunks[index];
      if (!items.length) continue;
      const onPartial = (count) => {
        done[index] = Math.min(count, items.length);
        report();
      };
      let byId = await translateChunk(items, context, { ...opts, onPartial });
      // The model occasionally drops or merges a segment; retry just the missing ones once.
      const missing = items.filter((s) => !byId.get(s.id));
      if (missing.length) {
        const retry = await translateChunk(missing, context, opts);
        byId = new Map([...byId, ...retry]);
      }
      for (const [id, text] of byId) translations.set(id, text);
      onPartial(items.length);
    }
  }
  report();
  try {
    await Promise.all(Array.from({ length: Math.min(parallelRequests, chunks.length) }, worker));
  } catch (err) {
    failed.abort();
    throw err;
  }

  // Anything still missing falls back to the original text rather than failing the whole job.
  return indexed.map(({ id, ...s }) => ({ ...s, translation: translations.get(id) || s.text }));
}
