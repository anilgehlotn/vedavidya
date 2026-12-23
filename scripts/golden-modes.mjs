// Locks down the four existing marking modes (Mixed, Budget, Sonnet, Opus): exactly what each one sends to Claude, the
// marks it gives, the tokens and credits it uses. Claude is replaced by a stand-in whose answers never vary, so any
// difference means the app changed. Starts its own server; the saved record is scripts/golden/old-modes.json.
// Usage: node scripts/golden-modes.mjs          compare with the saved record (exit 1 on any difference)
//        node scripts/golden-modes.mjs --save   write the record (only when an old mode was changed on purpose)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs"; import http from "node:http"; import os from "node:os"; import path from "node:path";
import { createRequire } from "node:module";
import { uploadAll, waitProcessed } from "./upload-helper.mjs";
const sharp = createRequire(new URL("../server/package.json", import.meta.url))("sharp");
const ROOT = new URL("..", import.meta.url).pathname, FILE = path.join(ROOT, "scripts/golden/old-modes.json");
const PORT = Number(process.env.GOLDEN_PORT ?? 4480), MOCK = PORT + 1, API = `http://localhost:${PORT}/api`;
const sha = (x) => crypto.createHash("sha256").update(x).digest("hex").slice(0, 16);
const num = (s) => parseInt(sha(s).slice(0, 8), 16);

// ---- stand-in Claude: the same question always gets the same answer from the same model
let sent = [];
const mark = (text, pages, model, short) => {
  const key = JSON.parse(text.split("Answer key with rubrics (JSON):\n")[1].split("\n\n")[0]);
  const questions = key.map((q, i) => {
    const steps = q.rubric.map((r, k) => ({ step: r.step, max_marks: r.marks, awarded: (num(`${model}|${short}|${pages}|${q.id}|${k}`) % 3) * r.marks / 2, comment: `Comment ${k + 1}` }));
    const got = steps.reduce((t, s) => t + s.awarded, 0), page = 1 + (i % pages), conf = ["high", "high", "high", "medium", "low"][num(`${model}|${pages}|c|${q.id}`) % 5];
    return { question_id: q.id, attempted: true, marks_awarded: got, confidence: conf, feedback: `Feedback on ${q.id}`, mistake_type: got >= q.marks ? "none" : "concept", mistake_note: got >= q.marks ? "" : `Mistake in ${q.id}`, steps,
      ...(short ? {} : { transcription: `Answer ${q.id}`, max_marks: q.marks, location: { page, top: 0.2, bottom: 0.4, mark_x: 0.6, mark_y: 0.35 },
        annotations: got >= q.marks ? [] : [{ page, bbox: { x: 0.1, y: 0.2, w: 0.4, h: 0.1 }, text: "Look here", mark: "cross" }] }) };
  });
  return short ? { questions } : { student_name_on_sheet: null, questions, overall_feedback: "Good work.", strengths: ["Method"], gaps: ["Units"] };
};
const paperOut = () => ({ title: "Imported", instructions: "", sections: [{ name: "A", instructions: "", questions: [{ id: "q1", type: "short", text: "Printed question", options: [], correct_option: null, numeric_answer: null, marks: 2, negative_marks: 0, difficulty: "medium", topic: "Sound", subtopic: "Echo", solution: "Solution", rubric: [{ step: "Method", marks: 1 }, { step: "Answer", marks: 1 }] }] }] });
const mock = http.createServer((req, res) => {
  const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => {
    if (req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ id: "m", type: "model", display_name: "Model", created_at: "2026-01-01T00:00:00Z" })); }
    const b = JSON.parse(Buffer.concat(chunks)), content = b.messages[0].content, text = content.filter((x) => x.type === "text").map((x) => x.text).join("\n");
    const images = content.filter((x) => x.type === "image").map((x) => sha(x.source.data));
    sent.push({ path: req.url, beta: req.headers["anthropic-beta"] ?? null, ...b, messages: undefined, system: b.system, output_config: { ...b.output_config, format: { type: b.output_config.format.type, schema: sha(JSON.stringify(b.output_config.format.schema)) } }, roles: b.messages.map((m) => m.role), text, images });
    const out = JSON.stringify(/Transcribe this question paper/.test(text) ? paperOut() : mark(text, images.length, b.model, !/"annotations"/.test(JSON.stringify(b.output_config.format.schema))));
    const usage = { input_tokens: 300 + Math.ceil(text.length / 3) + images.length * 3000, output_tokens: Math.ceil(out.length / 3) + 500 };
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_golden" });
    const ev = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev("message_start", { message: { id: "msg", type: "message", role: "assistant", model: b.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } });
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: out } }); ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }); ev("message_stop", {}); res.end();
  });
}).listen(MOCK);

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "vv-golden-"));
const srv = spawn("node", ["--no-warnings", "--import", "tsx", "src/index.ts"], { cwd: path.join(ROOT, "server"), stdio: ["ignore", fs.openSync(path.join(DATA, "log"), "w"), "inherit"],
  env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production", JWT_SECRET: "test-secret-0123456789abcdef0123456789abcdef", DATA_DIR: DATA, PORT: String(PORT), ALLOW_SIGNUP: "true", PLATFORM_CLAUDE_KEY: "sk-ant-test-valid-golden", ANTHROPIC_BASE_URL: `http://localhost:${MOCK}` } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, p, token, body) => { const r = await fetch(API + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); const d = await r.json().catch(() => null); if (r.status >= 400) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(d)}`); return d; };
const until = async (fn, what) => { for (let i = 0; i < 240; i++) { const x = await fn(); if (x) return x; await sleep(250); } throw new Error(`timed out: ${what}`); };

async function runMode(mode) {
  const T = (await call("POST", "/auth/register", null, { institute: `Golden ${mode}`, name: "Head", email: `${mode}@golden.test`, password: "Golden#2026!x" })).token;
  const fresh = await call("GET", "/settings/ai", T), def = fresh.mode;
  await call("PUT", "/settings/ai/mode", T, { mode });
  const q = (i, type, marks, extra = {}) => ({ id: `q${i}`, type, text: `Question ${i} on sound`, options: type === "mcq" ? ["A", "B", "C", "D"] : [], correct_option: type === "mcq" ? 1 : null, numeric_answer: type === "numeric" ? 340 : null, marks, negative_marks: 0, difficulty: "medium", topic: "Sound", subtopic: "Echo", solution: `Solution ${i}`,
    rubric: Array.from({ length: marks }, (_, k) => ({ step: `Step ${k + 1}`, marks: 1 })), ...extra });
  const questions = [q(1, "mcq", 1), q(2, "mcq", 1, { negative_marks: 0.25 }), q(3, "numeric", 1), q(4, "short", 2), q(5, "short", 2), q(6, "short", 3), q(7, "short", 3), q(8, "long", 5), q(9, "long", 5)];
  const paper = await call("POST", "/papers", T, { title: "Golden paper", subject: "Physics", duration_min: 60, marking_notes: "Units are needed.", sections: [{ name: "A", instructions: "", questions }] });
  const batch = (await call("POST", "/batches", T, { name: "9th", course: "CBSE" })).id;
  await call("POST", "/students/bulk", T, { batch_id: batch, csv: "Asha,1\nBilal,2\nChitra,3" });
  const test = (await call("POST", "/tests", T, { title: "Golden test", paper_id: paper.id, mode: "offline", batch_ids: [batch] })).id;
  const atts = (await call("GET", `/tests/${test}`, T)).attempts.sort((a, b) => a.student_name.localeCompare(b.student_name));
  const page = (n) => sharp({ create: { width: 900 + n * 10, height: 1270, channels: 3, background: { r: 240, g: 240, b: 200 + n } } }).jpeg().toBuffer();
  const out = { default_mode: def, models: (await call("GET", "/settings/ai", T)).models, sheets: [] };
  for (const [i, n] of [4, 2, 14].entries()) { // a normal sheet, a short one, and one long enough to be marked in parts
    const files = await Promise.all(Array.from({ length: n }, async (_, k) => [`p${k + 1}.jpg`, await page(k)]));
    await call("POST", `/attempts/${atts[i].id}/files`, T, { upload_ids: await uploadAll(API, T, files, "student_sheet") });
    await waitProcessed(API, T, test);
    sent = [];
    await call("POST", `/tests/${test}/evaluate`, T, { attempt_ids: [atts[i].id] });
    const a = await until(async () => { const x = await call("GET", `/attempts/${atts[i].id}`, T); return x.status === "evaluated" || x.status === "failed" ? x : null; }, `${mode} sheet ${i + 1}`);
    if (a.evaluation?.meta) delete a.evaluation.meta.marked_at;
    out.sheets.push({ pages: n, status: a.status, score: a.score, max: a.max_score, evaluation: a.evaluation, requests: sent });
  }
  sent = [];
  const imp = await call("POST", "/papers/import", T, { paper_uploads: await uploadAll(API, T, [["q.jpg", await page(20)]], "paper"), key_mode: "auto", subject: "Physics", duration_min: 60 });
  await until(async () => (await call("GET", `/papers/${imp.id}`, T)).status !== "generating", `${mode} paper`);
  await sleep(300);
  out.paper_requests = sent;
  const u = await call("GET", "/settings/ai/usage", T), c = await call("GET", "/credits", T);
  out.usage = u.items; out.total_usd = u.total_usd; out.credits = { balance: c.balance, price: c.prices.mark_sheet, history: c.history.map((h) => [h.kind ?? h.action, h.amount, h.label ?? null]) };
  out.names = { mixed: c.mark_by_mode.mixed, budget: c.mark_by_mode.budget, sonnet: c.mark_by_mode.sonnet, opus: c.mark_by_mode.opus };
  return out;
}
/** Where two records differ, as readable paths. */
function diff(a, b, at = "", list = []) {
  if (list.length > 15 || Object.is(a, b)) return list;
  if (a && b && typeof a === "object" && typeof b === "object") { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], `${at}.${k}`, list); return list; }
  list.push(`${at}: was ${JSON.stringify(a)?.slice(0, 120)}, now ${JSON.stringify(b)?.slice(0, 120)}`); return list;
}
let code = 1;
try {
  await until(() => fetch(`${API}/health`).then((r) => r.ok, () => false), "server start");
  const got = {};
  for (const m of ["mixed", "budget", "sonnet", "opus"]) got[m] = await runMode(m);
  const now = JSON.parse(JSON.stringify(got));
  if (process.argv.includes("--save")) { fs.writeFileSync(FILE, JSON.stringify(now, null, 1) + "\n"); console.log(`✓ saved: ${Object.entries(now).map(([m, r]) => `${m} ${r.sheets.map((s) => s.score).join("/")} $${r.total_usd}`).join(" · ")}`); code = 0; }
  else {
    const was = JSON.parse(fs.readFileSync(FILE, "utf8")); let bad = 0;
    for (const m of Object.keys(was)) { const d = diff(was[m], now[m]); if (d.length) { bad++; console.log(`✗ ${m} changed:`); d.forEach((x) => console.log("   ", x)); } }
    console.log(bad ? `✗ ${bad} old mode(s) changed` : "✓ 4 old modes unchanged: requests, marks, tokens and credits (passed)"); code = bad ? 1 : 0;
  }
} catch (e) { console.error("✗", e.message); console.error(fs.readFileSync(path.join(DATA, "log"), "utf8").split("\n").slice(-6).join("\n").slice(0, 1500)); }
srv.kill("SIGKILL"); mock.close(); fs.rmSync(DATA, { recursive: true, force: true }); process.exit(code);
