// Load test: one institute, 500 students (10 classes of 50), the way launch day looks.
//   1. A teacher uploads 500 two-page answer sheets and has them marked (mock Claude answers in LATENCY ms,
//      and says "busy" above MAX_IN_FLIGHT requests at once, like a real rate limit).
//   2. While marking runs, all 500 students sign in and open their dashboards at the same moment.
//   3. Results are published; all 500 open their report, a sheet page, and 1 in 5 downloads the PDF.
//   4. All 500 take an online test at once: start, two autosaves, submit.
// Prints timings (median / 95th percentile / slowest), errors, and the server's memory.
// Usage (API on :4300 with the mock on :4999): LATENCY=20000 node scripts/load-test.mjs
import { createRequire } from "node:module";
import { uploadAll, waitProcessed } from "./upload-helper.mjs";
const require = createRequire(new URL("../server/package.json", import.meta.url));
const sharp = require("sharp");
const API = process.env.API ?? "http://localhost:4300/api";
const MOCK = process.env.MOCK ?? "http://localhost:4999";
const CLASSES = Number(process.env.CLASSES ?? 10), SIZE = Number(process.env.SIZE ?? 50);
const LATENCY = Number(process.env.LATENCY ?? 20000), MAX_IN_FLIGHT = Number(process.env.MAX_IN_FLIGHT ?? 40);
const SERVER_PID = process.env.SERVER_PID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(m);
const stats = new Map(); // name -> [ms]
const errors = new Map();
async function call(method, p, { token, body, name } = {}) {
  const h = {}; if (token) h.Authorization = `Bearer ${token}`; if (body !== undefined) h["Content-Type"] = "application/json";
  const t = performance.now();
  let status = 0, data = null;
  try {
    const r = await fetch(API + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    status = r.status;
    const buf = Buffer.from(await r.arrayBuffer());
    try { data = JSON.parse(buf.toString()); } catch { data = buf; }
  } catch (e) { data = { error: String(e) }; }
  if (name) {
    (stats.get(name) ?? stats.set(name, []).get(name)).push(performance.now() - t);
    if (status < 200 || status >= 300) { const k = `${name} → ${status} ${data?.error ?? ""}`.slice(0, 160); errors.set(k, (errors.get(k) ?? 0) + 1); }
  }
  return { status, data };
}
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0; };
function report(title) {
  log(`\n  ${title}`);
  for (const [k, xs] of stats) log(`    ${k.padEnd(28)} n=${String(xs.length).padEnd(5)} median ${pct(xs, 50).toFixed(0).padStart(5)} ms   p95 ${pct(xs, 95).toFixed(0).padStart(6)} ms   max ${Math.max(...xs).toFixed(0).padStart(6)} ms`);
  for (const [k, n] of errors) log(`    ✗ ${n} × ${k}`);
  stats.clear(); errors.clear();
}
let peakRss = 0;
const rss = () => { try { const m = require("node:fs").readFileSync(`/proc/${SERVER_PID}/status`, "utf8").match(/VmRSS:\s+(\d+)/); return m ? Number(m[1]) / 1024 : 0; } catch { return 0; } };
if (SERVER_PID) setInterval(() => { peakRss = Math.max(peakRss, rss()); }, 250).unref();
/** Runs fn for every item with at most `n` running at once. */
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } })); }

const s = Date.now().toString(36);
const page = await sharp({ create: { width: 1240, height: 1754, channels: 3, noise: { type: "gaussian", mean: 225, sigma: 20 } } }).jpeg({ quality: 70 }).toBuffer();
log(`Load test: ${CLASSES} classes × ${SIZE} students, Claude answers in ~${LATENCY / 1000}s, busy above ${MAX_IN_FLIGHT} at once. Page photo ${Math.round(page.length / 1024)} KB.`);

// ---- set-up
const reg = await call("POST", "/auth/register", { body: { institute: "Load Test School", city: "Jaipur", name: "Principal", email: `load-${s}@vedavidya.test`, password: "Principal#2026" } });
if (reg.status !== 200) throw new Error(`register: ${reg.status} ${JSON.stringify(reg.data)}`);
const admin = reg.data.token;
// PLATFORM=1: use the shared platform key and credits (needs SUPER_ADMIN_EMAILS=load-super@vedavidya.test on the
// server); otherwise the institute's own key.
if (process.env.PLATFORM === "1") {
  const sup = await call("POST", "/auth/register", { body: { institute: "Veda Vidya HQ", name: "Owner", email: "load-super@vedavidya.test", password: "Owner#2026!" } });
  const supTok = sup.data.token ?? (await call("POST", "/auth/login", { body: { identifier: "load-super@vedavidya.test", password: "Owner#2026!" } })).data.token;
  const me = (await call("GET", "/me", { token: admin })).data;
  const g = await call("POST", `/admin/orgs/${me.org.id}/credits`, { token: supTok, body: { amount: 5000, note: "Load test" } });
  if (g.status !== 200) throw new Error(`grant credits: ${g.status} ${JSON.stringify(g.data)}`);
  log("  using the platform key with 5,000 credits");
} else await call("PUT", "/settings/ai", { token: admin, body: { key: "sk-ant-test-valid-institute-key-9999" } });
const classes = [];
for (let c = 0; c < CLASSES; c++) {
  const b = await call("POST", "/batches", { token: admin, body: { name: `Class ${c + 1}`, course: "CBSE" } });
  const csv = Array.from({ length: SIZE }, (_, i) => `Student ${c + 1}-${i + 1},${i + 1},,,`).join("\n");
  await call("POST", "/students/bulk", { token: admin, body: { batch_id: b.data.id, csv } });
  const logins = (await call("POST", "/students/reset-logins", { token: admin, body: { batch_id: b.data.id } })).data.created;
  classes.push({ id: b.data.id, logins });
}
const students = classes.flatMap((c) => c.logins);
log(`  ${students.length} students created`);

const paperIds = await uploadAll(API, admin, [["paper-1.jpg", page], ["paper-2.jpg", page]], "paper");
const imp = await call("POST", "/papers/import", { token: admin, body: { paper_uploads: paperIds, key_mode: "auto", subject: "Physics", class_level: "10", duration_min: 60 } });
let paper; for (let i = 0; i < 200; i++) { paper = (await call("GET", `/papers/${imp.data.id}`, { token: admin })).data; if (paper.status !== "generating") break; await sleep(500); }
if (paper.status !== "draft") throw new Error(`paper import: ${paper.status} ${paper.error}`);
const test = (await call("POST", "/tests", { token: admin, body: { title: "Launch-day Physics Test", paper_id: paper.id, mode: "offline", batch_ids: classes.map((c) => c.id) } })).data.id;

let t = Date.now();
await pool(classes, 3, async (c) => {
  const files = []; for (let r = 1; r <= SIZE; r++) files.push([`${r}-1.jpg`, page], [`${r}-2.jpg`, page]);
  const ids = []; await pool(files, 6, async (f, k) => { ids[k] = (await uploadAll(API, admin, [f], "student_sheet"))[0]; });
  for (let i = 0; i < ids.length; i += 400) await call("POST", `/tests/${test}/bulk-files`, { token: admin, body: { upload_ids: ids.slice(i, i + 400), batch_id: c.id }, name: "attach sheets" });
});
await waitProcessed(API, admin, test, 30 * 60 * 1000);
log(`  ${students.length * 2} page photos uploaded and processed in ${((Date.now() - t) / 1000).toFixed(0)} s`);
report("Uploads");

// ---- 1 + 2. marking, with every student signing in meanwhile
await fetch(`${MOCK}/__mode`, { method: "POST", body: JSON.stringify({ latency: LATENCY, maxInFlight: MAX_IN_FLIGHT }) });
t = Date.now();
const ev = await call("POST", `/tests/${test}/evaluate`, { token: admin, body: {}, name: "start marking" });
log(`\n▸ Marking ${ev.data.queued} sheets…`);
const tokens = new Array(students.length);
await sleep(3000);
await Promise.all(students.map(async (st, i) => {
  const r = await call("POST", "/auth/login", { body: { identifier: st.username, password: st.password }, name: "login (during marking)" });
  tokens[i] = r.data?.token;
  await call("GET", "/me", { token: tokens[i], name: "/me" });
  await call("GET", "/my/tests", { token: tokens[i], name: "/my/tests" });
  await call("GET", "/my/practice", { token: tokens[i], name: "/my/practice" });
}));
report("500 students sign in while marking runs");
let d, last = "";
for (;;) {
  d = (await call("GET", `/tests/${test}`, { token: admin, name: "teacher test page" })).data;
  const done = d.attempts.filter((a) => a.status === "evaluated").length, failed = d.attempts.filter((a) => a.status === "failed").length;
  const line = `    ${((Date.now() - t) / 1000).toFixed(0)} s: ${done} marked, ${failed} failed`;
  if (line.split(":")[1] !== last) { log(line); last = line.split(":")[1]; }
  if (!d.attempts.some((a) => a.status === "evaluating")) break;
  await sleep(5000);
}
const markSecs = (Date.now() - t) / 1000;
const mock = await (await fetch(`${MOCK}/__stats`)).json();
const marked = d.attempts.filter((a) => a.status === "evaluated").length;
log(`  ${marked}/${d.attempts.length} sheets marked in ${(markSecs / 60).toFixed(1)} min (${(marked / (markSecs / 60)).toFixed(0)} sheets/min). ` +
  `Claude calls at once: up to ${mock.maxInFlight}; "busy" answers: ${mock.throttled ?? 0}.`);
const fails = d.attempts.filter((a) => a.status === "failed");
if (fails.length) log(`  ✗ ${fails.length} failed, e.g. ${fails[0].error}`);
report("Teacher polling during marking");
await fetch(`${MOCK}/__mode`, { method: "POST", body: JSON.stringify({ latency: 0, maxInFlight: 0 }) });

// ---- 3. results out: everyone opens their report at once
await call("POST", `/tests/${test}/publish`, { token: admin, body: { publish: true, practice: false } });
t = Date.now();
await Promise.all(tokens.map(async (tok, i) => {
  const my = (await call("GET", "/my/tests", { token: tok, name: "/my/tests" })).data;
  const att = Array.isArray(my) ? my.find((x) => x.id === test)?.attempt_id ?? my[0]?.attempt_id : null;
  if (!att) { errors.set("no attempt in /my/tests", (errors.get("no attempt in /my/tests") ?? 0) + 1); return; }
  await call("GET", `/attempts/${att}`, { token: tok, name: "report card" });
  await call("GET", `/attempts/${att}/files/0`, { token: tok, name: "sheet page image" });
  if (i % 5 === 0) await call("GET", `/attempts/${att}/report.pdf`, { token: tok, name: "report PDF (1 in 5)" });
}));
log(`\n▸ Results published: all students opened their reports in ${((Date.now() - t) / 1000).toFixed(1)} s`);
report("500 students open results at once");

// ---- 4. an online test for everyone at the same moment
const q = (id, i) => ({ id, type: "mcq", text: `Q${i}`, options: ["a", "b", "c", "d"], correct_option: 2, numeric_answer: null, marks: 4, negative_marks: 1, difficulty: "easy", topic: "Kinematics", solution: "c", rubric: [{ step: "answer", marks: 4 }] });
const mcq = await call("POST", "/papers", { token: admin, body: { title: "MCQ quiz", duration_min: 30, sections: [{ name: "A", instructions: "", questions: Array.from({ length: 30 }, (_, i) => q(`q${i + 1}`, i + 1)) }] } });
const cbt = (await call("POST", "/tests", { token: admin, body: { title: "Online quiz", paper_id: mcq.data.id, mode: "cbt", batch_ids: classes.map((c) => c.id) } })).data.id;
t = Date.now();
await Promise.all(tokens.map(async (tok, i) => {
  await call("POST", `/cbt/${cbt}/start`, { token: tok, body: {}, name: "online test: start" });
  const resp = {};
  for (let round = 0; round < 2; round++) {
    for (let k = 1 + round * 15; k <= 15 + round * 15; k++) resp[`q${k}`] = { answer: (i + k) % 4 };
    await sleep(Math.random() * 2000);
    await call("PUT", `/cbt/${cbt}/responses`, { token: tok, body: { responses: resp }, name: "online test: autosave" });
  }
  await call("POST", `/cbt/${cbt}/submit`, { token: tok, body: { responses: resp }, name: "online test: submit" });
}));
log(`\n▸ Online test: ${tokens.length} students started, saved and submitted in ${((Date.now() - t) / 1000).toFixed(1)} s`);
report("500 students take an online test at once");
const cbtRes = (await call("GET", `/tests/${cbt}`, { token: admin })).data;
log(`  ${cbtRes.attempts.filter((a) => a.score != null).length}/${cbtRes.attempts.length} online attempts scored`);
if (SERVER_PID) log(`\nServer memory: peak ${peakRss.toFixed(0)} MB`);
