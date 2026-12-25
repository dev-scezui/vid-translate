import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { capVideoSec, config, PACK_MAX_VIDEO_SEC } from "./config.js";
import { languageNames } from "./lib/languages.js";
import { publicError, publicWarning } from "./lib/publicMessages.js";
import { activeModels } from "./models.js";
import { downloadMedia, getVideoInfo } from "./services/download.js";
import { extractAudio, getDuration, splitForUpload } from "./services/audio.js";
import { transcribe, uploadLimits } from "./services/transcribe.js";
import { translateSegments } from "./services/translate.js";
import { chargeMinutes, failStaleJobs, purgeExpiredHistory, reserveJob, saveResult, updateJob } from "./store.js";

/*
 * A job's result is sent back on the request that started it. On plans with
 * history (plans.history_days), it is also saved to job_results for that many
 * days so the user can reopen it. On a plan without, it is never stored: it
 * exists only in this server's memory until sent. Job metadata (status, video
 * title, duration) is always kept for quotas.
 *
 * If the client disconnects before the result is ready, the job is cancelled
 * and its minutes are refunded (status 'error').
 */
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_JOBS ?? 2);
// The least a job takes from the user's minutes, so very short videos (or ones a site reports as 0 seconds) aren't unlimited.
const MIN_CHARGE_SEC = 10;
const queue = [];
let active = 0;

setInterval(() => {
  failStaleJobs().catch((err) => console.error("stale-job sweep failed:", err));
  purgeExpiredHistory().catch((err) => console.error("history purge failed:", err));
}, 10 * 60 * 1000).unref();

/**
 * Check that the user has minutes left (throws 402 if not), then queue the job.
 * @param {object} user
 * @param {{url: string|null, targetLanguage: string, languages?: string[], sourceLanguage?: string|null, from?: object}} input
 *   `languages` are the ISO-639-1 codes the video is said to be spoken in, if any.
 *   `from` translates an earlier job's transcript into another language instead of
 *   processing the video again: { jobId, video, durationSec, segments }. Its language
 *   is `sourceLanguage`, by name.
 * @param {{onStatus?: (status: string, info?: object) => void, onProgress?: (progress: object) => void, signal?: AbortSignal}} hooks
 *   onStatus fires when a stage starts. onProgress reports movement within it:
 *   { stage, fraction?: number|null, detail?: string, warning?: string }.
 * @returns {Promise<{id: string, result: Promise<object>}>} result rejects if the job fails.
 */
export async function createJob(user, input, { onStatus = () => {}, onProgress = () => {}, signal } = {}) {
  const id = crypto.randomUUID();
  const { planName, maxVideoSec, historyDays, hasPack } = await reserveJob(user.id, id, {
    url: input.url,
    targetLanguage: input.targetLanguage,
    ...(input.from && { fromJob: input.from.jobId }),
  });

  let resolve, reject;
  const result = new Promise((res, rej) => ((resolve = res), (reject = rej)));
  result.catch(() => {}); // callers await it; avoid unhandled-rejection noise if they don't

  queue.push({
    id, userId: user.id, input, planName, hasPack, historyDays, onStatus, onProgress, signal, resolve, reject,
    maxVideoSec: hasPack ? Math.max(maxVideoSec, PACK_MAX_VIDEO_SEC) : maxVideoSec,
  });
  onStatus("queued");
  pump();
  return { id, result };
}

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    active++;
    runJob(job).finally(() => {
      active--;
      pump();
    });
  }
  queue.forEach((job, i) =>
    job.onProgress({ stage: "queued", fraction: null, detail: `Waiting for a free slot · number ${i + 1} in line` }),
  );
}

async function runJob(job) {
  const dir = path.join(config.tmpDir, job.id);
  const { url, targetLanguage, languages = [], from } = job.input;
  const { signal } = job;
  let stage = "queued";
  const step = async (status, meta = {}) => {
    if (signal?.aborted) throw Object.assign(new Error("Cancelled: the client disconnected"), { expected: true });
    stage = status;
    job.onStatus(status, meta);
    await updateJob(job.id, { status, ...meta });
  };
  const onProgress = (progress) => {
    if (progress.warning) console.warn(`[job ${job.id}] ${progress.warning}`);
    job.onProgress({ stage, ...progress, ...(progress.warning && { warning: publicWarning(progress.warning) }) });
  };

  try {
    // Looked up once, so the whole job uses the same models even if the admin switches mid-way.
    const { translation: translator, transcription: transcriber } = await activeModels();
    let video, description, mediaUrl, transcript;
    if (from) {
      // Another language for an earlier job's transcript: only the translation runs again.
      video = { ...from.video };
      await claimLength(job, from.durationSec ?? 0);
      transcript = { language: job.input.sourceLanguage, segments: from.segments };
      await step("translating", { video });
    } else {
      await step("fetching_info");
      // The description only helps the translator, mediaUrl the download and the thumbnail the preview; they aren't stored with the job.
      const { thumbnail: _, ...info } = await getVideoInfo(url, signal);
      ({ description, mediaUrl, ...video } = info);
      if (video.durationSec != null) await claimLength(job, video.durationSec);

      await step("downloading", { video });
      const media = await downloadMedia(mediaUrl ?? url, dir, signal, onProgress);

      await step("extracting_audio");
      const mediaSec = video.durationSec ?? (await getDuration(media).catch(() => 0));
      const audio = await extractAudio(media, dir, signal, { durationSec: mediaSec, onProgress });
      await fs.rm(media, { force: true });
      const audioSec = await getDuration(audio);
      // Some sites don't report a duration up front; use the audio's length instead.
      if (video.durationSec == null) {
        video.durationSec = audioSec;
        await claimLength(job, audioSec);
      }

      await step("transcribing", { video });
      const { maxBytes, maxSec } = uploadLimits(transcriber.provider);
      const chunks = await splitForUpload(audio, dir, maxBytes, audioSec, signal, { maxSec });
      transcript = await transcribe(chunks, { transcriber, languages, signal, onProgress });

      await step("translating");
    }

    // What the user said is spoken, otherwise what the transcriber heard.
    const sourceLanguage = languageNames(languages) ?? transcript.language;
    const segments = await translateSegments(transcript.segments, {
      translator,
      targetLanguage,
      sourceLanguage: sourceLanguage ?? undefined,
      video: { title: video.title, uploader: video.uploader, description },
      signal,
      onProgress,
    });

    if (signal?.aborted) throw Object.assign(new Error("Cancelled: the client disconnected"), { expected: true });
    const result = { id: job.id, video, sourceLanguage, targetLanguage, segments };
    await updateJob(job.id, { status: "done", finished_at: new Date().toISOString() });

    // Plans with history keep a copy. A failed save doesn't fail the job.
    result.history = null;
    if (job.historyDays) {
      try {
        await saveResult(job.id, job.userId, result, job.historyDays);
        result.history = { saved: true, expiresAt: new Date(Date.now() + job.historyDays * 86400_000).toISOString() };
      } catch (err) {
        console.error(`[job ${job.id}] could not save to history:`, err);
        result.history = { saved: false };
      }
    }
    job.resolve(result);
  } catch (err) {
    const cancelled = signal?.aborted;
    const message = cancelled ? "Cancelled: the client disconnected" : publicError(err, stage);
    const expected = err.expected || err.status === 402; // 402: no minutes left
    if (!expected && !cancelled) console.error(`[job ${job.id}]`, err);
    // Status 'error' refunds the job's minutes (they no longer count against the quota).
    // The admin dashboard shows the stored error with its cause; users only ever get its first line.
    const error = message === err.message || cancelled ? message : `${message}\n${err.message}`;
    await updateJob(job.id, { status: "error", error, finished_at: new Date().toISOString() }).catch((e) =>
      console.error(`[job ${job.id}] could not record failure:`, e),
    );
    job.reject(Object.assign(new Error(message), { status: 422 }));
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Check a video's length against the per-video limit, then take it from the user's minutes. */
async function claimLength(job, durationSec) {
  const limit = capVideoSec(job.maxVideoSec);
  if (durationSec > limit) {
    const fmt = (s) => `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
    // Upgrading only helps when it's the plan, not this server, that sets the limit.
    const reason = limit < job.maxVideoSec
      ? `this server accepts videos up to ${fmt(limit)}.`
      : job.hasPack
        ? `you can translate videos up to ${fmt(limit)}.`
        : `the ${job.planName} plan allows up to ${fmt(limit)}.${config.payments ? " Upgrade or buy a minute pack to translate longer videos." : ""}`;
    throw Object.assign(new Error(`Video is ${fmt(durationSec)} long; ${reason}`), { expected: true });
  }
  await chargeMinutes(job.id, Math.max(durationSec, MIN_CHARGE_SEC));
}
