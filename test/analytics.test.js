import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import express from "express";

/* Counting page views and reading the sums, over HTTP. The database is mocked. */
const src = (path) => new URL(`../src/${path}`, import.meta.url).href;

Object.assign(process.env, {
  ADMIN_USERNAME: "admin",
  ADMIN_PASSWORD: "correct horse battery",
  ADMIN_TOKEN: "token-for-scripts",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
});

let views, askedDays, analyticsError, visitorsError;
const VISITORS = [{ ip: "203.0.113.5", views: 2, lastSeen: "2026-12-25T10:00:00Z", device: "desktop", source: null }];
mock.module(src("store.js"), {
  namedExports: {
    addPageView: async (view) => { views.push(view); },
    getAnalytics: async (days) => {
      askedDays = days;
      if (analyticsError) throw analyticsError;
      return { days };
    },
    getVisitors: async () => {
      if (visitorsError) throw visitorsError;
      return VISITORS;
    },
    purgeOldPageViews: async () => {},
    signInUser: async () => assert.fail("not used"),
    supabase: {},
  },
});

const { analyticsRouter, readVisit, storedIp, visitorCode } = await import(src("analytics.js"));
const { createSession } = await import(src("adminSession.js"));

let server, base;
before(async () => {
  const app = express();
  app.set("trust proxy", 1); // lets a test choose its address
  app.use(express.json());
  app.use(analyticsRouter);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => { views = []; askedDays = undefined; analyticsError = null; visitorsError = null; });

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const visit = (body, headers = {}) =>
  fetch(`${base}/api/visit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": CHROME, "X-Forwarded-For": "203.0.113.5", ...headers },
    body: JSON.stringify(body),
  });

test("a page view is stored with the IP address, but without the browser string", async () => {
  const res = await visit({ path: "/", referrer: "www.Reddit.com" });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.deepEqual(views, [{ path: "/", entry: true, source: "reddit.com", device: "desktop", ip: "203.0.113.5", visitor: visitorCode("203.0.113.5", CHROME) }]);
  assert.doesNotMatch(JSON.stringify(views), /Mozilla/);

  await visit({ path: "/privacy", internal: true }, { "User-Agent": IPHONE });
  assert.deepEqual([views[1].path, views[1].entry, views[1].source, views[1].device], ["/privacy", false, null, "mobile"]);
});

test("a visitor's code is the same all day, and different the next day or from another address", () => {
  const code = (ip, time) => visitorCode(ip, CHROME, new Date(time));
  assert.equal(code("203.0.113.5", "2026-12-25T00:00:00Z"), code("203.0.113.5", "2026-12-25T23:59:59Z"));
  assert.notEqual(code("203.0.113.5", "2026-12-25T23:59:59Z"), code("203.0.113.5", "2026-12-26T00:00:00Z"));
  assert.notEqual(code("203.0.113.5", "2026-12-25T00:00:00Z"), code("203.0.113.6", "2026-12-25T00:00:00Z"));
});

test("an IP address is stored in its usual form, and anything else isn't stored", () => {
  assert.equal(storedIp("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(storedIp("2001:db8::1"), "2001:db8::1");
  assert.equal(storedIp("fe80::1%eth0"), "fe80::1");
  for (const ip of [undefined, "", "unknown", "192.0.2.1:443"]) assert.equal(storedIp(ip), null);
});

test("the source is the campaign, else the linking site; coming back from sign-in or payment isn't a new visit", () => {
  const source = (body) => { const { entry, source } = readVisit({ path: "/", ...body }); return [entry, source]; };
  assert.deepEqual(source({}), [true, null]);
  assert.deepEqual(source({ referrer: "news.ycombinator.com" }), [true, "news.ycombinator.com"]);
  assert.deepEqual(source({ referrer: "t.co", source: "News<b>letter" }), [true, "newsbletter"]);
  assert.deepEqual(source({ referrer: "accounts.google.com" }), [false, null]);
  assert.deepEqual(source({ referrer: "checkout.stripe.com" }), [false, null]);
  assert.deepEqual(source({ referrer: "not a host!" }), [true, null]);
  assert.equal(readVisit({ path: "/w/abcdefghijklmnop" }).path, "/w"); // which shared link it was isn't kept
  assert.equal(readVisit({ path: "/watch/11111111-1111-4111-8111-111111111111" }).path, "/");
  for (const path of ["/made-up", "/index.html", "/w/x", undefined, 5]) assert.equal(readVisit({ path }), null);
  assert.equal(readVisit(undefined), null);
});

test("bots, other sites' pages and the admin's own visits aren't counted", async () => {
  await visit({ path: "/" }, { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" });
  await visit({ path: "/" }, { "Sec-Fetch-Site": "cross-site" });
  await visit({ path: "/" }, { Cookie: `vt_admin=${createSession()}` });
  await visit({ path: "/nope" });
  assert.equal(views.length, 0);
  await visit({ path: "/" }, { Cookie: "vt_admin=forged.token" });
  assert.equal(views.length, 1);
});

test("one address can't fill the table", async () => {
  const from = (ip) => visit({ path: "/" }, { "X-Forwarded-For": ip });
  for (let i = 0; i < 130; i++) await from("198.51.100.7");
  assert.equal(views.length, 120);
  await from("198.51.100.8");
  assert.equal(views.length, 121);
});

test("only an admin can read the analytics, and the range is kept within limits", async () => {
  const read = (query, headers = { Authorization: "Bearer token-for-scripts" }) => fetch(`${base}/api/admin/analytics${query}`, { headers });
  assert.equal((await read("", {})).status, 401);
  assert.equal(askedDays, undefined);
  const res = await read("", { Cookie: `vt_admin=${createSession()}` });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  for (const [query, days] of [["", 30], ["?days=7", 7], ["?days=9999", 180], ["?days=-3", 1], ["?days=abc", 30]]) {
    await read(query);
    assert.equal(askedDays, days, query);
  }
});

test("the analytics list visitors' IP addresses, and still work before that migration has run", async () => {
  const read = () => fetch(`${base}/api/admin/analytics`, { headers: { Authorization: "Bearer token-for-scripts" } });
  assert.deepEqual(await (await read()).json(), { days: 30, visitors: VISITORS });
  visitorsError = Object.assign(new Error("Could not find the function"), { code: "PGRST202" });
  assert.deepEqual(await (await read()).json(), { days: 30, visitors: null });
  visitorsError = new Error("database down");
  assert.equal((await read()).status, 500);
});

test("without the migration, the dashboard is told to run it", async () => {
  analyticsError = Object.assign(new Error("Could not find the function"), { status: 500, code: "PGRST202" });
  const res = await fetch(`${base}/api/admin/analytics`, { headers: { Authorization: "Bearer token-for-scripts" } });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /migration/);
});
