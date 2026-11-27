import Anthropic from "@anthropic-ai/sdk";
import { config } from "../../config.js";
import { callWithRetry } from "../../lib/apiRetry.js";
import {
  buildNotesPrompt, buildUserPrompt, countTranslations, NOTES_PROMPT, NOTES_SCHEMA, OUTPUT_SCHEMA, parseNotes, parseTranslations, SYSTEM_PROMPT,
} from "./shared.js";

let client;
function getClient() {
  // Resolves ANTHROPIC_API_KEY (or another configured credential) from the environment.
  client ??= new Anthropic();
  return client;
}

export const parallelRequests = 4;

/** One streamed request whose reply follows `schema`. Returns the reply's text. */
async function request({ system, user, schema }, opts) {
  const message = await callWithRetry(
    ({ signal, alive }) => {
      const stream = getClient().beta.messages.stream(
        {
          model: config.translation.model,
          max_tokens: 32000,
          system,
          output_config: {
            effort: config.translation.effort,
            format: { type: "json_schema", schema },
          },
          // If a safety classifier declines, the API retries on a fallback model
          // within the same call instead of failing the job.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          messages: [{ role: "user", content: user }],
        },
        { signal, maxRetries: 0 },
      );
      stream.on("streamEvent", alive);
      if (opts.onText) stream.on("text", (_delta, snapshot) => opts.onText(snapshot));
      return stream.finalMessage();
    },
    { service: config.translation.model, signal: opts.signal, retries: 2, stallMs: 180_000, onRetry: opts.onRetry },
  );
  if (message.stop_reason === "refusal") throw new Error("Translation was declined by the model");
  if (message.stop_reason === "max_tokens") throw new Error("Translation output was cut off");
  return message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

/** `opts.onPartial(count)` and `opts.onRetry(message)` report progress while the request runs. */
export async function translateChunk(chunk, context, opts) {
  const user = buildUserPrompt(chunk, context, opts);
  const onText = (snapshot) => opts.onPartial?.(countTranslations(snapshot));
  return parseTranslations(await request({ system: SYSTEM_PROMPT, user, schema: OUTPUT_SCHEMA }, { ...opts, onText }));
}

/** Notes on the whole transcript, shared by every part of a long video. */
export async function writeNotes(segments, opts) {
  return parseNotes(await request({ system: NOTES_PROMPT, user: buildNotesPrompt(segments, opts), schema: NOTES_SCHEMA }, opts));
}
