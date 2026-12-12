// Staging's shared password (BASIC_AUTH="user:<bcrypt hash>"), asked for by the app itself now that no Caddy sits in front
// of it on Fly (docs/fly-and-dormant-plan.md). Off when unset, which is production.
//
// WebSockets: an upgrade never passes through Express, so this never sees /ws. That is fine: a socket needs a logged-in
// session (ws.ts, authorizeWithSession), and the only ways to get one (/auth, dev-login) are behind this password. Browsers
// don't reliably send Basic credentials on a WebSocket upgrade either, so asking for them there would break live updates.

import { createHash, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import type { NextFunction, Request, RequestHandler, Response } from "express";

export interface BasicAuthCredentials {
  user: string;
  hash: string;
}

// bcrypt's modular format, as OpenTofu's bcrypt() and `caddy hash-password` write it ($2a$), or other tools ($2b$, $2y$).
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/**
 * BASIC_AUTH parsed, or null when it is unset. Throws on a value that is set but malformed: starting without the password
 * would open staging to anyone, so the server refuses to start instead.
 */
export function basicAuthFromEnv(env: Record<string, string | undefined> = process.env): BasicAuthCredentials | null {
  const value = env.BASIC_AUTH?.trim();
  if (!value) return null;
  const colon = value.indexOf(":");
  const user = colon > 0 ? value.slice(0, colon) : "";
  const hash = colon > 0 ? value.slice(colon + 1) : "";
  if (!user || !BCRYPT_HASH.test(hash)) {
    throw new Error('BASIC_AUTH must be "user:<bcrypt hash>" (e.g. team:$2a$10$...)');
  }
  return { user, hash };
}

/** Paths a platform health check must reach without the password. */
const OPEN_PATHS = new Set(["/health", "/api/health"]);

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** Remembers a browser that has given the password, so the app's own 401s (logged out) don't make it ask again. */
export const BASIC_AUTH_COOKIE = "staging_pass";
const COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;

function cookieValue(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Asks for the password on every request except the health checks. bcrypt is slow on purpose (tens of milliseconds), and
 * a browser sends the header with every asset and API call, so the first correct answer is remembered as a SHA-256 and
 * later requests are compared against that, in constant time.
 *
 * A right answer also sets a cookie, which is accepted in place of the header. Chrome forgets the password it was given on
 * any 401, including the app's own "not logged in" ones (GET /api/me logged out), and then asked again for every later
 * request: a prompt per lazy-loaded chunk. The cookie is a hash of the user and the password's bcrypt hash, so it can't be
 * made without the secret, and a new password ends every old cookie.
 */
export function basicAuthMiddleware(credentials: BasicAuthCredentials, opts: { realm?: string } = {}): RequestHandler {
  const challenge = `Basic realm="${opts.realm ?? "Tectonic Bingo"}", charset="UTF-8"`;
  const expectedUser = sha256(credentials.user);
  const passCookie = sha256(`basic-auth-cookie:${credentials.user}:${credentials.hash}`);
  let verified: Buffer | null = null;

  const refuse = (res: Response) => {
    res.status(401).setHeader("WWW-Authenticate", challenge).setHeader("Cache-Control", "no-store").type("text/plain").send("This site needs a password.");
  };
  const remember = (req: Request, res: Response) => {
    const secure = req.secure ? "; Secure" : "";
    res.append("Set-Cookie", `${BASIC_AUTH_COOKIE}=${passCookie.toString("hex")}; Path=/; Max-Age=${COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Lax${secure}`);
  };

  return (req: Request, res: Response, next: NextFunction) => {
    if (OPEN_PATHS.has(req.path)) return next();

    const cookie = cookieValue(req, BASIC_AUTH_COOKIE);
    if (cookie && /^[0-9a-f]{64}$/.test(cookie) && timingSafeEqual(Buffer.from(cookie, "hex"), passCookie)) return next();

    const header = req.headers.authorization ?? "";
    const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
    if (!match) return refuse(res);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const digest = sha256(decoded);
    if (verified && timingSafeEqual(digest, verified)) {
      remember(req, res);
      return next();
    }

    const colon = decoded.indexOf(":");
    if (colon < 0) return refuse(res);
    // Both halves are always checked, so a wrong user name takes as long as a wrong password.
    const userOk = timingSafeEqual(sha256(decoded.slice(0, colon)), expectedUser);
    bcrypt.compare(decoded.slice(colon + 1), credentials.hash).then(
      (passwordOk) => {
        if (!userOk || !passwordOk) return refuse(res);
        verified = digest;
        remember(req, res);
        next();
      },
      (err: unknown) => next(err),
    );
  };
}
