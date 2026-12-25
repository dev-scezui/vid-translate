import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

/*
 * A job made from an earlier transcript (input.from) must go straight to
 * translation. The database and the download, audio and transcription steps are
 * mocked; the last three fail the test if they are called.
 */
const src = (path) => new URL(`../src/${path}`, import.meta.url).href;
const mustNotRun = (name) => async () => { throw new Error(`${name} should not run`); };
let reserved, updates, translateCalls, charges, plan, minutesLeft, videoInfo;

mock.module(src("store.js"), {
  namedExports: {
    reserveJob: async (_userId, _jobId, input) => { reserved = input; return plan; },
    chargeMinutes: async (_id, seconds) => {
      charges.push(seconds);
      if (seconds > minutesLeft * 60) throw Object.assign(new Error("not enough minutes left"), { status: 402 });
    },
    updateJob: async (_id, patch) => { updates.push(patch); },
    saveResult: mustNotRun("saveResult"),
    failStaleJobs: async () => {},
    purgeExpiredHistory: async () => {},
  },
});
mock.module(src("services/download.js"), { namedExports: { getVideoInfo: async () => videoInfo ?? mustNotRun("getVideoInfo")(), downloadMedia: mustNotRun("downloadMedia") } });
mock.module(src("services/audio.js"), {
  namedExports: { extractAudio: mustNotRun("extractAudio"), getDuration: mustNotRun("getDuration"), splitForUpload: mustNotRun("splitForUpload") },
});
mock.module(src("services/transcribe.js"), { namedExports: { transcribe: mustNotRun("transcribe"), uploadLimits: mustNotRun("uploadLimits") } });
const translator = { id: 7, provider: "gemini", model: "gemini-3.6-flash", effort: "medium", source: "dashboard" };
mock.module(src("models.js"), {
  namedExports: { activeModels: async () => ({ translation: translator, transcription: { provider: "whisper", model: "w" } }) },
});
mock.module(src("services/translate.js"), {
  namedExports: {
    translateSegments: async (segments, opts) => {
      translateCalls.push(opts);
      return segments.map((s) => ({ ...s, translation: `FR:${s.text}` }));
    },
  },
});
const { createJob } = await import(src("pipeline.js"));

beforeEach(() => {
  reserved = null;
  updates = [];
  translateCalls = [];
  charges = [];
  plan = { planName: "Free", maxVideoSec: 180, historyDays: null };
  minutesLeft = 15;
  videoInfo = null;
});

const from = (durationSec) => ({
  jobId: "00000000-0000-0000-0000-000000000001",
  video: { title: "Ana cooks", uploader: "Ana", durationSec },
  durationSec,
  segments: [{ start: 0, end: 2, text: "Hi there." }],
});

test("a job from an earlier transcript only translates", async () => {
  const statuses = [];
  const { result } = await createJob(
    { id: "user" },
    { url: "https://example.com/v", targetLanguage: "French", sourceLanguage: "english", from: from(30) },
    { onStatus: (status) => statuses.push(status) },
  );
  const out = await result;

  assert.deepEqual(statuses, ["queued", "translating"]);
  assert.deepEqual(reserved, { url: "https://example.com/v", targetLanguage: "French", fromJob: "00000000-0000-0000-0000-000000000001" });
  assert.deepEqual(updates[0], { status: "translating", video: { title: "Ana cooks", uploader: "Ana", durationSec: 30 } });
  assert.deepEqual(charges, [30]); // another language uses the video's minutes again
  assert.equal(updates.at(-1).status, "done");
  assert.equal(translateCalls[0].translator, translator); // the model active when the job started
  assert.equal(translateCalls[0].sourceLanguage, "english");
  assert.deepEqual(translateCalls[0].video, { title: "Ana cooks", uploader: "Ana", description: undefined });
  assert.equal(out.sourceLanguage, "english");
  assert.equal(out.targetLanguage, "French");
  assert.deepEqual(out.segments, [{ start: 0, end: 2, text: "Hi there.", translation: "FR:Hi there." }]);
});

test("the plan's length limit still applies", async () => {
  const { result } = await createJob({ id: "user" }, { url: null, targetLanguage: "French", sourceLanguage: null, from: from(300) });
  await assert.rejects(result, /Video is 5m00s long; the Free plan allows up to 3m00s/);
  assert.equal(updates.at(-1).status, "error");
});

test("a video over the length limit uses no minutes", async () => {
  const { result } = await createJob({ id: "user" }, { url: null, targetLanguage: "French", sourceLanguage: null, from: from(300) });
  await assert.rejects(result);
  assert.deepEqual(charges, []);
});

test("a very short video uses at least 10 seconds", async () => {
  await (await createJob({ id: "user" }, { url: null, targetLanguage: "French", sourceLanguage: null, from: from(0) })).result;
  assert.deepEqual(charges, [10]);
});

test("a video that doesn't fit in the minutes left is refused before downloading", async () => {
  minutesLeft = 1;
  videoInfo = { title: "Long", uploader: "Ana", durationSec: 120, description: null };
  // downloadMedia fails the job with another message if it is called.
  const { result } = await createJob({ id: "user" }, { url: "https://example.com/v", targetLanguage: "French", sourceLanguage: null });
  await assert.rejects(result, /not enough minutes left/);
  assert.deepEqual(charges, [120]);
  assert.equal(updates.at(-1).status, "error");
});

test("a video over the server's own limit isn't told to upgrade", async () => {
  plan = { planName: "Business", maxVideoSec: 100 * 3600, historyDays: 365 };
  const { result } = await createJob({ id: "user" }, { url: null, targetLanguage: "French", sourceLanguage: null, from: from(99 * 3600) });
  await assert.rejects(result, (err) => /this server accepts videos up to/.test(err.message) && !/Upgrade/.test(err.message));
});

test("pack minutes allow videos over the plan's length limit, up to an hour", async () => {
  plan = { ...plan, hasPack: true };
  minutesLeft = 120;
  const start = (sec) => createJob({ id: "user" }, { url: null, targetLanguage: "French", sourceLanguage: null, from: from(sec) });
  await (await start(1200)).result;
  assert.deepEqual(charges, [1200]);
  await assert.rejects((await start(3700)).result, /you can translate videos up to 60m00s/);
});

test("a failure is explained to the user, and its cause is only stored", async () => {
  minutesLeft = 15;
  videoInfo = { title: "V", uploader: "Ana", durationSec: 30, description: null, thumbnail: "https://cdn.example/v.jpg", mediaUrl: "https://cdn.example/v.mp4" };
  // downloadMedia fails with "downloadMedia should not run", standing in for a tool's own error.
  const { result } = await createJob({ id: "user" }, { url: "https://example.com/v", targetLanguage: "French", sourceLanguage: null });
  await assert.rejects(result, { message: "Couldn't download this video. Try again in a few minutes." });
  assert.equal(updates.at(-1).error, "Couldn't download this video. Try again in a few minutes.\ndownloadMedia should not run");
  assert.deepEqual(updates.find((u) => u.status === "downloading").video, { title: "V", uploader: "Ana", durationSec: 30 });
});
