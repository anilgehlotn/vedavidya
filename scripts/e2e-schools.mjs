// Several schools marking at the same time, and every way marking can fail.
//   School A: platform key + credits, 40 students.  School E: platform key, 15 students, starts after A (must not wait
//   behind A).  School B: its own key, 15 students.  School C: its own key, revoked by Anthropic after saving (every
//   sheet must fail cleanly, nobody else affected).  A with an empty wallet must be refused clearly, nothing queued.
// Then, at one school: a missing page file, unreadable AI answers (retried, then a permanent failure with a refund),
// a server bug (500 with an error ID) and a browser crash report — each must leave the right code, stage, message and
// error ID, findable on the Platform page. Schools must never see each other's work or errors.
// Usage (fresh server with ENABLE_TEST_ROUTES=1, SUPER_ADMIN_EMAILS=root-admin@example.com, mock on :4999):
//   DATA_DIR=<server data dir> node scripts/e2e-schools.mjs
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { uploadAll, waitProcessed } from "./upload-helper.mjs";
const require = createRequire(new URL("../server/package.json", import.meta.url));
const sharp = require("sharp");
const { DatabaseSync } = require("node:sqlite");
const API = process.env.API ?? "http://localhost:4300/api";
const MOCK = process.env.MOCK ?? "http://localhost:4999";
const DATA_DIR = process.env.DATA_DIR;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const log = (m) => console.log(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, p, { token, body, headers = {} } = {}) {
  const h = { ...headers }; if (token) h.Authorization = `Bearer ${token}`; if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await fetch(API + p, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; }
  return { status: r.status, data: d, headers: r.headers };
}
const mock = (p, body) => fetch(MOCK + p, { method: "POST", body: JSON.stringify(body ?? {}) }).then((r) => r.json());
const s = Date.now().toString(36);
const page = await sharp({ create: { width: 900, height: 1270, channels: 3, noise: { type: "gaussian", mean: 225, sigma: 20 } } }).jpeg({ quality: 70 }).toBuffer();
const E_ID = /^E-[2-9A-HJ-NP-Z]{8}$/;

await mock("/__reset");
await mock("/__mode", { failRate: 0, latency: 1200 });

// ---- set-up
const root = await call("POST", "/auth/register", { body: { institute: "Veda Vidya HQ", name: "Owner", email: "root-admin@example.com", password: "Owner#2026!x" } });
const rootTok = root.data.token ?? (await call("POST", "/auth/login", { body: { identifier: "root-admin@example.com", password: "Owner#2026!x" } })).data.token;
ok(Boolean(rootTok), "platform owner signs in");

const q = (id, i) => ({ id, type: "short", text: `Explain idea ${i}.`, options: [], correct_option: null, numeric_answer: null, marks: 4, negative_marks: 0,
  difficulty: "medium", topic: "Motion", solution: "Model answer.", rubric: [{ step: "Idea", marks: 2 }, { step: "Working", marks: 2 }] });
async function school(name, size, { ownKey } = {}) {
  const r = await call("POST", "/auth/register", { body: { institute: name, name: `${name} Admin`, email: `admin-${name.replace(/\W/g, "").toLowerCase()}-${s}@school.test`, password: "School#2026!x" } });
  const tok = r.data.token;
  const me = (await call("GET", "/me", { token: tok })).data;
  if (ownKey) ok((await call("PUT", "/settings/ai", { token: tok, body: { key: ownKey } })).status === 200, `${name}: own Claude key saved`);
  const b = await call("POST", "/batches", { token: tok, body: { name: "Class 10", course: "CBSE" } });
  const csv = Array.from({ length: size }, (_, i) => `${name} Student ${i + 1},${i + 1},,,`).join("\n");
  ok((await call("POST", "/students/bulk", { token: tok, body: { batch_id: b.data.id, csv } })).data.created?.length === size, `${name}: ${size} students added`);
  const p = await call("POST", "/papers", { token: tok, body: { title: `${name} Physics`, duration_min: 30, sections: [{ name: "A", instructions: "", questions: [q("q1", 1), q("q2", 2), q("q3", 3)] }] } });
  const t = (await call("POST", "/tests", { token: tok, body: { title: `${name} Unit Test`, paper_id: p.data.id, mode: "offline", batch_ids: [b.data.id] } })).data.id;
  return { name, tok, org: me.org.id, batch: b.data.id, test: t, size };
}
const A = await school("Delhi Public", 40);
const B = await school("Jaipur Coaching", 15, { ownKey: "sk-ant-test-valid-school-b-0001" });
const C = await school("Revoked Academy", 10, { ownKey: "sk-ant-test-valid-school-c-0001" });
const E = await school("Kota Classes", 15);

async function upload(sc) {
  const files = Array.from({ length: sc.size }, (_, i) => [`${i + 1}-1.jpg`, page]);
  const u = await call("POST", `/tests/${sc.test}/bulk-files`, { token: sc.tok, body: { upload_ids: await uploadAll(API, sc.tok, files, "student_sheet") } });
  ok(u.data.students === sc.size, `${sc.name}: ${sc.size} sheets attached (got ${u.data.students})`);
  await waitProcessed(API, sc.tok, sc.test);
}
for (const sc of [A, B, C, E]) await upload(sc);
const credits = async (sc) => (await call("GET", "/credits", { token: sc.tok })).data.balance.total;
const startA = await credits(A), startB = await credits(B);

log("▸ A school with no credits is refused clearly, nothing queued");
await call("POST", `/admin/orgs/${A.org}/credits`, { token: rootTok, body: { amount: -startA, note: "Test: empty wallet" } });
const dEval = await call("POST", `/tests/${A.test}/evaluate`, { token: A.tok, body: {} });
ok(dEval.status === 402 && dEval.data.code === "no_credits" && /credits/i.test(dEval.data.error), `no credits → 402 no_credits with a clear message (${dEval.status} ${dEval.data.error?.slice(0, 70)})`);
ok((await call("GET", `/tests/${A.test}`, { token: A.tok })).data.attempts.every((a) => a.status === "uploaded"), "nothing was queued");
await call("POST", `/admin/orgs/${A.org}/credits`, { token: rootTok, body: { amount: startA, note: "Test: refilled" } });
ok(await credits(A) === startA, "credits added back by the platform owner");

log("▸ Schools A, E, B and C mark at the same time (C's key is revoked by Anthropic after saving)");
await mock("/__mode", { revoked: ["sk-ant-test-valid-school-c-0001"] });
ok((await call("POST", `/tests/${A.test}/evaluate`, { token: A.tok, body: {} })).data.queued === 40, "school A: 40 sheets queued");
await sleep(300);
ok((await call("POST", `/tests/${E.test}/evaluate`, { token: E.tok, body: {} })).data.queued === 15, "school E: 15 sheets queued (after A)");
ok((await call("POST", `/tests/${B.test}/evaluate`, { token: B.tok, body: {} })).data.queued === 15, "school B: 15 sheets queued");
ok((await call("POST", `/tests/${C.test}/evaluate`, { token: C.tok, body: {} })).data.queued === 10, "school C: 10 sheets queued");
const progress = async (sc) => { const d = (await call("GET", `/tests/${sc.test}`, { token: sc.tok })).data; return { done: d.attempts.filter((a) => a.status === "evaluated").length, failed: d.attempts.filter((a) => a.status === "failed").length, busy: d.attempts.filter((a) => a.status === "evaluating").length, attempts: d.attempts }; };
let aWhenEDone = null, eFirstAtA = null, bFirstAtA = null;
const t0 = Date.now();
for (;;) {
  const [pa, pb, pc, pe] = await Promise.all([progress(A), progress(B), progress(C), progress(E)]);
  if (eFirstAtA === null && pe.done > 0) eFirstAtA = pa.done;
  if (bFirstAtA === null && pb.done > 0) bFirstAtA = pa.done;
  if (aWhenEDone === null && pe.done === 15) aWhenEDone = pa.done;
  if (!pa.busy && !pb.busy && !pc.busy && !pe.busy) break;
  if (Date.now() - t0 > 240_000) { ok(false, "marking finished within 4 minutes"); break; }
  await sleep(400);
}
const [pa, pb, pc, pe] = await Promise.all([progress(A), progress(B), progress(C), progress(E)]);
ok(pa.done === 40 && pa.failed === 0, `school A: all 40 marked (${pa.done} marked, ${pa.failed} failed)`);
ok(pe.done === 15 && pe.failed === 0, `school E: all 15 marked (${pe.done} marked, ${pe.failed} failed)`);
ok(pb.done === 15 && pb.failed === 0, `school B (own key): all 15 marked (${pb.done} marked, ${pb.failed} failed)`);
ok(aWhenEDone !== null && aWhenEDone < 40, `school E finished while A was still marking (A at ${aWhenEDone}/40)`);
if (DATA_DIR) {
  // When did each school's first sheet start, after it was queued? (A had queued 40 first.)
  const db = new DatabaseSync(path.join(DATA_DIR, "vedavidya.db"), { readOnly: true });
  const wait = (org) => db.prepare(`SELECT (julianday(min(started_at)) - julianday(min(created_at))) * 86400 AS s FROM jobs WHERE org_id = ? AND type = 'mark_attempt'`).get(org).s;
  const [wA, wE, wB] = [wait(A.org), wait(E.org), wait(B.org)];
  db.close();
  // The wait is for one running sheet to finish: up to three requests to Claude (two reads and a second check).
  ok(wE < 3.75, `school E's first sheet started ${wE.toFixed(1)} s after queuing, although school A was already marking 40`);
  ok(wB < 3.75, `school B's first sheet started ${wB.toFixed(1)} s after queuing`);
  ok(wA < 2.5, `school A started at once too (${wA.toFixed(1)} s)`);
}
ok(pc.failed === 10, `school C: every sheet failed cleanly (${pc.failed}/10)`);
const cErr = pc.attempts[0];
ok(cErr.error_code === "AI_KEY_REJECTED", `school C: error code AI_KEY_REJECTED (${cErr.error_code})`);
ok(/key was rejected/i.test(cErr.error) && /failed while marking with AI/.test(cErr.error) && /ref E-/.test(cErr.error), `school C: message says what, where and gives a reference ("${cErr.error}")`);
ok(E_ID.test(cErr.error_ref ?? ""), `school C: error reference saved (${cErr.error_ref})`);
const cDetail = await call("GET", `/admin/errors/${cErr.error_ref}`, { token: rootTok });
ok(cDetail.status === 200 && cDetail.data.code === "AI_KEY_REJECTED" && cDetail.data.org === "Revoked Academy" && /stage: marking with AI/.test(cDetail.data.ref) && /key/i.test(cDetail.data.explanation ?? ""),
  `owner finds C's error by reference, with institute, stage and what to do (${cDetail.data.ref})`);
ok(await credits(B) === startB, "school B uses its own key: no credits taken");
ok(startA - (await credits(A)) === 40, `school A: exactly 40 credits used (${startA - (await credits(A))})`);
const aSheet = pa.attempts.find((a) => a.status === "evaluated");
const aEval = (await call("GET", `/attempts/${aSheet.id}`, { token: A.tok })).data;
ok(aEval.evaluation?.questions?.length === 3 && aEval.score != null, "school A: a marked sheet has marks for every question");

log("▸ Schools can't see each other");
ok((await call("GET", `/tests/${B.test}`, { token: A.tok })).status === 404, "A can't open B's test");
ok((await call("GET", `/attempts/${pb.attempts[0].id}`, { token: A.tok })).status === 404, "A can't open B's sheet");
ok((await call("POST", `/tests/${B.test}/evaluate`, { token: A.tok, body: {} })).status === 404, "A can't mark B's test");
ok((await call("GET", "/admin/errors", { token: A.tok })).status === 403, "a school admin can't read the error log");
ok((await call("GET", `/admin/errors/${cErr.error_ref}`, { token: B.tok })).status === 403, "a school admin can't read another school's error");

log("▸ A page file goes missing → PAGE_MISSING at 'reading the pages', refunded");
if (DATA_DIR) {
  const db = new DatabaseSync(path.join(DATA_DIR, "vedavidya.db"), { readOnly: true });
  const victim = pa.attempts[1];
  const key = JSON.parse(db.prepare("SELECT files FROM attempts WHERE id = ?").get(victim.id).files)[0];
  db.close();
  fs.rmSync(path.join(DATA_DIR, "uploads", key));
  const before = await credits(A);
  await call("POST", `/tests/${A.test}/evaluate`, { token: A.tok, body: { attempt_ids: [victim.id] } });
  let v; for (let i = 0; i < 60; i++) { v = (await call("GET", `/tests/${A.test}`, { token: A.tok })).data.attempts.find((a) => a.id === victim.id); if (v.status !== "evaluating") break; await sleep(300); }
  ok(v.status === "failed" && v.error_code === "PAGE_MISSING", `missing page → failed with PAGE_MISSING (${v.status} ${v.error_code})`);
  ok(/page 1/.test(v.error) && /reading the pages/.test(v.error) && /ref E-/.test(v.error), `message names the page, the stage and a reference ("${v.error}")`);
  ok(await credits(A) === before, "the charge for the failed sheet was refunded");
} else ok(false, "DATA_DIR not given: missing-page check skipped");

log("▸ Unreadable AI answers: retried and fixed; if it never works, a clear failure and a refund");
const sheet2 = pa.attempts[2];
await mock("/__mode", { garbage: 1 });
await call("POST", `/tests/${A.test}/evaluate`, { token: A.tok, body: { attempt_ids: [sheet2.id] } });
let w; for (let i = 0; i < 120; i++) { w = (await call("GET", `/tests/${A.test}`, { token: A.tok })).data.attempts.find((a) => a.id === sheet2.id); if (w.status !== "evaluating") break; await sleep(300); }
ok(w.status === "evaluated" && !w.error && !w.error_code, `one unreadable answer → retried and marked (${w.status} ${w.error ?? ""})`);
const before3 = await credits(A);
await mock("/__mode", { garbage: 30 });
const sheet3 = pa.attempts[3];
await call("POST", `/tests/${A.test}/evaluate`, { token: A.tok, body: { attempt_ids: [sheet3.id] } });
let x, sawRetry = false;
for (let i = 0; i < 200; i++) { x = (await call("GET", `/tests/${A.test}`, { token: A.tok })).data.attempts.find((a) => a.id === sheet3.id); if (/Try \d of 3 failed/.test(x.error ?? "")) sawRetry = true; if (x.status !== "evaluating") break; await sleep(300); }
await mock("/__mode", { garbage: 0 });
ok(sawRetry, "while retrying, the teacher sees which try failed and when the next one is");
ok(x.status === "failed" && x.error_code === "AI_BAD_OUTPUT" && /ref E-/.test(x.error), `never readable → failed after 3 tries with AI_BAD_OUTPUT and a reference (${x.error_code}: ${x.error})`);
ok(await credits(A) === before3, "…and its credit was refunded");
const xLog = (await call("GET", `/admin/errors?q=${x.error_ref}`, { token: rootTok })).data.errors;
ok(xLog.length === 1 && xLog[0].source === "job" && /try 3 of 3/.test(xLog[0].ref), `error log has the job failure with its tries (${xLog[0]?.ref})`);

log("▸ A server bug: 500 with an error ID, request ID and the stack in the log");
const f = await call("GET", "/__test/fail", { token: A.tok, headers: { "X-Request-Id": `test-req-${s}-0001` } });
ok(f.status === 500 && E_ID.test(f.data.error_id ?? ""), `500 carries an error ID (${f.data.error_id})`);
ok(f.data.request_id === `test-req-${s}-0001` && f.headers.get("x-request-id") === `test-req-${s}-0001`, "the request ID is kept and sent back");
ok(new RegExp(`ref ${f.data.error_id}`).test(f.data.error), `the message tells the user the reference ("${f.data.error}")`);
const fd = (await call("GET", `/admin/errors/${f.data.error_id}`, { token: rootTok })).data;
ok(fd.source === "http" && fd.route === "GET /api/__test/fail" && /Deliberate test failure/.test(fd.detail ?? "") && fd.org === "Delhi Public", "error log: route, institute and stack trace");
ok((await call("GET", `/admin/errors?q=test-req-${s}-0001`, { token: rootTok })).data.errors[0]?.id === f.data.error_id, "found by request ID too");
const fa = await call("GET", "/__test/fail-async");
ok(fa.status === 500 && E_ID.test(fa.data.error_id ?? ""), "async failures are caught the same way");
ok((await call("GET", "/health")).status === 200, "the server is still healthy after the failures");

log("▸ Everyday mistakes get clear 4xx answers (not 500s)");
const bad = await call("POST", "/batches", { token: A.tok, body: "{not json" });
ok(bad.status === 400 && /Invalid JSON/.test(bad.data.error), "broken JSON → 400 Invalid JSON");
const val = await call("POST", "/batches", { token: A.tok, body: {} });
ok(val.status === 400 && /name/.test(val.data.error), `missing field → 400 naming the field (${val.data.error})`);
ok((await call("GET", "/no-such-route", { token: A.tok })).status === 404, "unknown route → 404");
ok((await call("GET", "/tests", {})).status === 401, "no login → 401");

log("▸ A browser crash is reported and findable");
const ce = await call("POST", "/client-errors", { token: B.tok, body: { message: "Cannot read properties of undefined (reading 'map')", stack: "TypeError: ...\n    at SheetView (SheetView.tsx:120)", url: "/app/tests/x", kind: "react" } });
ok(ce.status === 200 && E_ID.test(ce.data.error_id ?? ""), "crash report accepted with an error ID");
const cd = (await call("GET", `/admin/errors/${ce.data.error_id}`, { token: rootTok })).data;
ok(cd.source === "client" && cd.org === "Jaipur Coaching" && /SheetView/.test(cd.detail ?? "") && cd.route === "/app/tests/x", "crash report: who, where and the stack");
ok((await call("POST", "/client-errors", { body: { nope: 1 } })).status === 400, "a malformed crash report is refused");

log("▸ Platform page status");
const st = (await call("GET", "/admin/status", { token: rootTok })).data;
ok(st.errors_24h >= 14 && Array.isArray(st.running) && st.sheets.marked_today >= 55, `status: errors and marked sheets counted (${st.errors_24h} errors, ${st.sheets.marked_today} marked)`);
const byCode = Object.fromEntries((await call("GET", "/admin/errors", { token: rootTok })).data.by_code.map((c) => [c.code, c.n]));
ok(byCode.AI_KEY_REJECTED >= 10 && byCode.PAGE_MISSING >= 1 && byCode.AI_BAD_OUTPUT >= 1 && byCode.CLIENT_ERROR >= 1, `errors grouped by code (${JSON.stringify(byCode)})`);

await mock("/__reset");
console.log(fail ? `✗ ${fail} failed, ${pass} passed` : `✓ ${pass} checks passed, 0 failed`);
process.exit(fail ? 1 : 0);
