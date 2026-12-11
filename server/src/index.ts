// Must be the first import — see env.ts for why a plain dotenv.config() call
// positioned before these other imports does not actually run first.
import { isDevModeActive } from "./devMode";
import "./env";
import "./instrument";
import * as Sentry from "@sentry/node";
import path from "path";
import fs from "fs";
import http from "http";
import compression from "compression";
import express from "express";
import session from "express-session";
import createSqliteStoreFactory from "better-sqlite3-session-store";
import cors from "cors";
import passport from "passport";
import { configurePassport } from "./auth/discord";
import authRouter from "./routes/auth";
import devRouter from "./routes/dev";
import meRouter from "./routes/me";
import bingosRouter from "./routes/bingos";
import modRouter from "./routes/mod";
import buyinsRouter from "./routes/buyins";
import adminRouter from "./routes/admin";
import siteAdminRouter from "./routes/siteAdmin";
import historicalScreenshotsRouter from "./routes/historicalScreenshots";
import osrsItemsRouter from "./routes/osrsItems";
import bugReportsRouter from "./routes/bugReports";
import { errorHandler } from "./middleware/errorHandler";
import { requireGuildMember } from "./middleware/requireGuildMember";
import { broadcastAccessChanges } from "./middleware/broadcastAccessChanges";
import { auditContext } from "./audit/middleware";
import { authorizeWithSession, closeWebSocketServer, initWebSocketServer } from "./ws";
import { DB_PATH, db, sqlite } from "./db";
import { refreshPricesAndFill } from "./services/gpValueService";
import { fillAuditSearchText } from "./audit/searchText";
import { redateDropsToSignupTimezones } from "./services/achievementService";
import { startWomReads } from "./services/womReadService";
import { startDiscordAvatarRefresh } from "./services/discordAvatarService";
import { startBingoStarts } from "./services/bingoStartService";
import { startNotificationRounds } from "./services/notificationScheduler";
import { installDmHandoff } from "./services/notificationDm";
import { installPresenceListener } from "./services/notificationPresence";
import { UPLOADS_DIR, WIKI_ICONS_DIR, getAdminDiscordIds, sessionCookieSecure } from "./config";
import { isOcrEnabled, warmOcr } from "./ocr";
import { shouldWarmOcr } from "./ocrConfig";
import { serveWikiIcons } from "./middleware/wikiIcons";
import { getKnownItemNames } from "./services/itemNames";
import { isOsrsItemSearchEnabled } from "./routes/osrsItems";
import { serveUploads } from "./middleware/staticCaching";
import { mountClientApp } from "./middleware/clientApp";
import { readRuntimeConfig } from "./runtimeConfig";
import { getTectonicConfig } from "./services/tectonicService";
import { installProcessLogHandlers, log, requestLog } from "./log";
import clientErrorsRouter from "./routes/clientErrors";
import { shouldReportError } from "./errorReporting";
import { createMcpRouter } from "./mcp/router";
import { startReplicaJob } from "./mcp/sql/replica";
import { LoadWarnings, loadWarningSettings, loadWarningsEnabled, startEventLoopMonitor } from "./loadWarnings";
import { loadWarningsMiddleware } from "./middleware/loadWarnings";
import { REACTION_PATH, REACTIONS_PER_WINDOW, WriteLimit, writeLimitMiddleware, writeLimitPerWindow, type WriteLimitHit } from "./middleware/writeLimit";
import { buildHeaders, readBuildId, setBuildId } from "./buildInfo";
import { dormantMiddleware } from "./middleware/dormant";
import { siteDormant } from "./dormant";
import { basicAuthFromEnv, basicAuthMiddleware, type BasicAuthCredentials } from "./middleware/basicAuth";

const REQUIRED_ENV = [
  "DISCORD_CLIENT_ID",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_CALLBACK_URL",
  "DISCORD_GUILD_ID",
  "SESSION_SECRET",
  "CLIENT_URL",
] as const;

const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length > 0) {
  log.error("missing required env", { keys: missing });
  process.exit(1);
}

if (getAdminDiscordIds().length === 0) {
  log.warn("ADMIN_DISCORD_IDS is not set — no user will bootstrap as a site admin");
}

// FEEDBACK_SECRET keys Feedback responses to their Players without naming them (services/feedbackService.ts). Only the
// Feedback form needs it, so the server runs without it, with Feedback forms taking no answers. It must never change
// while a form has responses: a form whose responses were keyed with another secret takes no answers either.
const feedbackSecret = process.env.FEEDBACK_SECRET ?? "";
if (feedbackSecret.trim() === "") {
  log.warn("FEEDBACK_SECRET is not set — Feedback forms take no answers until it is");
} else if (feedbackSecret.length < 32) {
  log.warn("FEEDBACK_SECRET is shorter than 32 characters — use a long random value (openssl rand -hex 32)");
}

// Staging's shared password (middleware/basicAuth.ts). A value that is set but malformed stops the server rather than
// leaving the site open.
let basicAuth: BasicAuthCredentials | null = null;
try {
  basicAuth = basicAuthFromEnv();
} catch (err) {
  log.error("BASIC_AUTH is malformed", { err });
  process.exit(1);
}

installProcessLogHandlers();

const app = express();
const PORT = process.env.PORT ?? 3001;

// Railway (and most PaaS hosts) terminate TLS at a reverse proxy and forward
// plain HTTP internally — without this, req.secure is always false behind
// that proxy, which silently breaks the `cookie.secure: true` session below
// in production (the browser never gets the session cookie). Harmless in
// dev, where there's no proxy in front and this is a no-op.
app.set("trust proxy", 1);

// Unauthenticated, no session, no SPA. Must be registered before static
// files and the index.html fallback — otherwise GET /health is the React
// app, which client-navigates to `/`. Railway healthcheck path: `/health`.
function health(_req: express.Request, res: express.Response): void {
  try {
    sqlite.prepare("SELECT 1").get();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true });
  } catch {
    res.status(503).setHeader("Cache-Control", "no-store").json({ ok: false });
  }
}
app.get("/health", health);
app.get("/api/health", health);

// Ahead of everything else (sessions, logins, the MCP server, the client), so nothing but the health checks answers
// without the password. WebSocket upgrades never reach Express: see basicAuth.ts for why that is safe.
if (basicAuth) app.use(basicAuthMiddleware(basicAuth));

// CORS - allow requests from the React client. Only matters when the client
// is served from a different origin than this API (local dev, where Vite
// runs on its own port) — a same-origin production deploy (see the static
// serving below) never sends a cross-origin request here at all, so this is
// effectively inert there, not something to strip out for that case.
app.use(
  cors({
    origin: process.env.CLIENT_URL,
    credentials: true,
  })
);

// Default 100kb is too small for a bingo board import/export document — a
// board with many tiles and deep requirement trees can run several MB of
// JSON (see POST /api/admin/bingos/import).
app.use(express.json({ limit: "50mb" }));

// gzip/deflate for API JSON (the board is ~175 KB raw, ~18 KB compressed). The
// default filter skips already-compressed types, so images pass through, and a
// response that already has a Content-Encoding is left alone: the client's
// hashed assets go out as the build's own Brotli/gzip copies (precompressedAssets).
app.use(compression());

// Session middleware — backed by SQLite so sessions survive a server restart
// (the express-session default MemoryStore does not).
const SqliteStore = createSqliteStoreFactory(session);
type SessionStoreWithCleanup = InstanceType<typeof SqliteStore> & {
  startInterval: () => void;
  clearExpiredSessions: () => void;
  _sessionCleanup?: NodeJS.Timeout;
};
// The store's setInterval is not unref'd (and `expired.clear: false` is
// ignored — the library does `clear || true`). Replace it so drain can exit.
(SqliteStore.prototype as SessionStoreWithCleanup).startInterval = function (this: SessionStoreWithCleanup) {
  const id = setInterval(() => this.clearExpiredSessions(), 15 * 60 * 1000);
  id.unref();
  this._sessionCleanup = id;
};
const sessionStore = new SqliteStore({ client: sqlite }) as SessionStoreWithCleanup;
const sessionMiddleware = session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET!,
  resave: false,
  saveUninitialized: false,
  // Every response pushes the cookie's expiry out again, so a login lasts 30 days from the last visit, not from the
  // login: a bingo runs longer than a week, and nobody should be sent back to Discord's login partway through.
  rolling: true,
  cookie: {
    secure: sessionCookieSecure(),
    httpOnly: true,
    maxAge: 1000 * 60 * 60 * 24 * 30, // 30 days
  },
});
app.use(sessionMiddleware);

// Passport
configurePassport();
// Also run by hand on WebSocket upgrades (see initWebSocketServer below), which never pass through Express.
const sessionAuth = [sessionMiddleware, passport.initialize(), passport.session()];
app.use(...sessionAuth);
// Which account hit an error, by internal id only (no name or Discord details).
app.use((req, _res, next) => {
  // An anonymous route (the Feedback form's) clears this again: anonymous() in audit/middleware.ts.
  if (req.user) Sentry.setUser({ id: req.user.id });
  next();
});

// Opens the per-request audit actor/requestId context — must run after
// passport.session() (needs req.user) and before the routers.
app.use(auditContext);
app.use(requestLog);
// Unsampled counters that raise Sentry warning issues when the server is slow or flooded (loadWarnings.ts).
const loadWarnings = loadWarningsEnabled() ? new LoadWarnings({ settings: loadWarningSettings() }) : null;
if (loadWarnings) app.use(loadWarningsMiddleware(loadWarnings));
// The build this server serves, on every API response, so an open page from an older build offers a reload (buildInfo.ts).
const CLIENT_DIST = path.join(__dirname, "../../client/dist");
setBuildId(readBuildId(CLIENT_DIST));
app.use("/api", buildHeaders);
// Between Bingos (SITE_DORMANT=true) only Site Admins can write, bar a few page-state writes (middleware/dormant.ts).
if (siteDormant()) app.use(dormantMiddleware());
// One user's API writes are capped, so one page (or an old tab) can't flood the server (middleware/writeLimit.ts).
const writesPerWindow = writeLimitPerWindow();
if (writesPerWindow) {
  const onLimited = loadWarnings ? (hit: WriteLimitHit) => loadWarnings.recordWriteLimited(hit) : undefined;
  app.use(writeLimitMiddleware(new WriteLimit(writesPerWindow), onLimited));
  app.use(writeLimitMiddleware(new WriteLimit(REACTIONS_PER_WINDOW), onLimited, { only: REACTION_PATH }));
}

// Uploads — serve screenshots and tile images stored locally, to logged-in clan members only.
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
app.use("/uploads", ...serveUploads(UPLOADS_DIR));

// OSRS wiki item icons, fetched once and served from disk (players never hit the
// wiki). Public reference data, so it lives outside /api and is cached publicly.
// Any item's icon, for the UI as well as boards: a name no board uses is only
// looked up for a signed-in viewer, so this isn't an open proxy to the wiki.
app.use(
  "/wiki-icons",
  serveWikiIcons({ dir: WIKI_ICONS_DIR, mayLookUp: (name, req) => !!req.user || getKnownItemNames().has(name), enabled: isOsrsItemSearchEnabled }),
);

// Routes
app.use("/auth", authRouter);
// The admin MCP server for Claude: OAuth endpoints and documents at the root, the MCP endpoint at /mcp.
// Built at startup; the SDK refuses a plain-HTTP issuer other than localhost, which only costs this feature.
let mcpEnabled = false;
try {
  app.use(createMcpRouter(db));
  mcpEnabled = true;
} catch (err) {
  log.warn("admin MCP server disabled", { err });
}
app.use("/api/me", meRouter);
app.use("/api/admin", siteAdminRouter);
// Ahead of every router under a bingo: a write that changes someone's roles there tells them (access_changed).
app.use("/api/bingos/:slug", broadcastAccessChanges);
app.use("/api/bingos", requireGuildMember, bingosRouter);
app.use("/api/bingos/:slug/mod", requireGuildMember, modRouter);
app.use("/api/bingos/:slug/buyins", requireGuildMember, buyinsRouter);
// Ahead of the admin router: a Historical Bingo's screenshot uploads, the one write it takes.
app.use("/api/bingos/:slug/admin/historical", requireGuildMember, historicalScreenshotsRouter);
app.use("/api/bingos/:slug/admin", requireGuildMember, adminRouter);
app.use("/api/osrs-items", osrsItemsRouter);
// Dev-only tooling (test data generator): only exists while dev mode is on.
if (isDevModeActive()) app.use("/api/dev", devRouter);
app.use("/api/bug-reports", bugReportsRouter);
app.use("/api/client-errors", clientErrorsRouter);

// Serve the built client (client/dist) so the whole site — API, WS, and
// frontend — comes from one origin in production: no CORS, no cookie-domain
// mismatch, and the client's already-relative fetch/WS URLs (see
// WebSocketContext.tsx's `window.location.host`) just work unmodified.
// The built client, when there is one (see mountClientApp; in dev the client is served by Vite instead).
mountClientApp(app, CLIENT_DIST, readRuntimeConfig());

// After every route, before our own handler: reports unexpected errors (not deliberate 4xx refusals) to Sentry.
Sentry.setupExpressErrorHandler(app, { shouldHandleError: shouldReportError });
app.use(errorHandler);

const server = http.createServer(app);
// A socket needs a logged-in clan member, checked against the same session store and Passport user as HTTP requests.
initWebSocketServer(server, authorizeWithSession(sessionAuth));

let stopEventLoopMonitor: (() => void) | null = null;
server.listen(PORT, () => {
  log.info("server listening", {
    port: Number(PORT),
    nodeEnv: process.env.NODE_ENV ?? "<unset>",
    tectonic: Boolean(getTectonicConfig()),
    ocr: isOcrEnabled(),
    dormant: siteDormant(),
    dbDir: path.dirname(DB_PATH),
    devMode: isDevModeActive(),
  });
  // After the server is up and taking requests, so a slow model download never delays a deploy going healthy.
  if (shouldWarmOcr()) void warmOcr();
  // Loads the GE price table and prices any claims still missing a Drop value (including ones made before Drop values existed).
  void refreshPricesAndFill(db);
  // Makes audit entries written before search_text existed (or cleared after a rewording) searchable.
  try {
    const filled = fillAuditSearchText(db);
    if (filled) log.info("audit search text filled", { rows: filled });
  } catch (err) {
    log.error("audit search text fill failed", { err });
  }
  // Drops dated on the poster's device before their time of day was the credited Player's Signup time zone.
  try {
    const redated = redateDropsToSignupTimezones(db);
    if (redated) log.info("drops re-dated to signup time zones", { rows: redated });
  } catch (err) {
    log.error("re-dating drops to signup time zones failed", { err });
  }
  // Hourly Wise Old Man snapshot reads for Titles, paced within WOM's rate limit.
  startWomReads(db);
  // Players' Discord pictures (their own in the clan's server when set), read by the bot daily: a login alone could be weeks apart.
  startDiscordAvatarRefresh(db);
  // Each Bingo goes Live by itself at its start date, checked every few seconds.
  startBingoStarts(db);
  // Notifications (CONTEXT.md): the audit log's entries no request drained, Discord DMs that are due, and the kinds no
  // request makes (Queue waiting long, the Superlative reminder). A new install starts reading the log at its end.
  installDmHandoff();
  installPresenceListener(db);
  startNotificationRounds(db);
  // The admin MCP server's SQL tool reads a copy of the database with secrets removed, rebuilt every 5 minutes.
  if (mcpEnabled) startReplicaJob(DB_PATH);
  if (loadWarnings) stopEventLoopMonitor = startEventLoopMonitor(loadWarnings);
});

// SQLite cannot be shared by overlapping replicas. On SIGTERM (Railway
// replace), drain HTTP, drop WS clients, close the DB, then exit so the
// new replica can take the volume. Force-exit inside Railway's ~10s grace.
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("shutdown", { signal });
  closeWebSocketServer();
  stopEventLoopMonitor?.();
  if (sessionStore._sessionCleanup) clearInterval(sessionStore._sessionCleanup);
  server.close(() => {
    // Give Sentry a moment to send anything still buffered (a no-op when it is switched off).
    void Sentry.close(2000).finally(() => {
      sqlite.close();
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
