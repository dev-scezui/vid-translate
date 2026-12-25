import OpenAI from "openai";
import { config } from "../../config.js";
import { callWithRetry } from "../../lib/apiRetry.js";
import {
  buildNotesPrompt, buildUserPrompt, NOTES_PROMPT, NOTES_SCHEMA, OUTPUT_SCHEMA, parseNotes, parseTranslations, SYSTEM_PROMPT,
} from "./shared.js";

let client;
function getClient() {
  const { apiKey, baseURL } = config.providers.groq;
  if (!apiKey) throw new Error("Set GROQ_API_KEY to translate with Groq");
  // Retries are handled by callWithRetry so they can be reported.
  client ??= new OpenAI({ apiKey, baseURL, maxRetries: 0 });
  return client;
}

// Fewer than Claude, to stay under Groq's rate limits.
export const parallelRequests = 2;

// Groq's default limit for reasoning models (1024 tokens) would cut most replies
// off. It's sized to the request because Groq's token limits per minute are low.
// 100 lines, the most per request, stay under the lowest model limit (16,384).
const BASE_TOKENS = 4096; // reasoning, or the notes
const TOKENS_PER_LINE = 120;

/**
 * One request whose reply follows `schema`. Returns the reply's text. Not
 * streamed: Groq doesn't support that together with a schema. The model must
 * support strict structured outputs, as GPT-OSS and Qwen 3.8 do.
 */
async function request({ system, user, name, schema, lines = 0 }, opts) {
  const { model, effort } = opts.translator;
  const completion = await callWithRetry(
    ({ signal }) =>
      getClient().chat.completions.create(
        {
          model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
          max_completion_tokens: BASE_TOKENS + TOKENS_PER_LINE * lines,
          ...(effort ? { reasoning_effort: effort } : {}),
        },
        { signal },
      ),
    { service: model, signal: opts.signal, retries: 5, onRetry: opts.onRetry },
  );
  const choice = completion.choices[0];
  if (choice.finish_reason === "length") throw new Error("Translation output was cut off");
  if (choice.finish_reason === "content_filter" || choice.message.refusal) throw new Error("Translation was declined by the model");
  return choice.message.content ?? "";
}

/** `opts.onRetry(message)` reports retries. There is no partial progress, since replies aren't streamed. */
export async function translateChunk(chunk, context, opts) {
  const user = buildUserPrompt(chunk, context, opts);
  return parseTranslations(await request({ system: SYSTEM_PROMPT, user, name: "translations", schema: OUTPUT_SCHEMA, lines: chunk.length }, opts));
}

/** Notes on the whole transcript, shared by every part of a long video. */
export async function writeNotes(segments, opts) {
  return parseNotes(await request({ system: NOTES_PROMPT, user: buildNotesPrompt(segments, opts), name: "notes", schema: NOTES_SCHEMA }, opts));
}
