import crypto from "node:crypto";
import { fromAdminPage, sessionFromRequest } from "./adminSession.js";
import { signInUser, supabase } from "./store.js";

function bearer(req) {
  const h = req.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

/**
 * The Google-verified email behind a session, or null if it isn't a Google sign-in.
 * The anon key is public, so anyone can ask Supabase Auth directly for other kinds
 * of session (email and password, anonymous). Those must not get an account.
 * Only call this with a token Supabase has already accepted.
 */
function googleEmail(authUser, token) {
  // How this session signed in, e.g. [{ method: "oauth" }] or [{ method: "password" }].
  const { amr } = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
  if (!amr?.some((a) => a.method === "oauth")) return null;
  // Read the identity Google returned: users can edit their own user_metadata and email.
  const google = authUser.identities?.find((i) => i.provider === "google")?.identity_data;
  return google?.email_verified ? google.email : null;
}

/** Require a signed-in Google user (Authorization: Bearer <Supabase access token>); sets req.user. */
export async function requireUser(req, res, next) {
  const signInFirst = () => res.status(401).json({ error: "Sign in with Google to continue." });
  const token = bearer(req);
  if (!token) return signInFirst();

  const { data, error } = await supabase.auth.getUser(token);
  if (error) {
    // An outage or rate limit mustn't look like a bad session, which signs the user out.
    if (error.status >= 400 && error.status < 500 && error.status !== 429) return signInFirst();
    console.error("Could not verify a session:", error.message);
    return res.status(503).json({ error: "Sign-in can't be checked right now. Try again shortly." });
  }
  const email = googleEmail(data.user, token);
  if (!email) return signInFirst();

  req.user = await signInUser(data.user.id, email);
  next();
}

const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Require an admin: the ADMIN_TOKEN from the environment as a bearer token (for
 * scripts), or a session from the admin dashboard's sign-in. A session only
 * counts for a change (POST, PATCH, DELETE) that comes from the dashboard's own
 * page; see fromAdminPage. Sets req.admin to the session, if there is one.
 */
export function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_TOKEN;
  const got = bearer(req);
  const tokenOk =
    expected &&
    got.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  if (tokenOk) return next();

  const session = sessionFromRequest(req);
  if (!session) return res.status(401).json({ error: "Admin sign-in or token required" });
  if (!READ_ONLY.has(req.method) && !fromAdminPage(req)) {
    return res.status(403).json({ error: "Admin changes must come from the dashboard (X-Admin-Request header)" });
  }
  req.admin = session;
  next();
}
