import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import express from "express";

/* Looking up a link before a job starts, over HTTP. Sign-in and yt-dlp are mocked. */
const src = (path) => new URL(`../src/${path}`, import.meta.url).href;

process.env.YOUTUBE_PROXY = "http://warp:8080";
let lookups, answer, lastArgs;
mock.module(src("auth.js"), {
  namedExports: { requireUser: (req, _res, next) => { req.user = { id: req.get("x-user") ?? "ana" }; next(); } },
});
mock.module(src("lib/exec.js"), {
  namedExports: { run: async (_cmd, args, { signal }) => { lastArgs = args; lookups.push(args.at(-1)); return JSON.stringify(await answer(signal)); } },
});
const { previewRouter } = await import(src("preview.js"));
const { getVideoInfo } = await import(src("services/download.js"));

let server, base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use(previewRouter);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
const VIDEO = { id: "1", title: "Ana cooks", uploader: "Ana", extractor_key: "TikTok", duration: 31, description: "Rice, the easy way", thumbnail: "https://cdn.example/1.jpg" };
beforeEach(() => { lookups = []; answer = async () => VIDEO; });

let count = 0;
const newLink = () => `https://93.184.216.34/v/${++count}`; // an IP address needs no DNS lookup
const preview = (url, { user = "ana", signal } = {}) =>
  fetch(`${base}/api/preview`, { method: "POST", signal, headers: { "Content-Type": "application/json", "x-user": user }, body: JSON.stringify({ url }) });

test("says which video a link leads to, and the job reuses it", async () => {
  const url = newLink();
  const res = await preview(url);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    video: { title: "Ana cooks", uploader: "Ana", platform: "TikTok", durationSec: 31, thumbnail: "https://cdn.example/1.jpg", caption: "Rice, the easy way" },
  });
  assert.equal((await getVideoInfo(url)).title, "Ana cooks");
  assert.deepEqual(lookups, [url]);
});

test("only YouTube links go through YOUTUBE_PROXY", async () => {
  const proxyFor = async (url) => { await getVideoInfo(url); return lastArgs.includes("--proxy") ? lastArgs[lastArgs.indexOf("--proxy") + 1] : null; };
  for (const url of ["https://www.youtube.com/watch?v=a", "https://youtu.be/a", "https://m.youtube.com/shorts/a"]) assert.equal(await proxyFor(url), "http://warp:8080");
  for (const url of ["https://www.tiktok.com/@a/video/1", "https://notyoutube.com/a", "https://example.com/youtube.com"]) assert.equal(await proxyFor(url), null);
});

test("looks the video up again after 10 minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const url = newLink();
  await getVideoInfo(url);
  t.mock.timers.tick(10 * 60 * 1000);
  await getVideoInfo(url);
  assert.equal(lookups.length, 2);
});

test("leaves out a caption that repeats the title, and an http: picture", async () => {
  answer = async () => ({ ...VIDEO, title: "Rice, the...", thumbnail: "http://cdn.example/1.jpg" });
  const { video } = await (await preview(newLink())).json();
  assert.equal(video.caption, null);
  assert.equal(video.thumbnail, null);
});

test("explains a link that can't be read, and tries it again next time", async (t) => {
  t.mock.method(console, "error", () => {});
  const url = newLink();
  answer = async () => { throw new Error("yt-dlp failed (exit 1): ERROR: Unsupported URL"); };
  const res = await preview(url);
  assert.equal(res.status, 422);
  assert.match((await res.json()).error, /^This link isn't supported/);
  answer = async () => VIDEO;
  assert.equal((await preview(url)).status, 200);
  assert.equal((await preview("http://127.0.0.1/v")).status, 400);
  assert.equal((await preview("")).status, 400);
});

test("one user can check 3 links at once, and leaving stops a check", async () => {
  const waiting = [];
  answer = (signal) => new Promise((_, reject) => {
    waiting.push(signal);
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  const leave = new AbortController();
  const checks = [1, 2, 3].map(() => preview(newLink(), { signal: leave.signal }).catch(() => {}));
  while (waiting.length < 3) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await preview(newLink())).status, 429);

  answer = async () => VIDEO;
  assert.equal((await preview(newLink(), { user: "ben" })).status, 200);
  leave.abort();
  await Promise.all(checks);
  while (!waiting.every((s) => s.aborted)) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await preview(newLink())).status, 200);
});
