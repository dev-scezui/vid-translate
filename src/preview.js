import express from "express";
import { requireUser } from "./auth.js";
import { publicError } from "./lib/publicMessages.js";
import { validateVideoUrl } from "./lib/validateUrl.js";
import { getVideoInfo } from "./services/download.js";

/*
 * Looking up which video a link leads to, so the user can check it's the right
 * one before a job starts. Nothing is stored and no minutes are used. The job
 * that follows reuses what was looked up (see getVideoInfo).
 */

// Each lookup runs a process and isn't limited by the user's minutes, so one user can't start many at once.
const MAX_PER_USER = 3;
const CAPTION_LENGTH = 200;
const running = new Map(); // user id -> lookups in progress

const oneLine = (text) => (text ?? "").replace(/\s+/g, " ").trim();

/** The start of the description, or null when it only repeats the title (as on TikTok and Threads). */
function captionOf({ title, description }) {
  const caption = oneLine(description);
  const start = oneLine(title).replace(/(\.{3}|…)$/, "").trim();
  if (!caption || (start && caption.startsWith(start))) return null;
  return caption.length > CAPTION_LENGTH ? caption.slice(0, CAPTION_LENGTH).trimEnd() + "…" : caption;
}

export const previewRouter = express.Router();

/** POST /api/preview { url } -> { video: { title, uploader, platform, durationSec, thumbnail, caption } }, each null if unknown. */
previewRouter.post("/api/preview", requireUser, async (req, res) => {
  if (!req.body?.url) return res.status(400).json({ error: "`url` is required" });
  const userId = req.user.id;
  const count = running.get(userId) ?? 0;
  if (count >= MAX_PER_USER) return res.status(429).json({ error: "Too many links are being checked at once. Try again in a moment." });
  running.set(userId, count + 1);

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  try {
    const url = await validateVideoUrl(req.body.url);
    const info = await getVideoInfo(url, abort.signal).catch((err) => {
      if (!err.expected && !abort.signal.aborted) console.error("[preview]", err);
      throw Object.assign(new Error(publicError(err, "fetching_info")), { status: 422 });
    });
    const { title, uploader, platform, durationSec } = info;
    // The page is served over HTTPS, where a browser won't load an http: picture.
    const thumbnail = /^https:/i.test(info.thumbnail ?? "") ? info.thumbnail : null;
    res.json({ video: { title, uploader, platform, durationSec, thumbnail, caption: captionOf(info) } });
  } finally {
    const left = running.get(userId) - 1;
    if (left) running.set(userId, left);
    else running.delete(userId);
  }
});
