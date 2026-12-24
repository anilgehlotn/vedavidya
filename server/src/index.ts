import "./env.js";
import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import sharp from "sharp";
import path from "node:path";
import fs from "node:fs";
import { ZodError } from "zod";
import { requireAuth, demoReadOnly, optionalAuth } from "./auth.js";
import { rateLimit } from "./ratelimit.js";
import { z as zod } from "zod";
import { publicRoutes } from "./routes/public.js";
import { orgRoutes, ClientError } from "./routes/org.js";
import { paperRoutes, recoverPaperJobs } from "./routes/papers.js";
import { testRoutes, recoverEvaluations } from "./routes/tests.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { settingsRoutes } from "./routes/settings.js";
import { practiceRoutes, recoverPractice } from "./routes/practice.js";
import { profileRoutes } from "./routes/profile.js";
import { teachRoutes } from "./routes/teach.js";
import { reportRoutes } from "./routes/reports.js";
import { sendReportRoutes } from "./routes/sendreports.js";
import { uploadRoutes, cleanStaleUploads } from "./routes/uploads.js";
import { adminRoutes } from "./routes/admin.js";
import { budget5Routes } from "./budget5/routes.js";
import { onJobDone, startJobs } from "./lib/jobs.js";
import { one, STORAGE_PERSISTENT, DATA_DIR } from "./db.js";
import { scheduleBackups } from "./lib/backup.js";
import { CLOUD, CLOUD_PROBLEM } from "./lib/cloud.js";
import { cloudReady, finalSave, saveToCloud, takeOver } from "./lib/cloudsync.js";
import { FileProblem } from "./lib/files.js";
import { CreditError } from "./lib/credits.js";
import { log, newRequestId, pruneErrors, recordError } from "./lib/log.js";
import { AppError } from "./lib/errors.js";

const PROD = process.env.NODE_ENV === "production";
// Image work (photos, PDF pages): keep libvips' memory small and one thread per image, so many at once fit in RAM.
sharp.cache({ memory: 24, files: 0, items: 40 });
sharp.concurrency(1);
if (CLOUD_PROBLEM || !cloudReady()) {
  // Never save an unchecked database over the good copy (start with "npm run restore" first, as the Docker image does).
  console.error(CLOUD_PROBLEM ?? "Cloud storage is set up but the saved database wasn't restored first. Run: npm run restore");
  process.exit(1);
}
const app = express();
app.disable("x-powered-by");
// Every request gets an ID (or keeps a sane one from the proxy): sent back as X-Request-Id and in every error, so one
// failing request can be found in the logs. Slow (>3 s) and failed (5xx) requests are logged.
const SLOW_MS = Number(process.env.SLOW_REQUEST_MS ?? 3000);
app.use((req, res, next) => {
  const incoming = String(req.headers["x-request-id"] ?? "");
  req.requestId = /^[\w-]{8,64}$/.test(incoming) ? incoming : newRequestId();
  res.setHeader("X-Request-Id", req.requestId);
  const start = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    if (res.statusCode >= 500 || ms > SLOW_MS || process.env.LOG_REQUESTS === "1")
      log[res.statusCode >= 500 ? "error" : ms > SLOW_MS ? "warn" : "info"](ms > SLOW_MS && res.statusCode < 500 ? "http.slow" : "http.request", {
        request_id: req.requestId, method: req.method, path: req.originalUrl.split("?")[0], status: res.statusCode, ms: Math.round(ms), user: req.user?.id, org: req.user?.org_id });
  });
  next();
});
// With cloud storage, this server starts saving (and marking) once visitors reach it, not while Render is still checking
// it and the previous one is in charge; after 3 minutes it does so anyway.
if (CLOUD) {
  let claimed = false;
  const claim = () => { if (claimed) return; claimed = true; takeOver().then(startWork, (e) => { claimed = false; log.error("cloud.takeover_failed", { message: (e as Error).message }); }); };
  app.use((req, _res, next) => { if (req.path !== "/api/health" && !/^(Render|Go-http)/i.test(String(req.headers["user-agent"] ?? ""))) claim(); next(); });
  setTimeout(claim, Number(process.env.CLOUD_CLAIM_MS ?? 180_000)).unref();
  setInterval(() => { if (!claimed) claim(); }, 200_000).unref();
}
app.set("trust proxy", 1); // behind Render's proxy: use the real client IP for rate limits

// The site and API share one origin in production, so cross-origin access is only needed in development.
if (!PROD) app.use(cors());
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (PROD) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  // Content-Security-Policy: only this site's own scripts can run; fonts from Google Fonts; files shown via blob: URLs.
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob:", "connect-src 'self'",
    "frame-src 'self' blob:", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ].join("; "));
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  next();
});
app.use(express.json({ limit: "2mb" }));

// Render's health check: the server answers and the database can be read.
app.get("/api/health", (_req, res) => {
  // storage: "persistent" when the data is on its own disk, "cloud" when a copy is kept in cloud storage; "temporary" means every deploy erases it.
  try { one("SELECT 1"); res.json({ ok: true, storage: STORAGE_PERSISTENT ? "persistent" : CLOUD ? "cloud" : "temporary" }); } catch { res.status(503).json({ ok: false }); }
});
// Crash reports from the browser (the app's error screen and unhandled errors), so a problem on a teacher's phone can
// be found on the Platform page. Rate-limited; sizes capped; never fails.
app.post("/api/client-errors", rateLimit("client-errors", 30, 10 * 60_000), optionalAuth, (req, res) => {
  const b = zod.object({ message: zod.string().max(1000), stack: zod.string().max(6000).optional(), url: zod.string().max(500).optional(),
    component: zod.string().max(3000).optional(), kind: zod.string().max(40).optional() }).safeParse(req.body);
  if (!b.success) return res.status(400).json({ error: "Invalid report" });
  const id = recordError({ source: "client", code: "CLIENT_ERROR", message: b.data.message, route: b.data.url ?? null, requestId: req.requestId,
    userId: req.user?.id, orgId: req.user?.org_id, ref: [b.data.kind, String(req.headers["user-agent"] ?? "").slice(0, 160)].filter(Boolean).join(" · "),
    detail: [b.data.stack, b.data.component ? `Component stack:${b.data.component}` : null].filter(Boolean).join("\n") });
  res.json({ error_id: id });
});
// Test-only: a route that fails on purpose, to check the error path end to end (never enabled in production).
if (process.env.ENABLE_TEST_ROUTES === "1") {
  app.get("/api/__test/fail", optionalAuth, () => { throw new Error("Deliberate test failure"); });
  app.get("/api/__test/fail-async", optionalAuth, (_req, _res, next) => { Promise.reject(new Error("Deliberate async test failure")).catch(next); });
}
app.use("/api", publicRoutes);
app.use("/api", requireAuth, demoReadOnly, orgRoutes, paperRoutes, testRoutes, practiceRoutes, profileRoutes, teachRoutes, reportRoutes, sendReportRoutes, analyticsRoutes, settingsRoutes, uploadRoutes, adminRoutes);
app.use("/api", requireAuth, demoReadOnly, budget5Routes);
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));

const onError: ErrorRequestHandler = (err, req, res, _next) => {
  if (res.headersSent) { recordError({ source: "http", message: `Error after the response started: ${err?.message ?? err}`, error: err, route: `${req.method} ${req.originalUrl.split("?")[0]}`, requestId: req.requestId, userId: req.user?.id, orgId: req.user?.org_id }); return res.end(); }
  if (err instanceof ZodError) return res.status(400).json({ error: err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") });
  if (err instanceof ClientError) return res.status(err.status).json({ error: err.message });
  if (err instanceof FileProblem) return res.status(400).json({ error: err.message });
  if (err instanceof CreditError) return res.status(402).json({ error: err.message, code: "no_credits" });
  if (err instanceof AppError && err.status < 500) return res.status(err.status).json({ error: err.message, code: err.code, ...(err.hint ? { hint: err.hint } : {}) });
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "This piece of the upload is too large. Refresh the page and try again." });
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
  if (err?.code === "ERR_SQLITE_ERROR" && /UNIQUE/.test(String(err.message))) return res.status(409).json({ error: "That already exists" });
  // Anything else is a bug or an outage: keep it (with the stack) under an error ID the user can quote. Errors the app
  // understands (AppError, e.g. Claude busy or down during a request) keep their own message, written for users.
  const code = err instanceof AppError ? err.code : typeof err?.code === "string" ? err.code : "INTERNAL";
  const errorId = recordError({ source: "http", code, message: String(err?.message ?? err), error: err, route: `${req.method} ${req.originalUrl.split("?")[0]}`,
    requestId: req.requestId, userId: req.user?.id, orgId: req.user?.org_id });
  const shown = err instanceof AppError ? err.message : PROD ? "Something went wrong on our side. Please try again." : String(err?.message ?? err);
  res.status(err instanceof AppError ? err.status : 500).json({ error: `${shown} (ref ${errorId})`, error_id: errorId, request_id: req.requestId, code });
};
app.use(onError);

// In production the API also serves the built frontend.
const webDist = path.resolve("../web/dist");
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist, { maxAge: "1h", setHeaders: (res, p) => { if (p.includes("/assets/")) res.setHeader("Cache-Control", "public, max-age=31536000, immutable"); } }));
  app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(webDist, "index.html")));
}

const startWork = () => { recoverPaperJobs(); recoverEvaluations(); recoverPractice(); startJobs(); };
if (!CLOUD) startWork(); else onJobDone(() => void saveToCloud());
scheduleBackups();
cleanStaleUploads();
setInterval(cleanStaleUploads, 3600_000).unref();

// Last-resort safety nets: an unexpected async error is recorded instead of taking the whole server down. A synchronous
// crash outside any request is recorded too; the process then exits so Render restarts it in a clean state.
if (PROD && !STORAGE_PERSISTENT && !CLOUD) log.error("storage.temporary", { data_dir: DATA_DIR, message: "DATA IS NOT ON A PERSISTENT DISK: every deploy or restart erases all accounts, tests and uploads. On Render: add a Disk mounted at " + DATA_DIR + "." });
process.on("unhandledRejection", (err) => { recordError({ source: "process", code: "UNHANDLED_REJECTION", message: String((err as Error)?.message ?? err), error: err }); });
process.on("uncaughtException", (err) => { recordError({ source: "process", code: "UNCAUGHT_EXCEPTION", message: err.message, error: err }); setTimeout(() => process.exit(1), 200).unref(); });
pruneErrors();
setInterval(pruneErrors, 6 * 3600_000).unref();

const port = Number(process.env.PORT ?? 4000);
const server = app.listen(port, () => console.log(`Veda Vidya API on http://localhost:${port}`));
// Keep idle connections open longer than Render's proxy does, so it never reuses one the server just closed
// (that race shows up as random "connection reset" errors under load).
server.keepAliveTimeout = 75_000;
server.headersTimeout = 76_000;
server.requestTimeout = 10 * 60_000; // slow phone uploads of a large piece still finish
// On deploy/restart: stop taking new requests and let running ones finish (jobs left running are resumed on start).
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => {
  if (stopping) return; stopping = true;
  console.log(`${sig}: finishing open requests, then stopping`);
  const done = () => void finalSave().finally(() => process.exit(0)); // the last changes reach cloud storage first
  server.close(done);
  server.closeIdleConnections();
  setTimeout(done, 8_000).unref();
  setTimeout(() => process.exit(0), 25_000).unref();
});
