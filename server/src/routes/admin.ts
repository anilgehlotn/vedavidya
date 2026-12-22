// Platform owner (super-admin) tools. Super-admins are listed in SUPER_ADMIN_EMAILS (comma-separated).
import { Router, type NextFunction, type Request, type Response } from "express";
import { all, one, run } from "../db.js";
import { z } from "zod";
import { balance, grant, platformMonthlyFree, prices, setPlatformSettings, DEFAULT_PRICES, DEFAULT_MODE_MULTIPLIERS, modeMultipliers, type CreditAction } from "../lib/credits.js";
import { PLATFORM_KEY, aiGateStats } from "../ai/claude.js";
import fs from "node:fs";
import { DATA_DIR, STORAGE_PERSISTENT } from "../db.js";
import { CLOUD } from "../lib/cloud.js";
import { cloudStatus } from "../lib/cloudsync.js";
import { listBackups, runBackup } from "../lib/backup.js";
import { jobCounts } from "../lib/jobs.js";
import { ERROR_CODES } from "../lib/errors.js";

export const adminRoutes = Router();
const SUPER = new Set((process.env.SUPER_ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));

export const isSuperAdmin = (userId: string) => {
  const email = one<{ email: string | null }>("SELECT email FROM users WHERE id = ?", userId)?.email;
  return Boolean(email && SUPER.has(email.toLowerCase()));
};
export function superAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user || !isSuperAdmin(req.user.id)) return res.status(403).json({ error: "Only the platform owner can do this" });
  next();
}

adminRoutes.get("/admin/backups", superAdmin, (_req, res) => res.json({ backups: listBackups() }));
adminRoutes.post("/admin/backup", superAdmin, async (_req, res, next) => {
  try { res.json(await runBackup("manual")); } catch (e) { next(e); }
});
adminRoutes.get("/admin/jobs", superAdmin, (_req, res) => res.json({ jobs: jobCounts() }));

// Startup warning: a listed owner email with no account could be claimed by whoever signs up with it first.
for (const e of SUPER) if (!one("SELECT 1 FROM users WHERE lower(email) = ?", e))
  console.warn(`SECURITY: SUPER_ADMIN_EMAILS lists ${e}, but no account uses it yet. Sign up with it now (or remove it), so nobody else can.`);

/** Live system status for launch day: queue, AI usage, memory, disk. */
adminRoutes.get("/admin/status", superAdmin, (_req, res) => {
  const q = all<{ type: string; status: string; n: number }>(
    "SELECT type, status, count(*) n FROM jobs WHERE status IN ('queued','processing') OR finished_at >= datetime('now', '-1 day') GROUP BY type, status");
  const oldest = one<{ created_at: string | null }>("SELECT min(created_at) created_at FROM jobs WHERE status = 'queued'")?.created_at ?? null;
  const failed = all<{ type: string; last_error: string | null; n: number }>(
    "SELECT type, last_error, count(*) n FROM jobs WHERE status = 'failed' AND finished_at >= datetime('now', '-1 day') GROUP BY type, last_error ORDER BY n DESC LIMIT 5");
  const sheets = one<{ waiting: number; marked_today: number; failed_today: number }>(`SELECT
      (SELECT count(*) FROM attempts WHERE status = 'evaluating') waiting,
      (SELECT count(*) FROM attempts WHERE evaluated_at >= datetime('now', '-1 day')) marked_today,
      (SELECT count(*) FROM jobs WHERE type = 'mark_attempt' AND status = 'failed' AND finished_at >= datetime('now', '-1 day')) failed_today`)!;
  let disk: { free_gb: number; total_gb: number } | null = null;
  try { const st = fs.statfsSync(DATA_DIR); disk = { free_gb: Math.round((st.bavail * st.bsize) / 1e8) / 10, total_gb: Math.round((st.blocks * st.bsize) / 1e8) / 10 }; } catch { /* not available */ }
  const m = process.memoryUsage();
  // What each running job is doing right now (stage), longest-running first.
  const running = all<{ id: string; type: string; org: string | null; stage: string | null; started_at: string; attempts: number }>(
    `SELECT j.id, j.type, o.name AS org, j.stage, j.started_at, j.attempts FROM jobs j LEFT JOIN orgs o ON o.id = j.org_id
     WHERE j.status = 'processing' ORDER BY j.started_at LIMIT 30`);
  const errors_24h = one<{ n: number }>("SELECT count(*) n FROM error_log WHERE at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')")!.n;
  res.json({ uptime_min: Math.round(process.uptime() / 60), memory_mb: Math.round(m.rss / 1048576), disk, sheets, oldest_queued: oldest,
    queue: q, failed, running, errors_24h, ai: aiGateStats(), platform_key: Boolean(PLATFORM_KEY), storage_persistent: STORAGE_PERSISTENT || CLOUD, cloud: CLOUD ? cloudStatus : null });
});

// ---- Error log: every server error and failed job, by error ID ("ref E-7F3K2Q" on screen) ----
adminRoutes.get("/admin/errors", superAdmin, (req, res) => {
  const q = z.object({ source: z.enum(["http", "job", "process", "client"]).optional(), code: z.string().max(60).optional(),
    q: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
  const where: string[] = [], args: unknown[] = [];
  if (q.source) { where.push("e.source = ?"); args.push(q.source); }
  if (q.code) { where.push("e.code = ?"); args.push(q.code); }
  if (q.q) { where.push("(e.id = ? OR e.message LIKE ? OR e.ref LIKE ? OR e.request_id = ?)"); args.push(q.q.trim().toUpperCase(), `%${q.q}%`, `%${q.q}%`, q.q.trim()); }
  const rows = all(`SELECT e.id, e.at, e.source, e.code, e.message, e.route, e.ref, e.request_id, e.job_id, o.name AS org, u.email AS user
    FROM error_log e LEFT JOIN orgs o ON o.id = e.org_id LEFT JOIN users u ON u.id = e.user_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY e.at DESC LIMIT ?`, ...args, q.limit);
  const by_code = all("SELECT code, count(*) n FROM error_log WHERE at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day') GROUP BY code ORDER BY n DESC");
  res.json({ errors: rows, by_code, codes: ERROR_CODES });
});
adminRoutes.get("/admin/errors/:id", superAdmin, (req, res) => {
  const e = one(`SELECT e.*, o.name AS org, u.email AS user FROM error_log e LEFT JOIN orgs o ON o.id = e.org_id LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?`,
    req.params.id.trim().toUpperCase());
  if (!e) return res.status(404).json({ error: "No error with that ID (errors are kept 30 days)" });
  const code = (e as { code?: string }).code;
  res.json({ ...e, explanation: code ? ERROR_CODES[code] ?? null : null });
});

// ---- Credits across institutes ----
adminRoutes.get("/admin/orgs", superAdmin, (_req, res) => {
  const month = new Date().toISOString().slice(0, 7);
  res.json(all<any>(`SELECT o.id, o.name, o.city, o.created_at, o.is_demo, o.monthly_free_credits, (o.claude_key_enc IS NOT NULL) AS own_key,
      (SELECT count(*) FROM users u WHERE u.org_id = o.id AND u.role = 'student') AS students,
      (SELECT -coalesce(sum(amount), 0) FROM credit_ledger l WHERE l.org_id = o.id AND l.kind IN ('charge','refund') AND substr(l.created_at, 1, 7) = ?) AS used_this_month
    FROM orgs o ORDER BY o.created_at DESC`, month).map((o) => ({ ...o, own_key: Boolean(o.own_key), balance: o.is_demo ? null : balance(o.id) })));
});
adminRoutes.put("/admin/orgs/:id/quota", superAdmin, (req, res) => {
  const { monthly_free_credits } = z.object({ monthly_free_credits: z.number().min(0).max(1_000_000).nullable() }).parse(req.body);
  const r = run("UPDATE orgs SET monthly_free_credits = ? WHERE id = ?", monthly_free_credits, req.params.id);
  if (!r.changes) return res.status(404).json({ error: "Institute not found" });
  res.json({ ok: true, note: "Applies from next month's free credits." });
});
adminRoutes.post("/admin/orgs/:id/credits", superAdmin, (req, res) => {
  const b = z.object({ amount: z.number().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, "Amount can't be 0"), note: z.string().trim().min(1).max(200) }).parse(req.body);
  if (!one("SELECT 1 FROM orgs WHERE id = ?", req.params.id)) return res.status(404).json({ error: "Institute not found" });
  grant(req.params.id, b.amount, b.note, req.user!.id);
  res.json(balance(req.params.id));
});
adminRoutes.get("/admin/settings", superAdmin, (_req, res) => res.json({ prices: prices(), default_prices: DEFAULT_PRICES, mode_multipliers: modeMultipliers(), default_mode_multipliers: DEFAULT_MODE_MULTIPLIERS, monthly_free: platformMonthlyFree(), platform_key: Boolean(PLATFORM_KEY) }));
adminRoutes.put("/admin/settings", superAdmin, (req, res) => {
  const price = z.number().min(0).max(1000);
  const b = z.object({
    prices: z.object(Object.fromEntries(Object.keys(DEFAULT_PRICES).map((k) => [k, price.optional()])) as Record<CreditAction, z.ZodOptional<typeof price>>).optional(),
    monthly_free: z.number().min(0).max(1_000_000).optional(),
    mode_multipliers: z.object({ mixed: z.number().min(0).max(100).optional(), budget: z.number().min(0).max(100).optional(), sonnet: z.number().min(0).max(100).optional(), opus: z.number().min(0).max(100).optional() }).optional(),
  }).parse(req.body);
  setPlatformSettings(b as never);
  res.json({ prices: prices(), mode_multipliers: modeMultipliers(), monthly_free: platformMonthlyFree() });
});
/** Teacher corrections of AI marks (for improving the marking). Newest first. */
adminRoutes.get("/admin/corrections", superAdmin, (req, res) => {
  const limit = Math.min(1000, Number(req.query.limit) || 200);
  res.json(all("SELECT * FROM grade_corrections ORDER BY id DESC LIMIT ?", limit));
});
