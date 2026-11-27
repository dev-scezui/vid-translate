/** The prompt, output format and response parsing that every translation provider uses. */

export const SYSTEM_PROMPT = `You translate the transcripts of online videos into subtitles.
The input comes from automatic speech recognition, split into timed segments, so it may contain recognition errors, missing punctuation, filler words and slang.
Translate each segment faithfully into the requested language: keep the speaker's meaning, tone and register, fix obvious recognition errors from context, and use natural punctuation.
Each translated segment must stay aligned with its source segment, because it is shown on screen at that segment's time. Do not merge, split, reorder or skip segments; return exactly one translation per id. If a sentence runs across segments, translate each part so it reads naturally where it falls.
Keep names, brands, handles and hashtags as they are.
The video's title, uploader and description, when given, are background only: use them to get the topic, names and terms right, and to fix recognition errors, but don't translate them or add anything from them to the segments.
A long video is translated in parts. Its notes, when given, were written from the whole transcript so that every part is translated the same way: follow them for names, terms, forms of address and gender.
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

// Descriptions can run to thousands of characters, mostly links and sponsor notes at the end.
const MAX_DESCRIPTION_CHARS = 1000;

function videoBlock(video) {
  const lines = [
    video?.title && `Title: ${video.title}`,
    video?.uploader && `Uploader: ${video.uploader}`,
    video?.description?.trim() && `Description: ${video.description.trim().slice(0, MAX_DESCRIPTION_CHARS)}`,
  ].filter(Boolean);
  return lines.length ? `About the video (background only, do not translate):\n<video>\n${lines.join("\n")}\n</video>\n\n` : "";
}

/**
 * @param {{before?: object[], after?: object[]}} context The segments just before
 *   and after this part of the transcript.
 * @param {{targetLanguage: string, sourceLanguage?: string, video?: object, notes?: string|null}} opts
 */
export function buildUserPrompt(chunk, { before = [], after = [] }, { targetLanguage, sourceLanguage, video, notes }) {
  const source = sourceLanguage ? ` from ${sourceLanguage}` : "";
  const notesBlock = notes ? `Notes on the whole video:\n<notes>\n${notes}\n</notes>\n\n` : "";
  const beforeBlock = before.length
    ? `For context only (already translated, do not include in your output), the preceding segments were:\n<context>\n${before.map((s) => s.text).join("\n")}\n</context>\n\n`
    : "";
  const afterBlock = after.length
    ? `\n\nFor context only (translated separately, do not include in your output), the segments right after these are:\n<following>\n${after.map((s) => s.text).join("\n")}\n</following>`
    : "";
  return (
    `${videoBlock(video)}${notesBlock}${beforeBlock}Translate these ${chunk.length} transcript segments${source} into ${targetLanguage}.\n` +
    // JSON.stringify leaves out `speaker` when the transcript has none.
    `<segments>\n${JSON.stringify(chunk.map((s) => ({ id: s.id, speaker: s.speaker, text: s.text })))}\n</segments>${afterBlock}`
  );
}

/*
 * Notes for a long video, which is translated in parts at the same time: one
 * request reads the whole transcript first and writes down the choices every
 * part should share.
 */
export const NOTES_PROMPT = `You prepare the transcript of an online video for translation into subtitles. The video is long, so it is translated in parts at the same time, and each translator sees only their own part. Write short notes that every translator gets, so that the parts agree:
- What the video is about, in a sentence or two.
- Who speaks, and how they address each other and the audience: which forms the target language should use, such as formal or informal "you", or honorifics.
- The gender of the speakers and of the people they talk about, where the target language marks it. Only state it when the transcript makes it clear.
- Names, recurring terms, slang and catchphrases, each with the one translation to use, or a note to keep it as it is.
The transcript comes from automatic speech recognition, so names may be misspelled: give the most likely spelling, using the video's title and description when given. Write the notes in English, in 300 words at most. Don't translate the transcript itself.`;

export const NOTES_SCHEMA = {
  type: "object",
  properties: { notes: { type: "string" } },
  required: ["notes"],
  additionalProperties: false,
};

export function buildNotesPrompt(segments, { targetLanguage, sourceLanguage, video }) {
  const source = sourceLanguage ? ` from ${sourceLanguage}` : "";
  const lines = segments.map((s) => (s.speaker ? `[${s.speaker}] ${s.text}` : s.text));
  return `${videoBlock(video)}Write the notes for translating this transcript${source} into ${targetLanguage}.\n<transcript>\n${lines.join("\n")}\n</transcript>`;
}

export const parseNotes = (json) => JSON.parse(json).notes.trim();

/** How many translations a partly streamed response has started. */
export const countTranslations = (partialJson) => partialJson.match(/"id"\s*:/g)?.length ?? 0;

/** @returns {Map<number, string>} segment id -> translation */
export function parseTranslations(json) {
  return new Map(JSON.parse(json).translations.map((t) => [t.id, t.text.trim()]));
}
