import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

/*
 * A job made from an earlier transcript (input.from) must go straight to
 * translation. The database and the download, audio and transcription steps are
 * mocked; the last three fail the test if they are called.
 */
const src = (path) => new URL(`../src/${path}`, import.meta.url).href;
const mustNotRun = (name) => async () => { throw new Error(`${name} should not run`); };
let reserved, updates, translateCalls;

mock.module(src("store.js"), {
  namedExports: {
    reserveJob: async (_userId, _jobId, input) => { reserved = input; return { planName: "Free", maxVideoSec: 180, historyDays: null }; },
    updateJob: async (_id, patch) => { updates.push(patch); },
    saveResult: mustNotRun("saveResult"),
    failStaleJobs: async () => {},
    purgeExpiredHistory: async () => {},
  },
});
mock.module(src("services/download.js"), { namedExports: { getVideoInfo: mustNotRun("getVideoInfo"), downloadMedia: mustNotRun("downloadMedia") } });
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
  assert.deepEqual(updates[0], { status: "translating", video: { title: "Ana cooks", uploader: "Ana", durationSec: 30 }, duration_sec: 30 });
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
