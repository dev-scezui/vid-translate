import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { requireAdmin, requireUser } from "./auth.js";
import { config } from "./config.js";
import { publicLink } from "./lib/embed.js";
import { addShare, deleteShare, getJobForUser, getShare, getUsage, listShares, purgeExpiredShares } from "./store.js";

/*
 * Links that let anyone watch a video with its translated subtitles, at /w/<id>.
 * The page plays the video in its own site's player; no video is stored here.
 *
 * Results aren't always stored (a plan may have no history), so the browser sends its copy back when the
 * user presses Share. Each result carries a signature (shareToken), so only text this
 * server produced can be published: nobody can put words of their own on our pages.
 */
const SHARE_DAYS = 90;
const SHARE_ID = /^[\w-]{16}$/;
const JOB_ID = /^[0-9a-f-]{36}$/i;

export const shareRouter = express.Router();

function signature({ id, sourceLanguage, targetLanguage, segments }) {
  const lines = segments.map((s) => [s?.start, s?.end, s?.text, s?.translation, s?.speaker ?? null]);
  return crypto.createHmac("sha256", config.shareKey).update(JSON.stringify([id, sourceLanguage ?? null, targetLanguage, lines])).digest("base64url");
}

/** A result with the signature that lets its user share it. */
export const withShareToken = (result) => ({ ...result, shareToken: signature(result) });

function isGenuine(result, token) {
  const expected = Buffer.from(signature(result));
  const got = Buffer.from(typeof token === "string" ? token : "");
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

/** What the owner sees of a link. */
const forOwner = ({ id, jobId, video, targetLanguage, createdAt, expiresAt }) => ({
  id, jobId, path: `/w/${id}`, title: video?.title ?? null, targetLanguage, createdAt, expiresAt,
});

/**
 * POST /api/jobs/:id/share { sourceLanguage, targetLanguage, segments, shareToken } -> { share }
 * The body is the result (or history item) as it came. Sharing it again returns the same link.
 */
shareRouter.post("/api/jobs/:id/share", requireUser, express.json({ limit: "4mb" }), async (req, res) => {
  const { sourceLanguage = null, targetLanguage, segments, shareToken } = req.body ?? {};
  if (!Array.isArray(segments) || !segments.length) return res.status(400).json({ error: "There are no subtitles to share" });
  const job = JOB_ID.test(req.params.id) && (await getJobForUser(req.params.id, req.user.id));
  if (!job || job.status !== "done") return res.status(404).json({ error: "No finished job with this id" });
  if (!isGenuine({ id: job.id, sourceLanguage, targetLanguage, segments }, shareToken)) {
    return res.status(400).json({ error: "Only an unchanged result can be shared. Translate the video again, then share it." });
  }
  try {
    const share = await addShare({
      id: crypto.randomBytes(12).toString("base64url"),
      jobId: job.id,
      userId: req.user.id,
      sourceLanguage,
      targetLanguage,
      segments,
      expiresAt: new Date(Date.now() + SHARE_DAYS * 86400_000).toISOString(),
    });
    res.status(201).json({ share: forOwner(share) });
  } catch (err) {
    if (err.code !== "PGRST205") throw err; // PostgREST: no such table
    console.error("could not share: run the latest migration (supabase db push)");
    res.status(503).json({ error: "Sharing isn't available right now." });
  }
});

/** GET /api/shares -> the user's links that still work, newest first. */
shareRouter.get("/api/shares", requireUser, async (req, res) => {
  res.json((await listShares(req.user.id)).map(forOwner));
});

async function remove(req, res, userId) {
  const deleted = SHARE_ID.test(req.params.id) && (await deleteShare(req.params.id, userId));
  if (!deleted) return res.status(404).json({ error: "Link not found" });
  res.status(204).end();
}
/** Stop sharing: the link stops working at once. */
shareRouter.delete("/api/shares/:id", requireUser, (req, res) => remove(req, res, req.user.id));
/** Take down anyone's link, for example after a copyright complaint. */
shareRouter.delete("/api/admin/shares/:id", requireAdmin, (req, res) => remove(req, res));

// ---- The public page ----------------------------------------------------------

const template = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "watch.html"), "utf8");
const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The page shows text from other people's videos, so nothing but our files and the players can run.
const POLICY = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com https://player.vimeo.com https://connect.facebook.net",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://www.tiktok.com https://www.facebook.com https://web.facebook.com " +
    "https://www.instagram.com https://www.threads.com https://platform.twitter.com",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The policy for a page with a Google ad. Ads come from domains that keep changing, so
 * AdSense only works with this kind (https://support.google.com/adsense/answer/16283098):
 * our own scripts carry a nonce, and only they and what they load can run. Browsers that
 * know nonces ignore 'unsafe-inline', https: and http:, which are there for old ones.
 */
const adPolicy = (nonce) => [
  `script-src 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval' 'unsafe-inline' https: http:`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HEADERS = {
  "X-Content-Type-Options": "nosniff",
  // YouTube's player needs to know which site it's on, but no one needs the link itself.
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Robots-Tag": "noindex",
  "Cache-Control": "no-store", // a link that is no longer shared must stop working at once
};

/** The ad to show on a shared page, or null. It depends on the plan of whoever shared it, as it is now. */
async function adsFor(share) {
  if (!share || !config.ads) return null;
  try {
    return (await getUsage(share.userId))?.showAds ? config.ads : null;
  } catch (err) {
    console.error("could not check a shared page's plan, so it has no ad:", err.message);
    return null;
  }
}

function render(share, ads, nonce) {
  const { video, targetLanguage } = share ?? {};
  const values = {
    nonce,
    title: share ? `${video?.title ?? "Video"} · ${targetLanguage} subtitles` : "Link not found",
    description: share ? `Watch this video with ${targetLanguage} subtitles.` : "This link has expired or is no longer shared.",
  };
  // Only what the page shows: not whose link it is, or which job it came from.
  const data = share && {
    title: video?.title ?? null,
    uploader: video?.uploader ?? null,
    platform: video?.platform ?? null,
    link: publicLink(video?.webpageUrl ?? share.url),
    sourceLanguage: share.sourceLanguage,
    targetLanguage,
    segments: share.segments,
    ...(ads && { ads }),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) =>
    // "<" is escaped so that no text can end the <script> it's in.
    name === "data" ? JSON.stringify(data ?? null).replaceAll("<", "\\u003c") : escapeHtml(values[name]));
}

shareRouter.get("/w/:id", async (req, res) => {
  const share = SHARE_ID.test(req.params.id) ? await getShare(req.params.id) : null;
  const ads = await adsFor(share);
  const nonce = crypto.randomBytes(16).toString("base64");
  res.status(share ? 200 : 404)
    .set({ ...HEADERS, "Content-Security-Policy": ads?.client ? adPolicy(nonce) : POLICY })
    .type("html").send(render(share, ads, nonce));
});

setInterval(() => {
  purgeExpiredShares().catch((err) => console.error("shared link purge failed:", err.message));
}, 10 * 60_000).unref();
