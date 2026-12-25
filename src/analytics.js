import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { sessionFromRequest } from "./adminSession.js";
import { requireAdmin } from "./auth.js";
import { config } from "./config.js";
import { addPageView, getAnalytics, getVisitors, purgeOldPageViews } from "./store.js";

/*
 * Site analytics, without cookies or a third party. Each public page loads
 * public/visit.js, which reports the view to POST /api/visit. The admin dashboard
 * reads the sums from GET /api/admin/analytics.
 *
 * Visitors are counted by a one-way code of their IP address and browser, whose
 * key changes at midnight UTC. The IP address is also stored, for the dashboard's
 * list of visitors, and erased after 30 days (purge_old_page_views). The browser
 * string isn't stored. public/privacy.html says all this: keep it true.
 */
export const analyticsRouter = express.Router();

// Only the site's own pages are counted, so a made-up path can't fill the table.
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const PAGES = new Set(
  fs.readdirSync(publicDir).filter((f) => f.endsWith(".html")).map((f) => (f === "index.html" ? "/" : `/${f.slice(0, -5)}`)),
);

const BOT = /bot|crawl|spider|slurp|headless|lighthouse|preview|monitor|curl|wget|python|node|axios/i;
/** Coming back from signing in or paying isn't a new visit. */
const RETURNED_FROM = /^accounts\.google\.com$|(^|\.)stripe\.com$/;
const HOST = /^[a-z0-9.-]{1,100}$/;

function deviceOf(userAgent) {
  if (/ipad|tablet|android(?!.*mobile)/i.test(userAgent)) return "tablet";
  return /mobi|iphone/i.test(userAgent) ? "mobile" : "desktop";
}

/** The code for a visitor on the day of `now`. The same on every server, as they share the key. */
export function visitorCode(ip, userAgent, now = new Date()) {
  const dayKey = crypto.createHmac("sha256", config.visitorKey).update(now.toISOString().slice(0, 10)).digest();
  return crypto.createHmac("sha256", dayKey).update(`${ip}\0${userAgent}`).digest("base64url").slice(0, 22);
}

/** An address as it's stored: IPv4 in its usual form (Node may give ::ffff:192.0.2.1), or null if it isn't one. */
export function storedIp(ip) {
  const address = String(ip ?? "").replace(/^::ffff:(?=\d+\.)/i, "").replace(/%.*$/, "");
  return net.isIP(address) ? address : null;
}

/**
 * What to store for a reported view, or null if it isn't one of the site's pages.
 * body: { path, source?: utm_source, referrer?: host, internal?: boolean }
 */
export function readVisit(body) {
  const text = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");
  // Shared links count together as "/w", and /watch/<id> as the home page, which it is: which one was opened isn't recorded.
  const reported = typeof body?.path === "string" ? body.path : "";
  const page = /^\/w\/[\w-]{16}$/.test(reported) ? "/w" : /^\/watch\/[0-9a-f-]{36}$/i.test(reported) ? "/" : reported;
  if (page !== "/w" && !PAGES.has(page)) return null;
  const campaign = text(body.source).replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 60);
  const referrer = text(body.referrer).replace(/^www\./, "");
  const entry = Boolean(campaign) || !(body.internal === true || RETURNED_FROM.test(referrer));
  return { path: page, entry, source: entry ? campaign || (HOST.test(referrer) ? referrer : null) : null };
}

// A page view writes to the database without a sign-in, so each address gets a limit.
const MAX_PER_MINUTE = 120;
const MAX_ADDRESSES = 10_000;
const recent = new Map(); // IP address -> views this minute
setInterval(() => recent.clear(), 60_000).unref();
function tooMany(ip) {
  if (!recent.has(ip) && recent.size >= MAX_ADDRESSES) return true;
  recent.set(ip, (recent.get(ip) ?? 0) + 1);
  return recent.get(ip) > MAX_PER_MINUTE;
}

let lastLogged = 0;
/** At most one line a minute: if the table is missing, every view fails. */
function logFailure(err) {
  if (Date.now() - lastLogged < 60_000) return;
  lastLogged = Date.now();
  console.error("could not record a visit (run the latest migration?):", err.message);
}

/** POST /api/visit -> 204, whether or not the view was counted. */
analyticsRouter.post("/api/visit", (req, res) => {
  res.status(204).end();
  const userAgent = req.get("user-agent") ?? "";
  const site = req.get("sec-fetch-site");
  if (!userAgent || BOT.test(userAgent) || (site && site !== "same-origin")) return;
  if (sessionFromRequest(req)) return; // the admin's own visits
  const visit = readVisit(req.body);
  if (!visit || tooMany(req.ip)) return;
  addPageView({ ...visit, visitor: visitorCode(req.ip, userAgent), ip: storedIp(req.ip), device: deviceOf(userAgent) }).catch(logFailure);
});

const missingFunction = (err) => err.code === "PGRST202"; // PostgREST: no such function

/**
 * GET /api/admin/analytics?days=30 -> totals, the previous period's totals, daily
 * counts, top lists, and `visitors`: the latest IP addresses (null until the
 * visitor_ips migration has run).
 */
analyticsRouter.get("/api/admin/analytics", requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const days = Math.min(180, Math.max(1, Math.trunc(Number(req.query.days)) || 30));
  try {
    const [sums, visitors] = await Promise.all([
      getAnalytics(days),
      getVisitors(days).catch((err) => {
        if (!missingFunction(err)) throw err;
        return null;
      }),
    ]);
    res.json({ ...sums, visitors });
  } catch (err) {
    if (!missingFunction(err)) throw err;
    res.status(503).json({ error: "The database has no analytics yet. Run the latest migration (supabase db push)." });
  }
});

setInterval(() => {
  purgeOldPageViews().catch((err) => console.error("visit purge failed:", err.message));
}, 6 * 3600_000).unref();
