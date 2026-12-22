// Durable background jobs, stored in SQLite: queued → processing → completed | failed.
// Each job gets up to 3 tries with exponential backoff; errors are stored. Jobs left "processing" by a
// restart go back to the queue. Work that parses files or calls the AI always runs here, never in a request.
import { AsyncLocalStorage } from "node:async_hooks";
import { all, json, one, run, uid } from "../db.js";
import { AppError } from "./errors.js";
import { log, recordError } from "./log.js";

/** An error that retrying won't fix (bad file, missing key, no credits...). The job fails at once. */
export class PermanentError extends AppError {
  constructor(message: string, code = "PERMANENT", opts: { status?: number; hint?: string; cause?: unknown } = {}) { super(code, message, { ...opts, retryable: false }); }
}
/** Errors may say whether retrying could help (e.g. AiError for rate limits vs. a rejected key). */
const isRetryable = (e: unknown) => !(e instanceof PermanentError) && (e as { retryable?: boolean })?.retryable !== false;

export interface JobRow { id: string; org_id: string | null; type: string; payload: string; attempts: number; max_attempts: number; dedupe_key: string | null; created_at?: string }
/** How a try ended badly: error code, the stage it was in, and (for a final failure) the error ID users see. */
export interface FailureInfo { code: string; stage: string | null; errorId: string | null; busy: boolean; message: string }
interface JobType<P> {
  run: (payload: P, job: JobRow) => Promise<unknown>;
  /** Called when the job has failed for good (after its last try or a permanent error). */
  onFail?: (payload: P, message: string, job: JobRow, info: FailureInfo) => void;
  /** Called when a try failed and another one is scheduled. */
  onRetry?: (payload: P, message: string, job: JobRow, nextTryInSeconds: number, busy: boolean, info: FailureInfo) => void;
  concurrency: number;
  /** A try that runs longer than this is stopped (its AI requests are cancelled) and retried. Default JOB_TIMEOUT_MS. */
  timeoutMs?: number;
  /** For error records: what the job is about, e.g. "attempt att_123". */
  describe?: (payload: P) => string;
}

// ---- The running job's context: its stop signal and current stage, readable from any code it calls ----
interface JobContext { job: JobRow; signal: AbortSignal; stage: string | null }
const jobStore = new AsyncLocalStorage<JobContext>();
export const jobContext = () => jobStore.getStore();
/** Marks the stage the running job has reached (saved on the job, shown in failures and on the Platform page). */
export function stage(name: string) {
  const c = jobStore.getStore();
  if (!c) return;
  c.stage = name;
  try { run("UPDATE jobs SET stage = ? WHERE id = ?", name, c.job.id); } catch { /* best effort */ }
}
/** Throws if the running job has been stopped (time limit), so long work can stop at a safe point. */
export function checkStopped() {
  const c = jobStore.getStore();
  if (c?.signal.aborted) throw c.signal.reason instanceof Error ? c.signal.reason : new AppError("JOB_TIMEOUT", "Stopped: the time limit was reached.", { retryable: true });
}
const DEFAULT_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS ?? 20 * 60_000);
const codeOfError = (e: unknown) => (e instanceof AppError ? e.code : typeof (e as { code?: unknown })?.code === "string" ? String((e as { code: string }).code) : "INTERNAL");
const types = new Map<string, JobType<any>>();
const active = new Map<string, number>();
/** Running jobs per type and institute, so institutes take turns (see claim). */
const activeByOrg = new Map<string, number>();
const orgKey = (type: string, org: string | null) => `${type}|${org ?? "-"}`;
/** Claude busy (rate limit / overload): wait this long and try again, without using up one of the job's tries,
 *  for up to BUSY_GIVE_UP_HOURS after the job was queued. */
const BUSY_RETRY_SECONDS = 45;
const BUSY_GIVE_UP_HOURS = Number(process.env.JOB_BUSY_GIVE_UP_HOURS ?? 6);

export function registerJob<P>(type: string, def: JobType<P>) { types.set(type, def); }

/** Delay before try n+1: 10 s, 40 s, 160 s... (base 10 s, ×4 each time, capped at 30 min). */
export const backoffSeconds = (attempt: number) => Math.min(1800, 10 * 4 ** Math.max(0, attempt - 1));
const BACKOFF_SCALE = Number(process.env.JOB_BACKOFF_SCALE ?? 1); // tests shorten the waits

/** Queues a job. With a dedupe key, an identical job that is still queued or running is reused. */
export function enqueueJob(type: string, payload: unknown, opts: { orgId?: string | null; dedupeKey?: string; maxAttempts?: number; delaySeconds?: number } = {}) {
  if (!types.has(type)) throw new Error(`Unknown job type ${type}`);
  if (opts.dedupeKey) {
    const existing = one<{ id: string }>("SELECT id FROM jobs WHERE dedupe_key = ? AND status IN ('queued','processing')", opts.dedupeKey);
    if (existing) return existing.id;
  }
  const id = uid("job");
  const runAt = new Date(Date.now() + (opts.delaySeconds ?? 0) * 1000).toISOString();
  run("INSERT INTO jobs (id, org_id, type, payload, dedupe_key, max_attempts, run_at) VALUES (?,?,?,?,?,?,?)",
    id, opts.orgId ?? null, type, JSON.stringify(payload ?? {}), opts.dedupeKey ?? null, opts.maxAttempts ?? 3, runAt);
  setImmediate(tick);
  return id;
}

export const jobStatus = (id: string) =>
  one<{ id: string; type: string; status: string; attempts: number; max_attempts: number; last_error: string | null; run_at: string }>(
    "SELECT id, type, status, attempts, max_attempts, last_error, run_at FROM jobs WHERE id = ?", id);

/** Latest job for a dedupe key (e.g. "mark:att_1"), to show its status in the UI. */
export const latestJob = (dedupeKey: string) =>
  one<{ id: string; status: string; attempts: number; max_attempts: number; last_error: string | null; run_at: string }>(
    "SELECT id, status, attempts, max_attempts, last_error, run_at FROM jobs WHERE dedupe_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", dedupeKey);

/** The next job of a type. Institutes take turns: the oldest ready job of the institute with the fewest jobs of
 *  this type running goes first, so one school's 500 sheets never hold up another school's 30. */
function claim(type: string): JobRow | null {
  const now = new Date().toISOString();
  const heads = all<JobRow & { r: number }>(`SELECT j.*, j.rowid AS r FROM jobs j
    JOIN (SELECT MIN(rowid) AS r FROM jobs WHERE type = ? AND status = 'queued' AND run_at <= ? GROUP BY org_id) h ON h.r = j.rowid`, type, now);
  if (!heads.length) return null;
  // One institute never takes every slot: a few are kept free so a school that starts marking later begins at once
  // (instead of waiting for a whole round of the first school's sheets, which can take a minute).
  const concurrency = types.get(type)?.concurrency ?? 1;
  const perOrgCap = concurrency >= 4 ? concurrency - Math.max(1, Math.round(concurrency * 0.125)) : concurrency;
  const open = heads.filter((h) => !h.org_id || (activeByOrg.get(orgKey(type, h.org_id)) ?? 0) < perOrgCap);
  if (!open.length) return null;
  open.sort((a, b) => (activeByOrg.get(orgKey(type, a.org_id)) ?? 0) - (activeByOrg.get(orgKey(type, b.org_id)) ?? 0) || a.r - b.r);
  const next = open[0];
  // Only one claimer wins (the status check makes the update atomic).
  const r = run("UPDATE jobs SET status = 'processing', attempts = attempts + 1, started_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'queued'", next.id);
  return r.changes ? { ...next, attempts: next.attempts + 1 } : null;
}

async function execute(def: JobType<any>, job: JobRow) {
  const payload = json<any>(job.payload, {});
  const started = Date.now();
  const controller = new AbortController();
  const limit = def.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctx: JobContext = { job, signal: controller.signal, stage: null };
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const took = limit >= 60_000 ? `${Math.round(limit / 60_000)} min` : limit >= 1000 ? `${Math.round(limit / 1000)} s` : `${limit} ms`;
      const err = new AppError("JOB_TIMEOUT", `Stopped after ${took}${ctx.stage ? ` while ${ctx.stage}` : ""}: it took too long`, { retryable: true });
      controller.abort(err); reject(err);
    }, limit);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([jobStore.run(ctx, () => def.run(payload, job)), timedOut]);
    run("UPDATE jobs SET status = 'completed', result = ?, last_error = NULL, finished_at = CURRENT_TIMESTAMP WHERE id = ?", JSON.stringify(result ?? null), job.id);
    afterJob?.();
    log.info("job.done", { job: job.id, type: job.type, org: job.org_id, try: job.attempts, ms: Date.now() - started });
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 2000);
    const code = codeOfError(e), busy = Boolean((e as { busy?: boolean })?.busy);
    const about = [def.describe?.(payload), ctx.stage ? `stage: ${ctx.stage}` : null].filter(Boolean).join(" · ");
    const info: FailureInfo = { code, stage: ctx.stage, errorId: null, busy, message };
    const age = job.created_at ? Date.now() - Date.parse(job.created_at.replace(" ", "T") + "Z") : 0;
    if (busy && age < BUSY_GIVE_UP_HOURS * 3600_000) {
      // Claude is busy, not broken: this try doesn't count.
      const wait = BUSY_RETRY_SECONDS * BACKOFF_SCALE * (0.75 + Math.random() * 0.5);
      run("UPDATE jobs SET status = 'queued', attempts = attempts - 1, last_error = ?, run_at = ? WHERE id = ?", message, new Date(Date.now() + wait * 1000).toISOString(), job.id);
      log.warn("job.busy", { job: job.id, type: job.type, org: job.org_id, code, stage: ctx.stage, about, wait_s: Math.round(wait) });
      try { def.onRetry?.(payload, message, job, wait, true, info); } catch (err) { recordError({ source: "job", code: "INTERNAL", message: `${job.type} onRetry failed`, error: err, jobId: job.id, orgId: job.org_id }); }
    } else if (isRetryable(e) && job.attempts < job.max_attempts) {
      const wait = backoffSeconds(job.attempts) * BACKOFF_SCALE;
      run("UPDATE jobs SET status = 'queued', last_error = ?, run_at = ? WHERE id = ?", `[${code}] ${message}`, new Date(Date.now() + wait * 1000).toISOString(), job.id);
      log.warn("job.retry", { job: job.id, type: job.type, org: job.org_id, try: job.attempts, of: job.max_attempts, code, stage: ctx.stage, about, message, wait_s: Math.round(wait) });
      try { def.onRetry?.(payload, message, job, wait, false, info); } catch (err) { recordError({ source: "job", code: "INTERNAL", message: `${job.type} onRetry failed`, error: err, jobId: job.id, orgId: job.org_id }); }
    } else {
      // Failed for good: keep the whole story (code, stage, stack) under an error ID shown to the teacher.
      info.errorId = recordError({ source: "job", code, message, error: e, jobId: job.id, orgId: job.org_id, route: job.type,
        ref: [about, `try ${job.attempts} of ${job.max_attempts}`].filter(Boolean).join(" · ") });
      run("UPDATE jobs SET status = 'failed', last_error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?", `[${code}] ${message} (ref ${info.errorId})`, job.id);
      // Handlers get the message with the error ID on the end, so every failure shown in the app can be looked up.
      try { def.onFail?.(payload, `${message} · ref ${info.errorId}`, job, info); } catch (err) { recordError({ source: "job", code: "INTERNAL", message: `${job.type} onFail failed`, error: err, jobId: job.id, orgId: job.org_id }); }
    }
  } finally { clearTimeout(timer); }
}

let ticking = false;
function tick() {
  if (ticking) return;
  ticking = true;
  try {
    for (const [type, def] of types) {
      while ((active.get(type) ?? 0) < def.concurrency) {
        const job = claim(type);
        if (!job) break;
        const ok = orgKey(type, job.org_id);
        active.set(type, (active.get(type) ?? 0) + 1);
        activeByOrg.set(ok, (activeByOrg.get(ok) ?? 0) + 1);
        execute(def, job).finally(() => {
          active.set(type, (active.get(type) ?? 1) - 1);
          const n = (activeByOrg.get(ok) ?? 1) - 1;
          if (n > 0) activeByOrg.set(ok, n); else activeByOrg.delete(ok);
          setImmediate(tick);
        });
      }
    }
  } finally { ticking = false; }
}

/** Called when a job has finished: its result may have been paid for, so it is saved to cloud storage at once. */
let afterJob: (() => void) | null = null;
export const onJobDone = (fn: () => void) => { afterJob = fn; };

let started = false;
/** Starts the worker loop. Jobs interrupted by a restart are queued again. */
export function startJobs() {
  if (started) return;
  started = true;
  // A job the server went down on, on its last try, isn't started again: if the job itself is what brings the server
  // down, that would repeat (and pay the AI) without end.
  for (const job of all<JobRow & { stage: string | null }>("SELECT * FROM jobs WHERE status = 'processing' AND attempts >= max_attempts")) {
    const def = types.get(job.type), payload = json<any>(job.payload, {});
    const message = `The server stopped ${job.attempts} times while working on this, so it wasn't tried again`;
    const info: FailureInfo = { code: "INTERRUPTED", stage: job.stage, errorId: null, busy: false, message };
    info.errorId = recordError({ source: "job", code: info.code, message, jobId: job.id, orgId: job.org_id, route: job.type, ref: [def?.describe?.(payload), job.stage && `stage: ${job.stage}`].filter(Boolean).join(" · ") });
    run("UPDATE jobs SET status = 'failed', last_error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?", `[${info.code}] ${message} (ref ${info.errorId})`, job.id);
    try { def?.onFail?.(payload, `${message} · ref ${info.errorId}`, job, info); } catch (err) { recordError({ source: "job", code: "INTERNAL", message: `${job.type} onFail failed`, error: err, jobId: job.id, orgId: job.org_id }); }
  }
  const r = run("UPDATE jobs SET status = 'queued', run_at = ? WHERE status = 'processing'", new Date().toISOString());
  if (r.changes) console.log(`Resuming ${r.changes} interrupted job(s)`);
  setInterval(tick, 500).unref();
  // Housekeeping: finished jobs are kept 30 days for troubleshooting.
  setInterval(() => run("DELETE FROM jobs WHERE status IN ('completed','failed') AND finished_at < datetime('now', '-30 days')"), 6 * 3600 * 1000).unref();
  tick();
}

/** Counts by status, for health checks and tests. */
export const jobCounts = () => all<{ type: string; status: string; n: number }>("SELECT type, status, count(*) n FROM jobs GROUP BY type, status");
