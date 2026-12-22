// Runs before the server: brings back the last saved database from cloud storage when this server has none (a free
// server that slept, restarted or was updated). If the copy can't be read, this fails and the server does NOT start:
// starting empty would look like lost data, and the empty database could then be saved over the good copy.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import "./env.js";
import { CLOUD, CLOUD_PROBLEM, cloudGet, cloudPut, HEAD_KEY, slotKey, type Head } from "./lib/cloud.js";

const DATA_DIR = process.env.DATA_DIR ?? path.resolve("data");
const file = path.join(DATA_DIR, "vedavidya.db");
/** Tells the server this database came from (or was checked against) the cloud copy, so it may save over it. */
const marker = path.join(DATA_DIR, ".cloud-ready");

async function main() {
  if (CLOUD_PROBLEM) throw new Error(CLOUD_PROBLEM);
  if (!CLOUD) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(file) && fs.existsSync(marker)) return console.log("Restore: this server already has its database.");
  await cloudPut("db/check.txt", new Date().toISOString()); // wrong settings show up now, not when the first save fails
  const raw = await cloudGet(HEAD_KEY);
  if (!raw) { fs.writeFileSync(marker, "new"); return console.log("Restore: nothing saved in cloud storage yet. Starting fresh; data will be kept from now on."); }
  const head = JSON.parse(raw.toString()) as Head;
  for (const c of [head, head.prev]) {
    if (!c) continue;
    const gz = await cloudGet(slotKey(c.slot));
    if (!gz || crypto.createHash("sha256").update(gz).digest("hex") !== c.sha256) { console.error(`Restore: the copy from ${c.at} is damaged or missing.`); continue; }
    const tmp = `${file}.restoring`;
    fs.writeFileSync(tmp, gunzipSync(gz));
    const d = new DatabaseSync(tmp);
    const ok = (d.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check === "ok";
    d.close();
    if (!ok) { console.error(`Restore: the copy from ${c.at} failed its check.`); continue; }
    for (const ext of ["", "-wal", "-shm"]) fs.rmSync(file + ext, { force: true });
    for (const ext of ["-wal", "-shm"]) fs.rmSync(tmp + ext, { force: true });
    fs.renameSync(tmp, file);
    fs.writeFileSync(marker, c.at);
    return console.log(`Restore: database brought back from cloud storage (saved ${c.at}).`);
  }
  throw new Error("No usable database copy in cloud storage.");
}
main().catch((e) => { console.error(`Restore FAILED, the server will not start: ${(e as Error).message}`); process.exit(1); });
