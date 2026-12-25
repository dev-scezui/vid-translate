import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { config } from "./config.js";
import { validateVideoUrl } from "./lib/validateUrl.js";
import { readSpokenLanguages } from "./lib/languages.js";
import { readSegments } from "./lib/transcript.js";
import { run } from "./lib/exec.js";
import { createJob } from "./pipeline.js";
import { FORMATS } from "./lib/subtitles.js";
import {
  getJobForUser, getUsage, getUserByEmail, getUserById,
  listJobsForUser, publicConfig, setPlan, supabase,
  deleteHistory, getHistoryItem, listHistory,
} from "./store.js";
import { requireAdmin, requireUser } from "./auth.js";
import { adminRouter } from "./admin.js";
import { analyticsRouter } from "./analytics.js";
import { billingRouter } from "./billing.js";
import { previewRouter } from "./preview.js";
import { shareRouter, withShareToken } from "./share.js";
import { runHealthChecks } from "./health.js";
import { activeModels, hasKey, SOURCES, TASKS } from "./models.js";

// Express 5 forwards errors from async handlers to the error middleware.
const app = express();
app.set("trust proxy", config.trustProxy);
// Billing first: the Stripe webhook must see the raw, unparsed body.
app.use(billingRouter);
// Re-translating and sharing send a whole transcript, so those routes read their
// own body, with a larger limit, once the user is signed in.
const TRANSCRIPT_PATH = /^\/api\/jobs\/[^/]+\/(retranslate|share)$/;
const json = express.json({ limit: "16kb" });
app.use((req, res, next) => (TRANSCRIPT_PATH.test(req.path) ? next() : json(req, res, next)));
// The admin dashboard at ADMIN_PATH, and /api/admin/models. Before the static
// files, so a file in public/ can't take the dashboard's place.
app.use(adminRouter);
// Counting page views (POST /api/visit), and /api/admin/analytics.
app.use(analyticsRouter);
// Checking which video a link leads to (POST /api/preview).
app.use(previewRouter);
// Links to watch a video with its subtitles (/w/<id>), and /api/shares.
app.use(shareRouter);
const here = path.dirname(fileURLToPath(import.meta.url));
// `extensions` serves public/privacy.html at /privacy, and so on.
app.use(express.static(path.join(here, "..", "public"), { extensions: ["html"] }));
// A result being watched has its own address. The home page opens it, for its signed-in owner.
app.get("/watch/:id", (_req, res) => res.sendFile(path.join(here, "..", "public", "index.html")));
// The browser builds subtitle files with the same code the server uses.
app.get("/lib/subtitles.js", (_req, res) => res.type("text/javascript").sendFile(path.join(here, "lib", "subtitles.js")));
app.get("/lib/embed.js", (_req, res) => res.type("text/javascript").sendFile(path.join(here, "lib", "embed.js")));
app.get("/lib/languages.js", (_req, res) => res.type("text/javascript").sendFile(path.join(here, "lib", "languages.js")));
// Sign-in library for the page, served from the installed package rather than a CDN.
const supabaseJs = path.join(here, "..", "node_modules", "@supabase", "supabase-js", "dist", "umd", "supabase.js");
app.get("/lib/supabase.js", (_req, res) => res.sendFile(supabaseJs));

// ---- Public -----------------------------------------------------------------

/** GET /api/config -> what a client needs to sign in with Google, the ad unit (or null), and whether plans are for sale. */
app.get("/api/config", (_req, res) => res.json({ ...publicConfig, ads: config.ads, payments: config.payments }));

/** GET /ads.txt -> declares the AdSense account allowed to sell ads on this site. */
app.get("/ads.txt", (_req, res) => {
  if (!config.adsenseClient) return res.status(404).type("text/plain").send("");
  res.type("text/plain").send(`google.com, ${config.adsenseClient.replace(/^ca-/, "")}, DIRECT, f08c47fec0942fa0\n`);
});

// ---- Signed in (Authorization: Bearer <Supabase access token>) --------------

app.get("/api/me", requireUser, async (req, res) => {
  res.json({ user: req.user, usage: await getUsage(req.user.id) });
});

const TRACKS = new Set(["translation", "original", "bilingual"]);
const TARGET_LANGUAGE_ERROR = "`targetLanguage` must be a short string, e.g. \"English\"";
const isLanguageName = (value) => typeof value === "string" && value.length > 0 && value.length <= 50;

function fileName(result, ext, track) {
  const base = (result.video?.title ?? "video").normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "video";
  const suffix = track === "original" ? result.sourceLanguage ?? "original" : track === "bilingual" ? "bilingual" : result.targetLanguage;
  return `${base}.${String(suffix).toLowerCase().replace(/[^\w-]/g, "")}.${ext}`;
}

/**
 * POST /api/jobs
 * body: { url, targetLanguage = "English", sourceLanguage? } where sourceLanguage is an
 * ISO-639-1 code or a list of up to 3, for videos that mix languages
 *
 * The result comes back on this request:
 *  - Accept: text/event-stream -> Server-Sent Events: `job`, `status` and `progress`, then `result` or `error`
 *  - otherwise waits and returns JSON { id, video, sourceLanguage, targetLanguage, segments, shareToken }
 *  - ?format=srt|vtt|txt -> waits and returns that subtitle file as a download
 *    (&track=translation|original|bilingual, default translation)
 * Uses the video's length from the user's minutes; it is refunded if the
 * job fails or the client disconnects.
 */
app.post("/api/jobs", requireUser, async (req, res) => {
  const { url, targetLanguage = "English", sourceLanguage } = req.body ?? {};
  if (!url) return res.status(400).json({ error: "`url` is required" });
  if (!isLanguageName(targetLanguage)) return res.status(400).json({ error: TARGET_LANGUAGE_ERROR });
  const languages = readSpokenLanguages(sourceLanguage);
  const mode = resultMode(req);
  const safeUrl = await validateVideoUrl(url);
  await sendJob(req, res, mode, { url: safeUrl, targetLanguage, languages });
});

/**
 * POST /api/jobs/:id/retranslate
 * body: { targetLanguage, sourceLanguage?, segments: [{ start, end, text, speaker? }] }
 *
 * Translates an earlier job's transcript into another language, without
 * downloading or transcribing the video again. Transcripts aren't stored on
 * every plan, so the client sends back the segments it got (`text` is the
 * original). They must fit the earlier job's video length. Answers like
 * POST /api/jobs and uses the video's minutes again.
 */
app.post("/api/jobs/:id/retranslate", requireUser, express.json({ limit: "2mb" }), async (req, res) => {
  const { targetLanguage, sourceLanguage = null, segments } = req.body ?? {};
  if (!isLanguageName(targetLanguage)) return res.status(400).json({ error: TARGET_LANGUAGE_ERROR });
  if (sourceLanguage != null && !isLanguageName(sourceLanguage)) {
    return res.status(400).json({ error: "`sourceLanguage` must be a short string, e.g. \"es\" or \"spanish\"" });
  }
  const mode = resultMode(req);
  const job = /^[0-9a-f-]{36}$/i.test(req.params.id) && (await getJobForUser(req.params.id, req.user.id));
  if (!job || job.status !== "done") return res.status(404).json({ error: "No finished job with this id" });
  const from = { jobId: job.id, video: job.video, durationSec: job.duration_sec, segments: readSegments(segments, job.duration_sec) };
  await sendJob(req, res, mode, { url: job.input?.url ?? null, targetLanguage, sourceLanguage, from });
});

/** How the result goes back: a ?format= subtitle download, Server-Sent Events, or JSON. */
function resultMode(req) {
  const format = req.query.format ? String(req.query.format) : null;
  const track = String(req.query.track ?? "translation");
  const invalid = (message) => Object.assign(new Error(message), { status: 400 });
  if (format && !FORMATS[format]) throw invalid("`format` must be srt, vtt or txt");
  if (!TRACKS.has(track)) throw invalid("`track` must be translation, original or bilingual");
  return { format, track, sse: !format && (req.get("accept") ?? "").includes("text/event-stream") };
}

/** Start a job and send its result back on this request, the way `mode` says. */
async function sendJob(req, res, { format, track, sse }, input) {
  // Cancel the job (and refund it) if the client goes away before the result is sent.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });

  // Events raised before the stream opens (e.g. "fetching_info") are held and sent once it does.
  let streaming = false;
  const pending = [];
  const send = (event, data) => {
    if (!streaming) return void pending.push([event, data]);
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const { id, result } = await createJob(
    req.user,
    input,
    {
      signal: abort.signal,
      onStatus: (status, meta) => sse && send("status", { status, video: meta?.video }),
      onProgress: (progress) => sse && send("progress", progress),
    },
  );

  if (sse) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no", // don't let nginx buffer the stream
    });
    streaming = true;
    send("job", { id, usage: await getUsage(req.user.id) });
    for (const [event, data] of pending.splice(0)) send(event, data);
    // Keeps proxies from timing out, and tells the page the server is still there.
    const ping = setInterval(() => !res.writableEnded && res.write(": ping\n\n"), 5_000);
    try {
      send("result", withShareToken(await result));
    } catch (err) {
      send("error", { error: err.message });
    } finally {
      clearInterval(ping);
      if (!res.writableEnded) {
        send("usage", await getUsage(req.user.id).catch(() => null));
        res.end();
      }
    }
    return;
  }

  let out;
  try {
    out = await result;
  } catch (err) {
    return res.status(422).json({ id, error: err.message, usage: await getUsage(req.user.id) });
  }
  if (format) {
    const f = FORMATS[format];
    res.attachment(fileName(out, f.ext, track)).type(`${f.mime}; charset=utf-8`);
    return res.send(f.render(out.segments, track));
  }
  res.json({ ...withShareToken(out), usage: await getUsage(req.user.id) });
}

app.get("/api/jobs", requireUser, async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  res.json(await listJobsForUser(req.user.id, limit));
});

/** Job metadata only (status, video, timing). Saved results are under /api/history. */
app.get("/api/jobs/:id", requireUser, async (req, res) => {
  const job = /^[0-9a-f-]{36}$/i.test(req.params.id) && (await getJobForUser(req.params.id, req.user.id));
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json(job);
});

// ---- Translation history (plans with history_days only) ---------------------

/** Lock history behind a plan that includes it. Rows of downgraded users are kept until they expire. */
async function requireHistory(req, res, next) {
  const usage = await getUsage(req.user.id);
  if (!usage.historyDays) {
    return res.status(402).json({
      error: `Translation history isn't included in the ${usage.planName} plan.${config.payments ? " Upgrade to keep your translations." : ""}`,
      upgrade: config.payments,
    });
  }
  next();
}

/** GET /api/history?limit=20&before=<createdAt> -> saved translations, newest first (no segments). */
app.get("/api/history", requireUser, requireHistory, async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const before = req.query.before && !Number.isNaN(Date.parse(req.query.before)) ? new Date(req.query.before).toISOString() : undefined;
  res.json(await listHistory(req.user.id, { limit, before }));
});

/** GET /api/history/:id -> one saved translation with segments; ?format=srt|vtt|txt&track=... downloads it. */
app.get("/api/history/:id", requireUser, requireHistory, async (req, res) => {
  const item = /^[0-9a-f-]{36}$/i.test(req.params.id) && (await getHistoryItem(req.user.id, req.params.id));
  if (!item) return res.status(404).json({ error: "Not found (it may have expired)" });
  const format = req.query.format ? String(req.query.format) : null;
  const track = String(req.query.track ?? "translation");
  if (format) {
    if (!FORMATS[format]) return res.status(400).json({ error: "`format` must be srt, vtt or txt" });
    if (!TRACKS.has(track)) return res.status(400).json({ error: "`track` must be translation, original or bilingual" });
    const f = FORMATS[format];
    res.attachment(fileName(item, f.ext, track)).type(`${f.mime}; charset=utf-8`);
    return res.send(f.render(item.segments, track));
  }
  res.json(withShareToken(item));
});

/** Deleting is allowed on any plan, so downgraded users can still remove what was saved. */
app.delete("/api/history/:id", requireUser, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ error: "Not found" });
  const deleted = await deleteHistory(req.user.id, req.params.id);
  if (!deleted) return res.status(404).json({ error: "Not found" });
  res.status(204).end();
});

app.delete("/api/history", requireUser, async (req, res) => {
  res.json({ deleted: await deleteHistory(req.user.id) });
});

// ---- Admin (Authorization: Bearer $ADMIN_TOKEN, or a dashboard session) -----
// Manual overrides (e.g. comp accounts). Paying users' plans are set by the Stripe webhook.
// The dashboard's own routes are in admin.js (models) and analytics.js.

app.get("/api/admin/users", requireAdmin, async (req, res) => {
  const user = req.query.email ? await getUserByEmail(String(req.query.email)) : await getUserById(String(req.query.id ?? ""));
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ user, usage: await getUsage(user.id) });
});

app.post("/api/admin/users/:id/plan", requireAdmin, async (req, res) => {
  const user = await setPlan(req.params.id, String(req.body?.plan ?? ""));
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ user, usage: await getUsage(user.id) });
});

/** GET /api/admin/health -> whether each service works; ?live=1 also sends real test requests. */
app.get("/api/admin/health", requireAdmin, async (req, res) => {
  const report = await runHealthChecks({ live: req.query.live === "1" });
  res.status(report.ok ? 200 : 503).json(report);
});

// ---- Ops --------------------------------------------------------------------

app.get("/health", async (_req, res) => {
  const check = (cmd, args) => run(cmd, args, { timeoutMs: 10_000 }).then(() => true, () => false);
  const models = await activeModels().catch(() => null);
  const { translation: translator, transcription: transcriber } = models ?? {};
  const deps = {
    ytDlp: await check(config.ytDlpPath, ["--version"]),
    ffmpeg: await check(config.ffmpegPath, ["-version"]),
    database: !(await supabase.from("plans").select("id").limit(1)).error,
    transcriptionProvider: transcriber?.provider ?? null,
    transcriptionModel: transcriber?.model ?? null,
    transcriptionKey: transcriber ? hasKey(transcriber.provider) : null,
    transcriptionEndpoint: transcriber?.provider === "whisper" ? config.providers.whisper.baseURL : null,
    translationProvider: translator?.provider ?? null,
    translationModel: translator?.model ?? null,
    translationKey: translator ? hasKey(translator.provider) : null,
    stripe: Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET),
  };
  const ok = deps.ytDlp && deps.ffmpeg && deps.database;
  res.status(ok ? 200 : 503).json({ ok, deps });
});

app.use((err, _req, res, _next) => {
  const status = err.status ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Internal server error" : err.message });
});

app.listen(config.port, async () => {
  console.log(`vid-translate listening on http://localhost:${config.port}`);
  console.log(`payments: ${config.payments ? "on" : "off (PAYMENTS_ENABLED)"}`);
  console.log(`ads: ${!config.ads ? "off" : config.ads.preview ? "preview placeholder (ADS_PREVIEW), not real ads" : config.ads.client}`);
  console.log(
    config.admin
      ? `admin dashboard: http://localhost:${config.port}${config.admin.path}/`
      : "admin dashboard: off (set ADMIN_USERNAME and ADMIN_PASSWORD)",
  );
  try {
    const models = await activeModels();
    for (const task of TASKS) {
      const { provider, model, effort, source } = models[task];
      console.log(`${task} model: ${provider}:${model}${effort ? ` (effort ${effort})` : ""}, ${SOURCES[source]}`);
      const unused = config.modelSettingsInEnv[task];
      if (source === "dashboard" && unused.length) console.log(`  ${unused.join(", ")} in .env no longer apply and can be removed`);
    }
  } catch (err) {
    console.error(`could not read the models table (run the latest migration?): ${err.message}`);
  }
});
