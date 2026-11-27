/** Checking a transcript that a client sends back to be translated into another language. */

const MAX_TEXT_CHARS = 2000; // per segment
const MAX_SPEAKER_CHARS = 50;
// Fast speech is about 20 characters and a segment or two a second; the limits leave room.
const MAX_CHARS_PER_SEC = 40;
const MAX_SEGMENTS_PER_SEC = 2;
const MIN_ALLOWANCE_SEC = 60;
const SLACK_SEC = 5;

const invalid = (message) => Object.assign(new Error(message), { status: 400 });

/**
 * The segments of an earlier result, checked against that video's length so
 * the endpoint can't be used to translate any text at all.
 * @param {unknown} segments From the request body.
 * @param {number} durationSec The earlier job's video length.
 * @returns {{start: number, end: number, text: string, speaker?: string}[]}
 * @throws {Error} with status 400
 */
export function readSegments(segments, durationSec) {
  if (!Array.isArray(segments) || !segments.length) throw invalid("`segments` must be a non-empty array");
  const allowance = Math.max(durationSec, MIN_ALLOWANCE_SEC);
  if (segments.length > allowance * MAX_SEGMENTS_PER_SEC) throw invalid("There are more segments than the video could hold");

  const out = segments.map((s, i) => {
    const { start, end, text, speaker } = s ?? {};
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
      throw invalid(`segments[${i}] needs a start and an end in seconds`);
    }
    if (end > durationSec + SLACK_SEC) throw invalid(`segments[${i}] ends after the video does`);
    if (typeof text !== "string" || text.length > MAX_TEXT_CHARS) {
      throw invalid(`segments[${i}].text must be text of at most ${MAX_TEXT_CHARS} characters`);
    }
    if (speaker != null && (typeof speaker !== "string" || speaker.length > MAX_SPEAKER_CHARS)) {
      throw invalid(`segments[${i}].speaker must be a short label`);
    }
    return { start, end, text, ...(speaker != null && { speaker }) };
  });

  if (out.reduce((n, s) => n + s.text.length, 0) > allowance * MAX_CHARS_PER_SEC) {
    throw invalid("The segments have more text than the video could hold");
  }
  return out;
}
