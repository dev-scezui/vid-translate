import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import express from "express";

/* Sharing a result and opening its page, over HTTP. Sign-in and the database are mocked. */
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
const src = (path) => new URL(`../src/${path}`, import.meta.url).href;

const JOB = "11111111-1111-4111-8111-111111111111";
let links, job, storeError, usage;
mock.module(src("auth.js"), {
  namedExports: {
    requireUser: (req, _res, next) => { req.user = { id: req.get("x-user") ?? "ana" }; next(); },
    requireAdmin: (req, res, next) => (req.get("x-admin") ? next() : res.status(401).json({ error: "no" })),
  },
});
mock.module(src("store.js"), {
  namedExports: {
    getJobForUser: async (id, userId) => (id === JOB && userId === "ana" ? job : null),
    addShare: async (row) => {
      if (storeError) throw storeError;
      const old = links.find((l) => l.jobId === row.jobId);
      if (old) return old;
      const link = { ...row, video: job.video, url: job.input.url, createdAt: "2026-12-25T00:00:00Z" };
      links.push(link);
      return link;
    },
    listShares: async (userId) => links.filter((l) => l.userId === userId),
    getShare: async (id) => links.find((l) => l.id === id) ?? null,
    deleteShare: async (id, userId) => {
      const before = links.length;
      links = links.filter((l) => l.id !== id || (userId && l.userId !== userId));
      return links.length < before;
    },
    getUsage: async (userId) => usage(userId),
    purgeExpiredShares: async () => {},
  },
});
const { config } = await import(src("config.js"));
const { shareRouter, withShareToken } = await import(src("share.js"));

let server, base;
before(async () => {
  const app = express();
  app.use(shareRouter);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  links = [];
  storeError = null;
  config.ads = null;
  usage = () => assert.fail("the plan only matters when ads are on");
  job = {
    id: JOB, status: "done", input: { url: "https://vm.tiktok.com/ZM1/" },
    video: { title: "Ana cooks", uploader: "Ana", platform: "TikTok", webpageUrl: "https://www.tiktok.com/@ana/video/123?_t=who-shared-it" },
  };
});

const result = () => withShareToken({
  id: JOB, sourceLanguage: "spanish", targetLanguage: "English",
  segments: [{ start: 0.1, end: 3.2000000000000006, text: "Hola", translation: "Hi" }, { start: 4, end: 5, text: "Adiós", translation: "Bye", speaker: "A" }],
});
const share = (body, user = "ana") =>
  fetch(`${base}/api/jobs/${JOB}/share`, { method: "POST", headers: { "Content-Type": "application/json", "x-user": user }, body: JSON.stringify(body) });
const remove = (path, headers) => fetch(base + path, { method: "DELETE", headers });
const dataIn = (html) => JSON.parse(/<script type="application\/json" id="share">(.*?)<\/script>/s.exec(html)[1]);

test("a result can be shared, and anyone with the link can open it", async () => {
  const res = await share(result());
  assert.equal(res.status, 201);
  const { share: link } = await res.json();
  assert.match(link.path, /^\/w\/[\w-]{16}$/);
  assert.equal(link.jobId, JOB); // so the history can tell which translation it belongs to

  const page = await fetch(base + link.path);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("x-robots-tag"), "noindex");
  const html = await page.text();
  assert.match(html, /<title>Ana cooks · English subtitles<\/title>/);
  assert.doesNotMatch(html, /\{\{/);
  // Exactly this: no user, no job, and no trace of who copied the video's link.
  assert.deepEqual(dataIn(html), {
    title: "Ana cooks", uploader: "Ana", platform: "TikTok", link: "https://www.tiktok.com/@ana/video/123",
    sourceLanguage: "spanish", targetLanguage: "English", segments: result().segments,
  });
});

test("sharing twice gives the same link", async () => {
  const first = await (await share(result())).json();
  assert.deepEqual(await (await share(result())).json(), first);
});

test("only text this server produced can be shared, and only by its user", async () => {
  const forged = result();
  forged.segments[0].translation = "Send money to…";
  assert.equal((await share(forged)).status, 400);
  assert.equal((await share({ ...result(), targetLanguage: "French" })).status, 400);
  assert.equal((await share({ ...result(), shareToken: undefined })).status, 400);
  assert.equal((await share({ ...result(), segments: [] })).status, 400);
  assert.equal((await share({ ...result(), segments: [null] })).status, 400);
  assert.equal((await share(result(), "ben")).status, 404);
  job.status = "error";
  assert.equal((await share(result())).status, 404);
  assert.equal(links.length, 0);
});

test("text from a video can't break out of the page", async () => {
  job.video.title = `</title><script>alert(1)</script> $& "quoted"`;
  const evil = withShareToken({ ...result(), segments: [{ start: 0, end: 1, text: "</script><script>alert(2)</script>", translation: "$'" }] });
  const { share: link } = await (await share(evil)).json();
  const page = await fetch(base + link.path);
  const html = await page.text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.equal(dataIn(html).title, job.video.title);
  assert.deepEqual(dataIn(html).segments, evil.segments);
  assert.doesNotMatch(page.headers.get("content-security-policy"), /unsafe/);
});

test("links shared from a plan with ads show one, under the policy AdSense needs", async (t) => {
  const { share: link } = await (await share(result())).json();
  const open = async (path = link.path) => {
    const page = await fetch(base + path);
    return { status: page.status, policy: page.headers.get("content-security-policy"), html: await page.text() };
  };
  const strict = (await open()).policy;
  config.ads = { client: "ca-pub-1234567890123456", slot: "1234567890" };
  usage = (userId) => ({ showAds: userId === "ana" });

  const page = await open();
  assert.deepEqual(dataIn(page.html).ads, config.ads);
  const nonce = /script-src 'nonce-([^']+)' 'strict-dynamic'/.exec(page.policy)[1];
  const scripts = page.html.match(/<script [^>]*src=[^>]*>/g);
  assert.equal(scripts.length, 2);
  for (const tag of scripts) assert.ok(tag.includes(`nonce="${nonce}"`), tag);
  assert.ok(!(await open()).policy.includes(nonce)); // a new one each time

  // No ad on a page with nothing to read, or one from someone on a paid plan.
  const missing = await open("/w/AAAAAAAAAAAAAAAA");
  assert.deepEqual([missing.status, missing.policy, dataIn(missing.html)], [404, strict, null]);
  usage = () => ({ showAds: false });
  const paid = await open();
  assert.equal(paid.policy, strict);
  assert.ok(!("ads" in dataIn(paid.html)));

  // The page matters more than its ad.
  t.mock.method(console, "error", () => {});
  usage = () => { throw new Error("database down"); };
  const unsure = await open();
  assert.deepEqual([unsure.status, unsure.policy], [200, strict]);
});

test("a link stops working when its owner or an admin removes it", async () => {
  const { share: link } = await (await share(result())).json();
  assert.equal((await (await fetch(`${base}/api/shares`)).json()).length, 1);
  assert.equal((await remove(`/api/shares/${link.id}`, { "x-user": "ben" })).status, 404);
  assert.equal((await fetch(base + link.path)).status, 200);
  assert.equal((await remove(`/api/shares/${link.id}`)).status, 204);
  const gone = await fetch(base + link.path);
  assert.equal(gone.status, 404);
  assert.equal(dataIn(await gone.text()), null);

  const { share: again } = await (await share(result())).json();
  assert.equal((await remove(`/api/admin/shares/${again.id}`)).status, 401);
  assert.equal((await remove(`/api/admin/shares/${again.id}`, { "x-admin": "1" })).status, 204);
  assert.equal(links.length, 0);
});

test("says so when the database has no table for links yet", async (t) => {
  t.mock.method(console, "error", () => {});
  storeError = Object.assign(new Error("no table"), { code: "PGRST205" });
  assert.equal((await share(result())).status, 503);
});
