/** Grouping timed words into subtitle-sized segments. Shared by the transcribers. */

// Where one speaker's words are cut into separate segments.
const PAUSE_SEC = 0.8;
const MAX_SEGMENT_SEC = 10; // generous, so slow singing isn't cut mid-phrase
const MAX_SEGMENT_CHARS = 84;
const SENTENCE_END = /[.!?。！？…]$/u;
// A segment that is already long is also cut at a comma.
const CLAUSE_END = /[,;:，、；：]$/u;
const CLAUSE_CUT_CHARS = 60;
// Chinese and Japanese are written without spaces between words.
const NO_SPACE = /[　-ヿ㐀-鿿＀-￯]/u;

/**
 * Group words into segments, one speaker each. Words are kept in the order
 * given: when people talk at once, Gemini gives one speaker's sentence, then the
 * other's, so sorting by time would shuffle the two together.
 * @param {{text: string, start: number, end: number, speaker?: string, sep?: string}[]} words
 *   `sep` is what goes before the word when it joins the previous one; without
 *   it, a space, except between Chinese or Japanese characters.
 * @returns {{start: number, end: number, text: string, speaker?: string}[]}
 */
export function toSegments(words) {
  const segments = [];
  let cur = null;
  for (const w of words) {
    const text = w.text?.trim();
    if (!text) continue;
    const { start } = w;
    const end = Math.max(start, w.end);
    const sep = w.sep ?? (cur && NO_SPACE.test(cur.text.at(-1)) && NO_SPACE.test(text[0]) ? "" : " ");
    const joins =
      cur &&
      cur.speaker === w.speaker &&
      start >= cur.start &&
      start - cur.end < PAUSE_SEC &&
      end - cur.start <= MAX_SEGMENT_SEC &&
      cur.text.length + sep.length + text.length <= MAX_SEGMENT_CHARS &&
      !SENTENCE_END.test(cur.text) &&
      !(CLAUSE_END.test(cur.text) && cur.text.length >= CLAUSE_CUT_CHARS);
    if (joins) {
      cur.text += sep + text;
      cur.end = Math.max(cur.end, end);
    } else {
      cur = { start, end, text, speaker: w.speaker };
      segments.push(cur);
    }
  }
  return segments;
}
