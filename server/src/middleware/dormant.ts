import type { NextFunction, Request, RequestHandler, Response } from "express";
import { requestPath } from "../log";
import { SITE_DORMANT_MESSAGE } from "../dormant";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * API writes anyone may make while the site is dormant, by method ("*": any) and path (the route isn't matched yet
 * when this runs). Without them the site can't be browsed cleanly, or they only record that someone looked.
 * Everything outside /api passes too: logins (/auth), the MCP server, and /uploads and /wiki-icons, which make image
 * variants and icons on demand.
 */
export const DORMANT_EXEMPT: readonly { method: string; path: RegExp }[] = [
  { method: "POST", path: /^\/api\/client-errors\/?$/ }, // logs only
  { method: "POST", path: /^\/api\/bug-reports\/?$/ }, // a Player who finds something broken can still say so
  // Page state: what the viewer has open, seen or dismissed.
  { method: "POST", path: /^\/api\/bingos\/[^/]+\/presence$/ },
  { method: "POST", path: /^\/api\/bingos\/[^/]+\/catch-up\/dismiss$/ },
  { method: "POST", path: /^\/api\/bingos\/[^/]+\/achievements\/opened$/ },
  { method: "POST", path: /^\/api\/bingos\/[^/]+\/achievements\/popups-shown$/ },
  { method: "POST", path: /^\/api\/me\/tutorial-seen$/ },
  { method: "PUT", path: /^\/api\/me\/settings$/ }, // Board size and Animations: how the viewer browses
  { method: "*", path: /^\/api\/me\/notifications(\/|$)/ }, // the viewer's own Inbox and notification settings
  // Revoking one's own Claude connection: the MCP server keeps working while dormant, so its way out must too.
  { method: "DELETE", path: /^\/api\/me\/mcp-connections\/[^/]+$/ },
];

/** Whether a write to this path is allowed for everyone while dormant. */
export function dormantExempt(method: string, path: string): boolean {
  // Lower-cased: Express matches its routes case-insensitively, so /API/... reaches the same routers.
  const p = path.toLowerCase();
  if (p !== "/api" && !p.startsWith("/api/")) return true;
  return DORMANT_EXEMPT.some((e) => (e.method === "*" || e.method === method) && e.path.test(p));
}

/**
 * While the site is dormant, refuses every API write but a Site Admin's, and the exempt ones, with a 423 and the app's
 * usual { error, code }. Not a 403 (the client would ask for the viewer's permissions again), a 429 (the Slow down
 * notice) or a 5xx (reported as a server error). Mount after auditContext and requestLog, before the write limit, and
 * only when dormant (siteDormant()).
 */
export function dormantMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (READ_METHODS.has(req.method) || req.user?.isAdmin || dormantExempt(req.method, requestPath(req.originalUrl || req.url))) {
      next();
      return;
    }
    res.status(423).json({ error: SITE_DORMANT_MESSAGE, code: "site_dormant" });
  };
}
