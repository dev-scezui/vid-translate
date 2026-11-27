/** The prompt, output format and response parsing that every translation provider uses. */

export const SYSTEM_PROMPT = `You translate the transcripts of online videos into subtitles.
The input comes from automatic speech recognition, split into timed segments, so it may contain recognition errors, missing punctuation, filler words and slang.
Translate each segment faithfully into the requested language: keep the speaker's meaning, tone and register, fix obvious recognition errors from context, and use natural punctuation.
Each translated segment must stay aligned with its source segment, because it is shown on screen at that segment's time. Do not merge, split, reorder or skip segments; return exactly one translation per id. If a sentence runs across segments, translate each part so it reads naturally where it falls.
Keep names, brands, handles and hashtags as they are.
Some segments name their speaker. Speakers may talk over each other, so a speaker's sentence can continue after another speaker's segment: follow each speaker's own thread, and don't put speaker labels in the translation.`;

export const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    translations: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "integer" }, text: { type: "string" } },
        required: ["id", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["translations"],
  additionalProperties: false,
};

export function buildUserPrompt(chunk, context, { targetLanguage, sourceLanguage }) {
  const source = sourceLanguage ? ` from ${sourceLanguage}` : "";
  const contextBlock = context.length
    ? `For context only (already translated, do not include in your output), the preceding segments were:\n<context>\n${context.map((s) => s.text).join("\n")}\n</context>\n\n`
    : "";
  return (
    `${contextBlock}Translate these ${chunk.length} transcript segments${source} into ${targetLanguage}.\n` +
    // JSON.stringify leaves out `speaker` when the transcript has none.
    `<segments>\n${JSON.stringify(chunk.map((s) => ({ id: s.id, speaker: s.speaker, text: s.text })))}\n</segments>`
  );
}

/** How many translations a partly streamed response has started. */
export const countTranslations = (partialJson) => partialJson.match(/"id"\s*:/g)?.length ?? 0;

/** @returns {Map<number, string>} segment id -> translation */
export function parseTranslations(json) {
  return new Map(JSON.parse(json).translations.map((t) => [t.id, t.text.trim()]));
}
