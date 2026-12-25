/*
 * What users are told when something goes wrong. The errors themselves name the
 * tools and models behind the site, so those go to the server log and the
 * admin dashboard only.
 */

// Why a site's video couldn't be read, from yt-dlp's error text.
const LINK_PROBLEMS = [
  [/unsupported url/i, "This link isn't supported. Paste the link to a single public video."],
  // Before the sign-in check: YouTube words this one as "Sign in to confirm you're not a bot", even for public videos.
  [/not a bot|HTTP Error 429|rate-limited by/i, "The video's site is limiting our requests right now. Try again in a few minutes."],
  [/private|log ?in|sign in|cookies|members[- ]only|not authorized/i, "This video is private, or its site asks for a sign-in. Only public videos can be translated."],
  [/not available in your|geo.?restrict/i, "This video isn't available in our server's region."],
  [/no video|no media/i, "There is no video at this link."],
  [/unavailable|not available|removed|deleted|does not exist|HTTP Error 404/i, "This video isn't available. It may have been deleted."],
];

const STAGE_FAILED = {
  fetching_info: "Couldn't read this link. Check that the video is public, then try again.",
  downloading: "Couldn't download this video. Try again in a few minutes.",
  extracting_audio: "Couldn't read this video's sound.",
  transcribing: "Transcribing failed. Try again in a few minutes.",
  translating: "Translating failed. Try again in a few minutes.",
};

/** The message for a job that failed with `err` during `stage`. */
export function publicError(err, stage) {
  // Written for the user already: a limit they reached, or a link they can fix.
  if (err.expected || err.status === 402) return err.message;
  if (err.publicMessage) return err.publicMessage;
  const text = String(err.message);
  if (stage === "fetching_info" || stage === "downloading") {
    const known = LINK_PROBLEMS.find(([pattern]) => pattern.test(text));
    if (known) return known[1];
  }
  if (stage === "extracting_audio" && /does not contain any stream/i.test(text)) return "This video has no sound to translate.";
  if (stage === "transcribing" || stage === "translating") {
    const work = stage === "transcribing" ? "Transcribing" : "Translating";
    // From callWithRetry (apiRetry.js), with the wait when the service gave one.
    if (/quota is used up/.test(text)) {
      const wait = /Try again in [\dhms ]+\.$/.exec(text)?.[0];
      return `${work} is at its limit right now. ${wait ?? "Try again later."}`;
    }
    if (/declined/.test(text)) return "This video's content couldn't be translated.";
  }
  return STAGE_FAILED[stage] ?? "Something went wrong. Try again in a few minutes.";
}

/** The message for a problem the job is working around. */
export function publicWarning(warning) {
  const retry = /Retrying in \w+(?: \w+)? \(attempt \d+ of \d+\)$/.exec(warning)?.[0];
  return retry ? `This is taking longer than usual. ${retry}` : "This is taking longer than usual.";
}
