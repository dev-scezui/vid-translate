import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import { run } from "../lib/exec.js";
import { getThreadsVideo, threadsPostCode } from "./threads.js";

const PROGRESS_PREFIX = "vt-progress ";
const PROGRESS_TEMPLATE = `download:${PROGRESS_PREFIX}${["downloaded_bytes", "total_bytes", "total_bytes_estimate", "speed", "fragment_index", "fragment_count"]
  .map((field) => `%(progress.${field})s`)
  .join(" ")}`;

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** One yt-dlp progress line -> { fraction, detail }. Unknown fields arrive as "NA". */
function parseProgress(line) {
  const [done, total, estimate, speed, fragment, fragments] = line.slice(PROGRESS_PREFIX.length).split(" ").map(Number);
  const size = total || estimate;
  // Streamed (HLS/DASH) downloads may only know how many fragments there are.
  const fraction = size ? done / size : fragments ? fragment / fragments : null;
  let detail = megabytes(done || 0);
  if (size) detail += ` of ${total ? "" : "about "}${megabytes(size)}`;
  if (speed) detail += ` · ${megabytes(speed)}/s`;
  return { fraction: fraction === null ? null : Math.min(1, fraction), detail };
}

const isYouTube = (url) => /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(new URL(url).hostname);

function baseArgs(url) {
  // YouTube needs a JavaScript runtime for some of its sources, and yt-dlp only looks for Deno by itself.
  const args = ["--no-playlist", "--no-warnings", "--js-runtimes", `node:${process.execPath}`];
  // Some platforms (Instagram, Facebook) rate-limit or require a session for
  // anonymous requests; a Netscape cookies.txt helps there.
  if (process.env.YT_DLP_COOKIES) args.push("--cookies", process.env.YT_DLP_COOKIES);
  // The lookup and the download both need it: YouTube's media links only work from the address that asked for them.
  if (config.youtubeProxy && isYouTube(url)) args.push("--proxy", config.youtubeProxy);
  return args;
}

// What was looked up lately, so a job doesn't ask the site again for the video the user just confirmed.
const RECENT_MS = 10 * 60 * 1000;
const recent = new Map(); // url -> { info, until }

/**
 * Fetch metadata without downloading (title, duration, platform, description, thumbnail),
 * or reuse it if this server looked the link up in the last 10 minutes.
 * `mediaUrl` is set when the video must be downloaded from there instead of `url`.
 */
export async function getVideoInfo(url, signal) {
  for (const [key, { until }] of recent) if (until <= Date.now()) recent.delete(key);
  if (recent.has(url)) return recent.get(url).info;
  const info = await fetchVideoInfo(url, signal);
  recent.set(url, { info, until: Date.now() + RECENT_MS });
  return info;
}

async function fetchVideoInfo(url, signal) {
  const threadsCode = threadsPostCode(url);
  if (threadsCode) return getThreadsVideo(threadsCode, signal);
  const out = await run(config.ytDlpPath, [...baseArgs(url), "--dump-single-json", url], { timeoutMs: 2 * 60 * 1000, signal });
  const info = JSON.parse(out);
  return {
    id: info.id,
    title: info.title ?? null,
    uploader: info.uploader ?? info.channel ?? null,
    platform: info.extractor_key ?? info.extractor ?? null,
    durationSec: info.duration ?? null,
    webpageUrl: info.webpage_url ?? url,
    description: info.description ?? null,
    thumbnail: info.thumbnail ?? null,
  };
}

/**
 * Download the media into `dir`. Prefers an audio-only stream (much smaller);
 * falls back to the full video when the site only serves muxed files.
 */
export async function downloadMedia(url, dir, signal, onProgress = () => {}) {
  await fs.mkdir(dir, { recursive: true });
  let reportedAt = 0;
  const out = await run(config.ytDlpPath, [
    ...baseArgs(url),
    // --print silences yt-dlp, so progress has to be asked for explicitly.
    "--progress", "--newline", "--progress-template", PROGRESS_TEMPLATE,
    "-f", "bestaudio/best",
    "-o", path.join(dir, "source.%(ext)s"),
    "--print", "after_move:filepath",
    url,
  ], {
    signal,
    onLine: (line) => {
      if (!line.startsWith(PROGRESS_PREFIX)) return;
      const progress = parseProgress(line);
      if (Date.now() - reportedAt < 500 && progress.fraction !== 1) return;
      reportedAt = Date.now();
      onProgress(progress);
    },
  });
  const file = out.trim().split("\n").pop()?.trim();
  if (!file || file.startsWith(PROGRESS_PREFIX)) throw new Error("yt-dlp did not report a downloaded file");
  return file;
}
