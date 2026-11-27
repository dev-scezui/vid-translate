import OpenAI from "openai";
import { config } from "../../config.js";
import { callWithRetry } from "../../lib/apiRetry.js";
import { buildUserPrompt, countTranslations, OUTPUT_SCHEMA, parseTranslations, SYSTEM_PROMPT } from "./shared.js";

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

async function request(chunk, context, opts) {
  const { model, effort } = config.translation;
  const { content, finish, refused } = await callWithRetry(
    async ({ signal, alive }) => {
      const stream = await getClient().chat.completions.create(
        {
          model,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: buildUserPrompt(chunk, context, opts) },
          ],
          response_format: { type: "json_schema", json_schema: { name: "translations", strict: true, schema: OUTPUT_SCHEMA } },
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
        opts.onPartial?.(countTranslations(out.content));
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

/** `opts.onPartial(count)` and `opts.onRetry(message)` report progress while a request runs. */
export async function translateChunk(chunk, context, opts) {
  // Unusable output (empty, or not the requested JSON) gets one more try.
  try {
    return parseTranslations(await request(chunk, context, opts));
  } catch (err) {
    if (!(err instanceof SyntaxError || err instanceof TypeError)) throw err;
  }
  const content = await request(chunk, context, opts);
  try {
    return parseTranslations(content);
  } catch {
    throw new Error("Gemini returned an unreadable translation");
  }
}
