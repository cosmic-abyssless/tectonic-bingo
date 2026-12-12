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

/**
 * Asks for the password on every request except the health checks. bcrypt is slow on purpose (tens of milliseconds), and
 * a browser sends the header with every asset and API call, so the first correct answer is remembered as a SHA-256 and
 * later requests are compared against that, in constant time.
 */
export function basicAuthMiddleware(credentials: BasicAuthCredentials, opts: { realm?: string } = {}): RequestHandler {
  const challenge = `Basic realm="${opts.realm ?? "Tectonic Bingo"}", charset="UTF-8"`;
  const expectedUser = sha256(credentials.user);
  let verified: Buffer | null = null;

  const refuse = (res: Response) => {
    res.status(401).setHeader("WWW-Authenticate", challenge).setHeader("Cache-Control", "no-store").type("text/plain").send("This site needs a password.");
  };

  return (req: Request, res: Response, next: NextFunction) => {
    if (OPEN_PATHS.has(req.path)) return next();

    const header = req.headers.authorization ?? "";
    const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
    if (!match) return refuse(res);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const digest = sha256(decoded);
    if (verified && timingSafeEqual(digest, verified)) return next();

    const colon = decoded.indexOf(":");
    if (colon < 0) return refuse(res);
    // Both halves are always checked, so a wrong user name takes as long as a wrong password.
    const userOk = timingSafeEqual(sha256(decoded.slice(0, colon)), expectedUser);
    bcrypt.compare(decoded.slice(colon + 1), credentials.hash).then(
      (passwordOk) => {
        if (!userOk || !passwordOk) return refuse(res);
        verified = digest;
        next();
      },
      (err: unknown) => next(err),
    );
  };
}
