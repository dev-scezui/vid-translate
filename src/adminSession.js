import crypto from "node:crypto";
import { config } from "./config.js";

/*
 * Signing in to the admin dashboard. The username and password are ADMIN_USERNAME
 * and ADMIN_PASSWORD. A session is a signed cookie rather than a database row, so
 * it works across any number of servers. It lasts SESSION_SEC, and changing the
 * password (or the username) ends every session early, because both are part of
 * the signing key (see adminSettings in config.js).
 */

export const COOKIE = "vt_admin";
const SESSION_SEC = 12 * 60 * 60;

const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_CLIENTS = 10_000;

const sha256 = (text) => crypto.createHash("sha256").update(text).digest();
const sign = (payload) => crypto.createHmac("sha256", config.admin.sessionKey).update(payload).digest("base64url");

/** Whether these are the admin's username and password. Takes the same time whatever is wrong. */
export function checkCredentials(username, password) {
  const { admin } = config;
  if (!admin || typeof username !== "string" || typeof password !== "string") return false;
  // Hashing first makes the lengths equal, which timingSafeEqual needs. Both are
  // compared before either result is used, so the time doesn't say which was wrong.
  const userOk = crypto.timingSafeEqual(sha256(username), sha256(admin.username));
  const passwordOk = crypto.timingSafeEqual(sha256(password), sha256(admin.password));
  return userOk && passwordOk;
}

/** A new session token: "<payload>.<signature>". */
export function createSession(now = Date.now()) {
  const exp = Math.floor(now / 1000) + SESSION_SEC;
  const payload = Buffer.from(JSON.stringify({ u: config.admin.username, exp })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** The session in a token, or null if it's missing, forged, expired or from other credentials. */
export function readSession(token, now = Date.now()) {
  if (!config.admin || typeof token !== "string") return null;
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length) return null;
  const expected = Buffer.from(sign(payload));
  const got = Buffer.from(signature);
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  const { u, exp } = JSON.parse(Buffer.from(payload, "base64url")); // signed by us, so well formed
  if (u !== config.admin.username || !(exp * 1000 > now)) return null;
  return { username: u, expiresAt: new Date(exp * 1000).toISOString() };
}

/** The admin session from the request's cookie, or null. */
export function sessionFromRequest(req) {
  for (const part of (req.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === COOKIE) return readSession(part.slice(at + 1).trim());
  }
  return null;
}

function cookie(value, maxAgeSec) {
  const parts = [`${COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSec}`];
  if (config.admin?.secureCookie) parts.push("Secure");
  return parts.join("; ");
}

export const sessionCookie = (token) => cookie(token, SESSION_SEC);
export const clearedSessionCookie = () => cookie("", 0);

/**
 * Browsers attach cookies to requests that other sites start, too. A request
 * from the dashboard's own script carries this header, which another site can't
 * add without the server allowing it (CORS), and this server never does.
 */
export const fromAdminPage = (req) => req.get("x-admin-request") === "1";

// ---- Login rate limit -----------------------------------------------------------

const attempts = new Map(); // client -> { count, resetAt }

/**
 * Count a sign-in attempt from `client` (its IP address). Returns 0 if it may go
 * ahead, otherwise the seconds until it may try again. Every attempt counts, not
 * only failed ones: otherwise guessing past the limit would still reveal the
 * right password when it came up.
 */
export function limitSignIn(client, now = Date.now()) {
  if (attempts.size >= MAX_TRACKED_CLIENTS) {
    for (const [key, entry] of attempts) if (entry.resetAt <= now) attempts.delete(key);
    // Still full: drop the oldest, so memory stays bounded.
    if (attempts.size >= MAX_TRACKED_CLIENTS) attempts.delete(attempts.keys().next().value);
  }
  let entry = attempts.get(client);
  if (!entry || entry.resetAt <= now) attempts.set(client, (entry = { count: 0, resetAt: now + ATTEMPT_WINDOW_MS }));
  entry.count++;
  return entry.count > MAX_ATTEMPTS ? Math.ceil((entry.resetAt - now) / 1000) : 0;
}

/** After a successful sign-in, the client starts again from zero. */
export const forgetSignIns = (client) => attempts.delete(client);
