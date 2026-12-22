// Keeps the cloud copy of the database up to date: a few seconds after any change, and once more when the server stops.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { backup } from "node:sqlite";
import { DATA_DIR, db, one } from "../db.js";
import { CLOUD, cloudGet, cloudPut, HEAD_KEY, OWNER_KEY, slotKey, type Head } from "./cloud.js";
import { log, recordError } from "./log.js";

const GAP = Number(process.env.CLOUD_SAVE_SECONDS ?? 10) * 1000;
const me = crypto.randomBytes(8).toString("hex");
const changes = () => one<{ n: number }>("SELECT total_changes() n")!.n;
let saved = -1, owner = false, replaced = false, busy: Promise<void> | null = null, nextAt = 0, again = false, day = "", lastRecorded = 0;
export const cloudStatus = { last_saved: null as string | null, error: null as string | null };

async function save() {
  // During an update two servers run for a moment. Only the newest one serving visitors may save.
  const o = await cloudGet(OWNER_KEY);
  if (o && (JSON.parse(o.toString()) as { id: string }).id !== me) { replaced = true; log.info("cloud.replaced", { message: "A newer server took over; this one no longer saves." }); return; }
  const at = changes(), tmp = path.join(DATA_DIR, ".cloud-copy.db");
  await backup(db, tmp);
  const gz = await promisify(gzip)(await fs.promises.readFile(tmp));
  await fs.promises.rm(tmp, { force: true });
  const old = await cloudGet(HEAD_KEY).then((b) => (b ? (JSON.parse(b.toString()) as Head) : null));
  const head: Head = { slot: old?.slot === "a" ? "b" : "a", sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length, at: new Date().toISOString(),
    ...(old ? { prev: { slot: old.slot, sha256: old.sha256, at: old.at } } : {}) };
  await cloudPut(slotKey(head.slot), gz);
  await cloudPut(HEAD_KEY, JSON.stringify(head));
  if (head.at.slice(0, 10) !== day) { day = head.at.slice(0, 10); await cloudPut(`db/daily/${day.slice(8)}.db.gz`, gz); } // one copy per day of the month
  saved = at; cloudStatus.last_saved = head.at; cloudStatus.error = null;
}
/** Saves now if anything changed since the last save (one save at a time). */
export function saveToCloud(): Promise<void> {
  if (!CLOUD || !owner || replaced) return Promise.resolve();
  if (busy) { again = true; return busy; }
  if (changes() === saved) return Promise.resolve();
  const start = Date.now();
  busy = save().catch((e) => {
    cloudStatus.error = (e as Error).message;
    log.error("cloud.save_failed", { message: cloudStatus.error });
    if (Date.now() - lastRecorded > 3600_000) { lastRecorded = Date.now(); recordError({ source: "process", code: "CLOUD_SAVE_FAILED", message: cloudStatus.error, error: e }); }
  }).finally(() => { busy = null; if (again) { again = false; nextAt = 0; return; } nextAt = Date.now() + Math.max(GAP, (Date.now() - start) * 10); }); // big databases are saved less often
  return busy;
}

/** Becomes the server that saves (called with the first visitor, i.e. once Render sends traffic here). */
export async function takeOver() {
  if (owner) return;
  owner = true;
  try { await cloudPut(OWNER_KEY, JSON.stringify({ id: me, at: new Date().toISOString() })); } catch (e) { owner = false; throw e; }
  setInterval(() => { if (Date.now() >= nextAt) void saveToCloud(); }, 1000).unref();
}
/** The last save, when the server is stopping. */
export async function finalSave() { if (busy) await busy; await saveToCloud(); }
/** False when cloud storage is on but this database wasn't checked against the saved copy (see restore.ts). */
export const cloudReady = () => !CLOUD || fs.existsSync(path.join(DATA_DIR, ".cloud-ready"));
