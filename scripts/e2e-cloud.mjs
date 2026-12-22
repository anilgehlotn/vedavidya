// A server that loses all its files (Render's Free plan: sleep, restart, update) must come back with everything, using
// the cloud copy. Starts its own servers and a small stand-in for S3 storage; checks what happens when things go wrong.
// Usage: node scripts/e2e-cloud.mjs
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs"; import http from "node:http"; import os from "node:os"; import path from "node:path";
import { uploadAll, waitProcessed } from "./upload-helper.mjs";
const require = createRequire(new URL("../server/package.json", import.meta.url));
const sharp = require("sharp");
const SERVER = new URL("../server", import.meta.url).pathname, WORK = fs.mkdtempSync(path.join(os.tmpdir(), "vv-cloud-"));
const PORT = Number(process.env.CLOUD_PORT ?? 4380), S3 = PORT + 5;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const log = (m) => console.log(m), sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- stand-in for S3: path-style, refuses unsigned requests; can be told to fail
const objects = new Map(); let down = false, unsigned = 0;
http.createServer((q, r) => {
  const chunks = []; q.on("data", (c) => chunks.push(c)); q.on("end", () => {
    const k = decodeURIComponent(q.url.slice(1)).replace(/^school\//, "");
    if (!/^AWS4-HMAC-SHA256 Credential=key-id\/\d{8}\/us-test-1\/s3\/aws4_request/.test(q.headers.authorization ?? "")) { unsigned++; r.writeHead(403); return r.end("unsigned"); }
    if (down) { r.writeHead(503); return r.end("down"); }
    if (q.method === "PUT") { const b = Buffer.concat(chunks); if (Number(q.headers["content-length"]) !== b.length) { r.writeHead(411); return r.end(); } objects.set(k, b); r.writeHead(200); return r.end(); }
    if (q.method === "DELETE") { objects.delete(k); r.writeHead(204); return r.end(); }
    const b = objects.get(k); if (!b) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { "content-length": b.length }); r.end(q.method === "HEAD" ? undefined : b);
  });
}).listen(S3);

const envFor = (dir, port, extra = {}) => ({ ...process.env, NODE_ENV: "production", JWT_SECRET: "test-secret-0123456789abcdef0123456789abcdef", DATA_DIR: dir, PORT: String(port), ALLOW_SIGNUP: "true", CLOUD_SAVE_SECONDS: "1",
  CLOUD_ENDPOINT: `http://localhost:${S3}`, CLOUD_REGION: "us-test-1", CLOUD_BUCKET: "school", CLOUD_KEY_ID: "key-id", CLOUD_SECRET_KEY: "secret", ...extra });
const node = (file, env) => new Promise((res) => { // not spawnSync: the stand-in storage runs in this process
  const c = spawn("node", ["--no-warnings", "--import", "tsx", file], { cwd: SERVER, env }); let stdout = "", stderr = "";
  c.stdout.on("data", (d) => { stdout += d; }); c.stderr.on("data", (d) => { stderr += d; }); c.on("close", (status) => res({ status, stdout, stderr })); });
let n = 0;
/** What the Docker image does, on a machine with no files: restore, then start. */
async function boot(port = PORT, extra) {
  const dir = path.join(WORK, `m${++n}`); fs.mkdirSync(dir);
  const env = envFor(dir, port, extra), r = await node("src/restore.ts", env);
  if (r.status !== 0) return { dir, failed: r.stderr };
  const p = spawn("node", ["--no-warnings", "--import", "tsx", "src/index.ts"], { cwd: SERVER, env, stdio: ["ignore", fs.openSync(`${dir}.log`, "w"), fs.openSync(`${dir}.log`, "a")] });
  for (let i = 0; i < 80; i++) { if (await fetch(`http://localhost:${port}/api/health`).then((x) => x.ok, () => false)) break; await sleep(250); }
  return { dir, p, out: r.stdout };
}
const gone = (m, sig) => new Promise((res) => { m.p.once("exit", () => { fs.rmSync(m.dir, { recursive: true, force: true }); res(); }); m.p.kill(sig); });
const call = async (method, p, { token, body, port = PORT } = {}) => { const r = await fetch(`http://localhost:${port}/api${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  const b = Buffer.from(await r.arrayBuffer()); let d; try { d = JSON.parse(b); } catch { d = b; } return { status: r.status, data: d }; };
const login = (port) => call("POST", "/auth/login", { port, body: { identifier: "head@school.test", password: "Head#2026!x" } });
const headAt = () => JSON.parse(objects.get("db/head.json") ?? "{}").at;
const savedAfter = async (since) => { for (let i = 0; i < 60; i++) { if (headAt() && headAt() > since) return true; await sleep(250); } return false; };

log("▸ First start: nothing saved yet");
let m = await boot();
ok(/Starting fresh/.test(m.out ?? ""), "starts fresh and says data will be kept");
ok((await (await fetch(`http://localhost:${PORT}/api/health`)).json()).storage === "cloud", "health says the data is kept in the cloud");
await sleep(2500);
ok(!objects.has("db/head.json"), "health checks alone don't make it the saving server");
const reg = await call("POST", "/auth/register", { body: { institute: "Free School", name: "Head", email: "head@school.test", password: "Head#2026!x" } });
const tok = reg.data.token;
const batch = (await call("POST", "/batches", { token: tok, body: { name: "9th", course: "CBSE" } })).data.id;
await call("POST", "/students/bulk", { token: tok, body: { batch_id: batch, csv: "Asha,1\nBilal,2" } });
const test = (await call("POST", "/tests", { token: tok, body: { title: "Sound", subject: "Physics", mode: "offline", batch_ids: [batch] } })).data.id;
const photo = await sharp({ create: { width: 900, height: 1270, channels: 3, background: "#eee" } }).jpeg().toBuffer();
const att = (await call("GET", `/tests/${test}`, { token: tok })).data.attempts[0].id;
await call("POST", `/attempts/${att}/files`, { token: tok, body: { upload_ids: await uploadAll(`http://localhost:${PORT}/api`, tok, [["p1.jpg", photo]], "student_sheet") } });
await waitProcessed(`http://localhost:${PORT}/api`, tok, test);
const original = (await call("GET", `/attempts/${att}/files/0`, { token: tok })).data;
ok(await savedAfter(new Date(Date.now() - 500).toISOString()), "changes are saved within seconds");
await sleep(1500);

log("▸ The server dies without warning and loses every file");
await gone(m, "SIGKILL"); m = await boot();
ok(/brought back/.test(m.out ?? ""), "the database is brought back on the next start");
const t2 = (await login()).data.token;
ok(Boolean(t2), "the same login works");
const d = (await call("GET", `/tests/${test}`, { token: t2 })).data;
ok(d.attempts?.length === 2 && d.attempts.find((a) => a.id === att).files === 1, "test, students and the uploaded sheet are there");
const back = (await call("GET", `/attempts/${att}/files/0`, { token: t2 })).data;
ok(Buffer.isBuffer(back) && back.equals(original), "the sheet's photo is identical");

log("▸ Normal stop: the last change, made a moment before, is kept");
await savedAfter(headAt()); await call("POST", "/batches", { token: t2, body: { name: "Last second", course: "CBSE" } });
await gone(m, "SIGTERM"); m = await boot();
let t3 = (await login()).data.token;
ok((await call("GET", "/batches", { token: t3 })).data.some((b) => b.name === "Last second"), "saved while stopping");

log("▸ An update: old and new server run side by side");
const m2 = await boot(PORT + 1);
let before = headAt(); await call("POST", "/batches", { token: t3, body: { name: "Before switch", course: "CBSE" } });
ok(await savedAfter(before), "the old server keeps saving until visitors reach the new one");
const t4 = (await login(PORT + 1)).data.token; before = headAt(); // first visitor on the new server
await call("POST", "/batches", { token: t4, port: PORT + 1, body: { name: "On the new server", course: "CBSE" } });
ok(await savedAfter(before), "then the new one saves");
await sleep(1500); await call("POST", "/batches", { token: t3, body: { name: "Too late", course: "CBSE" } }); await sleep(2500);
await gone(m, "SIGTERM"); await gone(m2, "SIGTERM"); m = await boot(); t3 = (await login()).data.token;
const names = (await call("GET", "/batches", { token: t3 })).data.map((b) => b.name);
ok(names.includes("On the new server") && !names.includes("Too late"), `the old server can't save over the new one (${names.join(", ")})`);

log("▸ Things go wrong");
down = true;
const bad = await call("POST", `/attempts/${att}/files`, { token: t3, body: { upload_ids: [] } }); ok(bad.status === 400, "bad requests are still refused normally");
const att2 = (await call("GET", `/tests/${test}`, { token: t3 })).data.attempts.find((a) => a.id !== att).id;
const put = await call("POST", `/attempts/${att2}/files`, { token: t3, body: { upload_ids: await uploadAll(`http://localhost:${PORT}/api`, t3, [["p2.jpg", photo]], "student_sheet") } });
const after = (await call("GET", `/tests/${test}`, { token: t3 })).data.attempts.find((a) => a.id === att2);
ok(put.status >= 500 && /ref E-/.test(put.data.error) && after.files === 0, `a sheet the cloud didn't take is reported, not shown as uploaded (${put.status} ${put.data?.error})`);
const x = await boot(PORT + 2);
ok(x.failed && /will not start/.test(x.failed), "cloud unreachable: refuses to start instead of starting empty");
down = false;
await gone(m, "SIGTERM");
const head = JSON.parse(objects.get("db/head.json")); const good = objects.get(`db/${head.slot}.db.gz`);
objects.set(`db/${head.slot}.db.gz`, good.subarray(0, 100)); m = await boot();
ok(/brought back/.test(m.out ?? "") && (await login()).status === 200, "a damaged copy: the one before it is used");
await gone(m, "SIGKILL");
for (const s of ["a", "b"]) objects.set(`db/${s}.db.gz`, Buffer.from("junk"));
JSON.parse(objects.get("db/head.json")); const y = await boot(PORT + 2);
ok(Boolean(y.failed) && objects.has("db/head.json"), "no good copy at all: refuses to start, nothing overwritten");
const half = await node("src/restore.ts", envFor(path.join(WORK, "half"), PORT, { CLOUD_SECRET_KEY: "" }));
ok(half.status === 1 && /Missing: CLOUD_SECRET_KEY/.test(half.stderr), "half-filled settings are named and stop the start");
ok(unsigned === 0, "every request was signed");
console.log(fail ? `✗ ${fail} failed, ${pass} passed` : `✓ ${pass} cloud-copy checks passed, 0 failed`);
fs.rmSync(WORK, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
