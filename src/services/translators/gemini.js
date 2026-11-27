import OpenAI from "openai";
import { config } from "../../config.js";
import { callWithRetry } from "../../lib/apiRetry.js";
import {
  buildNotesPrompt, buildUserPrompt, countTranslations, NOTES_PROMPT, NOTES_SCHEMA, OUTPUT_SCHEMA, parseNotes, parseTranslations, SYSTEM_PROMPT,
} from "./shared.js";

// Gemini is called through Google's OpenAI-compatible endpoint.
const BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

let client;
function getClient() {
  if (!config.translation.apiKey) throw new Error("Set GEMINI_API_KEY to translate with Gemini");
  // Retries are handled by callWithRetry so they can be reported.
  client ??= new OpenAI({ apiKey: config.translation.apiKey, baseURL: BASE_URL, maxRetries: 0 });
  return client;
}

// Fewer than Claude, to stay under Gemini's rate limits.
export const parallelRequests = 2;

/** One streamed request whose reply follows `schema`. Returns the reply's text. */
async function request({ system, user, name, schema }, opts) {
  const { model, effort } = config.translation;
  const { content, finish, refused } = await callWithRetry(
    async ({ signal, alive }) => {
      const stream = await getClient().chat.completions.create(
        {
          model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
          ...(effort ? { reasoning_effort: effort } : {}),
          stream: true,
        },
        { signal },
      );
      const out = { content: "", finish: "", refused: false };
      for await (const part of stream) {
        alive();
        const choice = part.choices?.[0];
        out.content += choice?.delta?.content ?? "";
        out.finish = choice?.finish_reason || out.finish;
        out.refused ||= Boolean(choice?.delta?.refusal);
        opts.onText?.(out.content);
      }
      signal.throwIfAborted(); // an aborted stream ends quietly instead of throwing
      return out;
    },
    { service: model, signal: opts.signal, retries: 5, onRetry: opts.onRetry },
  );

  if (finish === "length") throw new Error("Translation output was cut off");
  if (finish.startsWith("content_filter") || refused) throw new Error("Translation was declined by the model");
  return content;
}

/** Unusable output (empty, or not the requested JSON) gets one more try. */
async function requestParsed(task, parse, opts) {
  try {
    return parse(await request(task, opts));
  } catch (err) {
    if (!(err instanceof SyntaxError || err instanceof TypeError)) throw err;
  }
  const content = await request(task, opts);
  try {
    return parse(content);
  } catch {
    throw new Error("Gemini returned an unreadable translation");
  }
}

/** `opts.onPartial(count)` and `opts.onRetry(message)` report progress while a request runs. */
export async function translateChunk(chunk, context, opts) {
  const task = { system: SYSTEM_PROMPT, user: buildUserPrompt(chunk, context, opts), name: "translations", schema: OUTPUT_SCHEMA };
  const onText = (content) => opts.onPartial?.(countTranslations(content));
  return requestParsed(task, parseTranslations, { ...opts, onText });
}

/** Notes on the whole transcript, shared by every part of a long video. */
export async function writeNotes(segments, opts) {
  const task = { system: NOTES_PROMPT, user: buildNotesPrompt(segments, opts), name: "notes", schema: NOTES_SCHEMA };
  return requestParsed(task, parseNotes, opts);
}
