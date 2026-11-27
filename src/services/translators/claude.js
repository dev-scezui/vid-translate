import Anthropic from "@anthropic-ai/sdk";
import { config } from "../../config.js";
import { callWithRetry } from "../../lib/apiRetry.js";
import { buildUserPrompt, countTranslations, OUTPUT_SCHEMA, parseTranslations, SYSTEM_PROMPT } from "./shared.js";

let client;
function getClient() {
  // Resolves ANTHROPIC_API_KEY (or another configured credential) from the environment.
  client ??= new Anthropic();
  return client;
}

export const parallelRequests = 4;

/** `opts.onPartial(count)` and `opts.onRetry(message)` report progress while the request runs. */
export async function translateChunk(chunk, context, opts) {
  const message = await callWithRetry(
    ({ signal, alive }) => {
      const stream = getClient().beta.messages.stream(
        {
          model: config.translation.model,
          max_tokens: 32000,
          system: SYSTEM_PROMPT,
          output_config: {
            effort: config.translation.effort,
            format: { type: "json_schema", schema: OUTPUT_SCHEMA },
          },
          // If a safety classifier declines, the API retries on a fallback model
          // within the same call instead of failing the job.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          messages: [{ role: "user", content: buildUserPrompt(chunk, context, opts) }],
        },
        { signal, maxRetries: 0 },
      );
      stream.on("streamEvent", alive);
      stream.on("text", (_delta, snapshot) => opts.onPartial?.(countTranslations(snapshot)));
      return stream.finalMessage();
    },
    { service: config.translation.model, signal: opts.signal, retries: 2, stallMs: 180_000, onRetry: opts.onRetry },
  );
  if (message.stop_reason === "refusal") throw new Error("Translation was declined by the model");
  if (message.stop_reason === "max_tokens") throw new Error("Translation output was cut off");
  const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return parseTranslations(text);
}
