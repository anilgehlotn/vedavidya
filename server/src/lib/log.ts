// Logging and error records.
// - log.info / warn / error write one line per event: JSON in production (easy to search in Render's log viewer,
//   e.g. "E-7F3K2Q" or "job.failed"), readable text in development.
// - recordError() keeps an error in the error_log table (30 days) under a short error ID that users see on screen
//   ("ref E-7F3K2Q"), and logs it. The Platform page lists recent errors with their details.
import crypto from "node:crypto";
import { run } from "../db.js";

const PROD = process.env.NODE_ENV === "production";
const QUIET = process.env.LOG_QUIET === "1"; // tests: errors only
type Level = "info" | "warn" | "error";
type Fields = Record<string, unknown>;

function write(level: Level, event: string, fields: Fields = {}) {
  if (QUIET && level !== "error") return;
  const clean: Fields = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== "") clean[k] = v;
  const out = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  if (PROD) out(JSON.stringify({ t: new Date().toISOString(), level, event, ...clean }));
  else out(`[${level}] ${event}${Object.keys(clean).length ? " " + Object.entries(clean).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ") : ""}`);
}
export const log = {
  info: (event: string, f?: Fields) => write("info", event, f),
  warn: (event: string, f?: Fields) => write("warn", event, f),
  error: (event: string, f?: Fields) => write("error", event, f),
};

/** Short, readable, unique enough: "E-" + 8 characters without look-alikes (0/O, 1/I). */
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const newErrorId = () => "E-" + Array.from(crypto.randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join("");
export const newRequestId = () => crypto.randomBytes(8).toString("hex");

export interface ErrorRecord {
  source: "http" | "job" | "process" | "client";
  message: string;
  code?: string | null;
  error?: unknown; // its stack goes into `detail`
  detail?: string | null;
  orgId?: string | null; userId?: string | null; route?: string | null; requestId?: string | null; jobId?: string | null;
  /** What it was about, e.g. "attempt att_123 · stage reading pages". */
  ref?: string | null;
}

/** Saves an error and returns its error ID. Never throws (logging must not cause a second failure). */
export function recordError(r: ErrorRecord): string {
  const id = newErrorId();
  const stack = r.error instanceof Error ? r.error.stack ?? r.error.message : r.error != null ? String(r.error) : null;
  const detail = [r.detail, stack].filter(Boolean).join("\n").slice(0, 8000) || null;
  log.error(`${r.source}.error`, { error_id: id, code: r.code, message: r.message, org: r.orgId, user: r.userId, route: r.route, request_id: r.requestId, job: r.jobId, ref: r.ref, stack: PROD ? stack?.split("\n").slice(0, 6).join(" | ") : undefined });
  if (!PROD && stack) console.error(stack);
  try {
    run(`INSERT INTO error_log (id, source, code, message, detail, org_id, user_id, route, request_id, job_id, ref) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id, r.source, r.code ?? null, r.message.slice(0, 2000), detail, r.orgId ?? null, r.userId ?? null, r.route?.slice(0, 300) ?? null,
      r.requestId ?? null, r.jobId ?? null, r.ref?.slice(0, 500) ?? null);
  } catch (e) { console.error("error_log insert failed:", e); }
  return id;
}

// Old records go after 30 days, and the table never grows past 20,000 rows (an error storm can't fill the disk).
export function pruneErrors() {
  try {
    run("DELETE FROM error_log WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')");
    run("DELETE FROM error_log WHERE rowid NOT IN (SELECT rowid FROM error_log ORDER BY at DESC LIMIT 20000)");
  } catch (e) { console.error("error_log prune failed:", e); }
}
