// Budget ₹5 through the real API and browser, with stand-ins for Claude and Z.ai (no real AI, no cost): hidden until the
// owner allows it, keys never reach the browser, criteria approval, name box, permission, marking, teacher review, costs.
// Starts its own server; needs the built web app. Usage: node scripts/e2e-budget5.mjs   (SHOTS=folder saves screenshots)
import { spawn } from "node:child_process"; import fs from "node:fs"; import http from "node:http"; import os from "node:os"; import path from "node:path"; import { createRequire } from "node:module";
import { uploadAll, waitProcessed } from "./upload-helper.mjs";
const require = createRequire(new URL("../server/package.json", import.meta.url)), sharp = require("sharp"), { chromium } = require("playwright");
const ROOT = new URL("..", import.meta.url).pathname, PORT = Number(process.env.B5_PORT ?? 4490), MOCK = PORT + 1, BASE = `http://localhost:${PORT}`, API = `${BASE}/api`, ZKEY = "zai-SECRETKEY-abcdefgh-9876", CKEY = "sk-ant-test-valid-PLATFORMSECRET";
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗", m); } }, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ---- stand-ins: the second examiner is stricter on q3, and the third can't read it at first, then agrees with neither
const batches = new Map(), sent = []; let thirdReads = false;
const answers = (model, text) => { const qs = JSON.parse(text.split("(JSON):\n")[1].split("\n\n")[0]);
  return JSON.stringify({ questions: qs.map((q, i) => ({ question_id: q.id, status: /sonnet/.test(model) && !thirdReads ? "unreadable" : "answered", page: 1, end_page: 1, top: 0.25 + i * 0.15, bottom: 0.35 + i * 0.15, quote: "v = u + at", final_answer: null, option: q.correct_option ?? null,
    criteria_met: q.criteria.slice(0, q.criteria.length === 3 ? (/haiku/.test(model) ? 3 : /sonnet/.test(model) ? (thirdReads ? 2 : 0) : 1) : 99).map((c) => c.id), feedback: "Good", reason: `Reason from ${/haiku/.test(model) ? "one" : /sonnet/.test(model) ? "three" : "two"}`, mistake: "none" })) }); };
const textOf = (b) => b.messages.at(-1).content.map?.((c) => c.text ?? "").join("\n") ?? b.messages.at(-1).content;
const msg = (b) => { const t = textOf(b); let text;
  if (/Write the criteria for every question/.test(t)) { const qs = JSON.parse(t.split("(JSON):\n")[1].split("\n\n")[0]); text = JSON.stringify({ questions: qs.map((q) => ({ id: q.id, diagram: false, unit: null, criteria: Array.from({ length: q.marks }, (_, i) => ({ text: `Shows point ${i + 1}`, marks: 1 })) })) }); } else text = answers(b.model, t);
  return { id: "m", type: "message", role: "assistant", model: b.model, stop_reason: "end_turn", stop_sequence: null, content: [{ type: "text", text }], usage: { input_tokens: 9000, output_tokens: 6000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; };
const mock = http.createServer((req, res) => { const ch = []; req.on("data", (c) => ch.push(c)); req.on("end", () => { const raw = Buffer.concat(ch).toString(), b = raw ? JSON.parse(raw) : null, out = (s, d) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
  if (req.url === "/chat/completions") { sent.push(raw); const auth = String(req.headers.authorization); if (!auth.includes(ZKEY)) return out(401, { error: { message: `bad key ${auth}` } });
    const t = textOf(b); return out(200, { choices: [{ finish_reason: "stop", message: { content: t.includes("(JSON):") ? answers(b.model, t) : '{"ok":true}' } }], usage: { prompt_tokens: 9000, completion_tokens: 6000 } }); }
  if (req.method === "POST" && req.url === "/v1/messages/batches") { sent.push(raw); const id = `msgbatch_${batches.size + 1}`; batches.set(id, b.requests); return out(200, { id, type: "message_batch", processing_status: "in_progress" }); }
  const m = /^\/v1\/messages\/batches\/(\w+)(\/results)?/.exec(req.url);
  if (m && !m[2]) return out(200, { id: m[1], type: "message_batch", processing_status: "ended", results_url: `http://localhost:${MOCK}/v1/messages/batches/${m[1]}/results` });
  if (m) { res.writeHead(200, { "content-type": "application/x-jsonl" }); return res.end(batches.get(m[1]).map((r) => JSON.stringify({ custom_id: r.custom_id, result: { type: "succeeded", message: msg(r.params) } })).join("\n")); }
  if (req.url.startsWith("/v1/messages")) { sent.push(raw); const x = msg(b); res.writeHead(200, { "content-type": "text/event-stream" }); const ev = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev("message_start", { message: { ...x, content: [], stop_reason: null } }); ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: x.content[0].text } }); ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: x.usage }); ev("message_stop", {}); return res.end(); }
  out(200, { id: "m", type: "model", display_name: "M", created_at: "2026-01-01T00:00:00Z" }); }); });
await new Promise((r) => mock.listen(MOCK, r));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "vv-b5ui-")), logFile = fs.openSync(path.join(DATA, "log"), "w");
const srv = spawn("node", ["--import", "tsx", "src/index.ts"], { cwd: path.join(ROOT, "server"), stdio: ["ignore", logFile, logFile], env: { ...process.env, NODE_ENV: "production", JWT_SECRET: "test-secret-0123456789abcdef0123456789abcdef", DATA_DIR: DATA, PORT: String(PORT), ALLOW_SIGNUP: "true", SUPER_ADMIN_EMAILS: "root-admin@example.com",
  PLATFORM_CLAUDE_KEY: CKEY, ANTHROPIC_BASE_URL: `http://localhost:${MOCK}`, ZAI_BASE_URL: `http://localhost:${MOCK}`, B5_POLL_SECONDS: "0.2", JOB_BACKOFF_SCALE: "0.05" } });
let browser; const seenByBrowser = [];
const call = async (method, p, token, body) => { const r = await fetch(API + p, { method, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); seenByBrowser.push(t); let d; try { d = JSON.parse(t); } catch { d = t; } return { status: r.status, data: d }; };
const until = async (f, what, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await f(); if (v) return v; await sleep(200); } throw new Error(`timed out: ${what}`); };
try {
  await until(() => fetch(`${API}/health`).then((r) => r.ok, () => false), "server start");
  const root = (await call("POST", "/auth/register", null, { institute: "Platform", name: "Owner", email: "root-admin@example.com", password: "Root-pass#2026" })).data.token;
  const T = (await call("POST", "/auth/register", null, { institute: "Lake School", name: "Head", email: "head@example.com", password: "Head-pass#2026" })).data.token;
  const q = (i, type, marks) => ({ id: `q${i}`, type, text: `Question ${i}: explain`, options: type === "mcq" ? ["A", "B", "C", "D"] : [], correct_option: type === "mcq" ? 1 : null, numeric_answer: null, marks, negative_marks: 0, difficulty: "medium", topic: "Motion", bloom: "understand", solution: "Solution", rubric: [{ step: "All of it", marks }] });
  const paper = (await call("POST", "/papers", T, { title: "Motion", subject: "Physics", duration_min: 60, sections: [{ name: "A", instructions: "", questions: [q(1, "mcq", 1), q(2, "short", 2), q(3, "short", 3)] }] })).data;
  const batch = (await call("POST", "/batches", T, { name: "9th", course: "CBSE" })).data.id; await call("POST", "/students/bulk", T, { batch_id: batch, csv: "Asha,1\nBilal,2" });
  const test = (await call("POST", "/tests", T, { title: "Motion test", paper_id: paper.id, mode: "offline", batch_ids: [batch] })).data.id;
  const atts = (await call("GET", `/tests/${test}`, T)).data.attempts.sort((a, b) => a.student_name.localeCompare(b.student_name));
  const svg = (name) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1400"><rect width="1000" height="1400" fill="white"/><text x="80" y="100" font-size="44">Name: ${name}</text>${Array.from({ length: 14 }, (_, i) => `<text x="80" y="${330 + i * 70}" font-size="34">Step ${i + 1}: v = u + at = 20 m/s</text>`).join("")}</svg>`);
  for (const [i, n] of ["Asha", "Bilal"].entries()) await call("POST", `/attempts/${atts[i].id}/files`, T, { upload_ids: await uploadAll(API, T, [["p1.jpg", await sharp(svg(n)).jpeg().toBuffer()]], "student_sheet") });
  await waitProcessed(API, T, test);

  browser = await chromium.launch(); const errors = [];
  console.log("▸ A school admin sets it up alone in Settings");
  { const T2 = (await call("POST", "/auth/register", null, { institute: "Hill School", name: "Head2", email: "head2@example.com", password: "Head-pass#2026" })).data.token, ctx = await browser.newContext({ viewport: { width: 390, height: 900 } }), p = await ctx.newPage(); p.setDefaultTimeout(8000); p.on("pageerror", (e) => errors.push(e.message)); p.on("dialog", (d) => d.accept());
    await p.goto(`${BASE}/login`); await p.evaluate((t) => localStorage.setItem("vedavidya_token", t), T2); await p.goto(`${BASE}/app/settings`);
    const radio = p.locator(".mode-opt", { hasText: "Budget ₹5" }).locator("input"), keys = p.getByLabel("Budget ₹5 keys", { exact: true }); await radio.click(); await keys.waitFor(); ok(await keys.locator("input[type=password]").count() === 2, "picking it opens the Claude and Z.ai key boxes"); ok(!(await radio.isChecked()), "not chosen before the keys work");
    if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, "own-keys.png"), fullPage: true });
    await keys.locator('input[name="b5-zai-key"]').fill("zai-WRONGKEY-abcdefgh-0000"); await keys.getByRole("button", { name: "Save key" }).nth(1).click(); await keys.getByText("● Not working").waitFor(); ok((await call("PUT", "/budget5/choose", T2, { on: true })).status === 400, "can't be chosen with a key that doesn't work");
    await keys.locator('input[name="b5-zai-key"]').fill(ZKEY); await keys.getByRole("button", { name: "Save key" }).nth(1).click(); await keys.getByText("● Working").waitFor(); await until(async () => (await call("GET", "/budget5", T2)).data.chosen, "chosen by itself"); ok(await until(() => radio.isChecked(), "radio"), "it switches on once both keys work");
    ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "key boxes fit on a phone"); if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, "own-keys-done.png"), fullPage: true });
    ok((await call("GET", "/budget5", T)).data.keys.zai.saved === false && /Z\.ai/.test((await call("GET", "/budget5", T)).data.missing), "another school doesn't get this key"); ok((await call("PUT", "/budget5/key", T2, { key: "sk-ant-aaaaaaaaaaaaaaaaaaaa" })).status === 400, "a Claude key in the Z.ai box is refused");
    await keys.getByRole("button", { name: "Remove Z.ai key" }).click(); await keys.getByText("● No key").waitFor(); const after = (await call("GET", "/budget5", T2)).data; ok(!after.chosen && after.missing, "removing the key goes back to the normal mode"); ok((await call("PUT", "/budget5/key", null, { key: ZKEY })).status === 401, "needs a login"); await ctx.close(); }

  console.log("▸ Hidden when the owner switches it off");
  await call("PUT", "/admin/budget5", root, { availability: "off" });
  ok((await call("GET", "/budget5", T)).data.visible === false, "schools don't see it while off");
  for (const [m, p, b] of [["GET", `/tests/${test}/budget5`], ["GET", `/papers/${paper.id}/criteria`], ["PUT", "/budget5/choose", { on: true }], ["GET", `/attempts/${atts[0].id}/budget5`]]) ok((await call(m, p, T, b)).status === 404, `${m} ${p.split("/").pop()} is hidden while off`);
  for (const [m, p, b] of [["GET", "/admin/providers"], ["PUT", "/admin/providers/zai", { key: "zai-someone-elses-key" }], ["PUT", "/admin/budget5", { availability: "on" }], ["DELETE", "/admin/providers/zai"], ["POST", "/admin/providers/zai/test", {}]]) ok([403, 404].includes((await call(m, p, T, b)).status), `a school admin can't ${m} ${p}`);
  await call("PUT", "/admin/budget5", root, { availability: "test" });
  ok((await call("GET", "/budget5", T)).data.visible === false && (await call("GET", "/budget5", root)).data.visible === true, "testing: only the owner sees it");

  const open = async (token, w = 1280) => { const ctx = await browser.newContext({ viewport: { width: w, height: 900 } }), page = await ctx.newPage(); page.setDefaultTimeout(8000); page.on("pageerror", (e) => errors.push(e.message)); page.on("dialog", (d) => d.accept()); page.on("response", async (r) => { if (/json/.test(r.headers()["content-type"] ?? "")) seenByBrowser.push(await r.text().catch(() => "")); }); await page.goto(`${BASE}/login`); await page.evaluate((t) => localStorage.setItem("vedavidya_token", t), token); return page; };
  const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`), fullPage: true }); };
  const wide = async (page, what) => ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${what}: nothing runs off the side`);

  console.log("▸ AI Providers page");
  const o = await open(root); await o.goto(`${BASE}/app/providers`); await o.getByLabel("Z.ai API key").waitFor().catch(() => {}); await o.locator('input[name="zai-key"]').waitFor();
  ok(await o.getByText("Locked: needs Google's written approval").count() === 1, "Gemini is locked with the reason"); ok(await o.locator('input[type=password]').count() === 1, "only Z.ai takes a key now");
  ok((await call("PUT", "/admin/providers/gemini", root, { key: "AIza-something-long-enough" })).status === 400, "a Gemini key is refused by the server too");
  await o.locator('input[name="zai-key"]').fill("zai-WRONGKEY-abcdefgh-0000"); await o.getByRole("button", { name: "Save key" }).click(); await o.getByText("● Not tested").waitFor();
  await o.getByRole("button", { name: "Test connection" }).click(); await o.getByText("● Test failed").waitFor(); ok(true, "a wrong key fails the test");
  await o.locator('input[name="zai-key"]').fill(ZKEY); await o.getByRole("button", { name: "Save key" }).click(); await o.getByText("● Not tested").waitFor(); await o.getByRole("button", { name: "Test connection" }).click(); await o.getByText("● Working").waitFor();
  ok(await o.getByText("9876").count() === 1, "last 4 characters shown"); ok(await o.locator('input[name="zai-key"]').inputValue() === "", "the box is emptied after saving"); await shot(o, "providers"); await wide(o, "providers");
  ok(!(await o.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes("SECRETKEY"), "key not kept in the browser");
  const t0 = await open(T); await t0.goto(`${BASE}/app/providers`); await t0.getByText("Only the app owner can open this page").waitFor(); ok(await t0.getByRole("link", { name: "AI Providers" }).count() === 0, "teachers have no link to it");

  console.log("▸ Choosing it and getting ready");
  await call("PUT", "/admin/budget5", root, { availability: "on" }); const mode = (await call("GET", "/settings/ai", T)).data.mode;
  await t0.goto(`${BASE}/app/settings`); await t0.getByText("Haiku + GLM, up to ₹5 per student").waitFor(); ok(await t0.locator('input[name="ai-mode"]:checked').count() === 1 && (await call("GET", "/budget5", T)).data.chosen === false, "not chosen by default"); await t0.locator(".mode-opt", { hasText: "Budget ₹5" }).locator("input").click(); await until(async () => (await call("GET", "/budget5", T)).data.chosen, "chosen");
  await t0.waitForTimeout(300); ok(await t0.locator('input[name="ai-mode"]:checked').count() === 1 && await t0.locator(".mode-opt", { hasText: "Budget ₹5" }).locator("input").isChecked(), "one mode shown as chosen"); ok((await call("GET", "/settings/ai", T)).data.mode === mode, "the normal mode setting is untouched"); await shot(t0, "settings");
  ok(/criteria/.test((await call("POST", `/tests/${test}/evaluate`, T, {})).data.error), "won't mark before the criteria are approved");
  await t0.goto(`${BASE}/app/papers/${paper.id}/criteria`); await t0.getByRole("button", { name: "Write criteria from the marking scheme" }).click(); await t0.getByLabel("Question 3, point 3").waitFor({ timeout: 20000 });
  await t0.getByLabel("Remove point 3").click(); ok(await t0.getByRole("button", { name: "✓ Approve criteria" }).isDisabled(), "can't approve when marks don't add up");
  await t0.getByRole("button", { name: "+ Add a point" }).nth(2).click(); await t0.getByLabel("Question 3, point 3").fill("States the unit"); await shot(t0, "criteria"); await t0.getByRole("button", { name: "✓ Approve criteria" }).click(); await t0.getByText(/✓ Approved/).first().waitFor();
  const cr = (await call("GET", `/papers/${paper.id}/criteria`, T)).data; ok(cr.questions[2].criteria[2].text === "States the unit" && cr.approved_at && cr.cost_inr > 0, "edits saved, approved, paper cost recorded");
  ok((await call("PUT", `/papers/${paper.id}/criteria`, T, { approve: true, questions: [{ id: "q2", diagram: false, unit: null, criteria: [{ text: "x", marks: 1 }] }] })).status === 400, "the server refuses criteria that don't add up");

  await t0.goto(`${BASE}/app/tests/${test}`); await t0.getByRole("button", { name: "Mark the name box" }).click(); const area = t0.locator(".b5-draw"); await area.locator("img").waitFor(); const bb = await area.boundingBox();
  await t0.mouse.move(bb.x + bb.width * 0.03, bb.y + bb.height * 0.02); await t0.mouse.down(); await t0.mouse.move(bb.x + bb.width * 0.6, bb.y + bb.height * 0.1, { steps: 4 }); await t0.mouse.up();
  await t0.getByRole("button", { name: "Save and check" }).click(); await t0.getByAltText("Bilal's first page with details hidden").waitFor(); await shot(t0, "namebox");
  const hid = await (await fetch(`${API}/attempts/${atts[0].id}/budget5/hidden/1`, { headers: { Authorization: `Bearer ${T}` } })).arrayBuffer(), im = sharp(Buffer.from(hid)), md = await im.metadata(), st = await sharp(await im.extract({ left: Math.round(md.width * 0.08), top: Math.round(md.height * 0.045), width: Math.round(md.width * 0.3), height: Math.round(md.height * 0.035) }).toBuffer()).stats();
  ok(st.channels[0].stdev < 4, "the name can't be read in what the AI gets"); await t0.keyboard.press("Escape");
  ok(/permission/i.test((await call("POST", `/tests/${test}/evaluate`, T, {})).data.error) && !sent.some((x) => /image/.test(x) && !x.includes("A wave has frequency 170 Hz")), "no sheet is sent without a parent's permission");
  await t0.getByRole("button", { name: "Permission" }).click(); await t0.getByLabel("Asha").check(); await t0.getByRole("button", { name: "I have written permission" }).click(); await t0.getByText("✓ Given").waitFor(); await shot(t0, "permission"); await t0.keyboard.press("Escape");

  console.log("▸ Marking and review");
  const r = (await call("POST", `/tests/${test}/evaluate`, T, {})).data; ok(r.queued === 1 && r.waiting.length === 1, "only the student with permission is marked"); ok((await call("POST", `/tests/${test}/evaluate`, T, { attempt_ids: [atts[0].id] })).data.queued === 0, "pressing again doesn't mark twice");
  const a = await until(async () => { const x = (await call("GET", `/attempts/${atts[0].id}`, T)).data; return ["evaluated", "failed"].includes(x.status) && x; }, "marking"); ok(a.status === "evaluated", `marked (${a.status} ${a.error ?? ""})`);
  ok((await call("GET", `/attempts/${atts[1].id}`, T)).data.status === "uploaded", "the other sheet is left alone"); ok(!sent.some((x) => /Asha|Bilal|Lake School/.test(x)), "no name or school in any request");
  const credit = (await call("GET", "/credits", T)).data.history.filter((h) => /Budget ₹5/.test(JSON.stringify(h))); ok(credit.length === 1, "charged once");
  await t0.goto(`${BASE}/app/tests/${test}`); await t0.getByText("AI cost of this test").waitFor(); ok(await t0.getByText("Needs review").count() >= 1 && await t0.getByText("Answers sent to a teacher").count() === 1, "status, cost and share for the teacher shown"); await shot(t0, "test");
  await t0.goto(`${BASE}/app/attempts/${atts[0].id}`); const card = t0.getByLabel("Decide question 3"); await card.getByAltText("The student's answer to question 3").waitFor(); ok(await card.locator(".b5-exam").count() === 3, "all three examiners' marks and reasons shown"); await shot(t0, "review"); await wide(t0, "review");
  ok((await call("POST", `/attempts/${atts[0].id}/budget5/review`, T, { question_id: "q3", marks: 9 })).status === 400, "marks above the maximum are refused");
  await card.getByLabel(/Final mark/).fill("2.5"); await card.getByLabel("Note for question 3").fill("Unit missing"); await card.getByRole("button", { name: "Save mark" }).click(); await t0.getByText("✓ Nothing left to decide").waitFor();
  const done = (await call("GET", `/attempts/${atts[0].id}/budget5`, T)).data; ok(done.state === "done" && done.history[0].new_marks === 2.5 && done.history[0].teacher === "Head" && done.history[0].at, "who changed what and when is saved"); ok((await call("GET", `/attempts/${atts[0].id}`, T)).data.score === 5.5, "the total follows"); ok(done.cost_inr > 0 && done.cost_inr <= 5, "real cost shown, under ₹5");
  ok((await call("GET", `/attempts/${atts[0].id}/budget5`, root)).status === 404, "another school can't open it");
  const phone = await open(T, 390); await phone.goto(`${BASE}/app/attempts/${atts[0].id}`); await phone.getByText("✓ Nothing left to decide").waitFor(); await wide(phone, "review on a phone"); await phone.goto(`${BASE}/app/tests/${test}`); await phone.getByText("AI cost of this test").waitFor(); await wide(phone, "test on a phone"); await phone.goto(`${BASE}/app/papers/${paper.id}/criteria`); await phone.getByLabel("Question 3, point 3").waitFor(); await wide(phone, "criteria on a phone");
  thirdReads = true; ok((await call("POST", `/tests/${test}/evaluate`, T, { attempt_ids: [atts[0].id] })).data.queued === 1, "marked again");
  const b = await until(async () => { const x = (await call("GET", `/attempts/${atts[0].id}`, T)).data; return ["evaluated", "failed"].includes(x.status) && x; }, "marking again"); ok(b.status === "evaluated" && b.score === 5 && !b.evaluation.questions.some((q) => q.needs_review), `three different marks: Sonnet's is used and nothing is left to check (${b.score})`);
  await t0.goto(`${BASE}/app/attempts/${atts[0].id}`); await t0.getByText("✓ Nothing left to decide").waitFor(); await t0.getByRole("button", { name: "Show every question" }).click(); ok(await t0.getByLabel("Decide question 3").locator(".b5-exam").count() === 3, "all three marks can still be seen and changed"); await shot(t0, "judged");
  await call("POST", `/tests/${test}/publish`, T, { publish: true, practice: false }); const link = (await call("GET", `/tests/${test}`, T)).data.attempts.find((x) => x.id === atts[0].id).share_token; const rep = await call("GET", `/public/report/${link}`); ok(rep.status === 200 && !/Reason from two|examiners/.test(JSON.stringify(rep.data.evaluation.meta)) && !JSON.stringify(rep.data).includes('"examiners"'), "parents don't get the examiners' notes");
  await phone.goto(`${BASE}/report/${link}`); ok(await phone.getByText("A teacher can check and change any mark").waitFor({ timeout: 8000 }).then(() => true, () => false), "parents are told that AI helped");

  console.log("▸ Switched off again");
  await t0.goto(`${BASE}/app/settings`); await t0.locator(`.mode-opt:not(:has-text("Budget ₹5")) input`).first().click(); await until(async () => !(await call("GET", "/budget5", T)).data.chosen, "old mode chosen"); ok(true, "a normal mode can be chosen again");
  await call("PUT", "/admin/budget5", root, { availability: "off" }); await t0.goto(`${BASE}/app/settings`); await t0.locator(".mode-opt").first().waitFor(); await sleep(400); ok(await t0.locator(".mode-opt").count() === 4, "off: the same four modes as before"); await t0.goto(`${BASE}/app/tests/${test}`); await t0.getByText("Rank list").waitFor(); await sleep(400); ok(await t0.getByLabel("Budget ₹5", { exact: true }).count() === 0, "off: nothing on the test page"); ok((await call("GET", `/attempts/${atts[0].id}`, T)).data.score === 5, "off: marks stay");
  const all = seenByBrowser.join("\n") + fs.readFileSync(path.join(DATA, "log"), "utf8"); for (const k of [ZKEY, CKEY, "SECRETKEY", "PLATFORMSECRET", "WRONGKEY"]) ok(!all.includes(k), "no key in any answer to the browser or in the log"); ok(!errors.length, `no crashes (${errors[0] ?? ""})`);
} catch (e) { fail++; if (process.env.SHOTS) for (const c of browser?.contexts() ?? []) for (const [i, p] of c.pages().entries()) await p.screenshot({ path: path.join(process.env.SHOTS, `fail-${browser.contexts().indexOf(c)}-${i}.png`) }).catch(() => {}); console.log("  ✗", e.message.slice(0, 700)); console.log(fs.readFileSync(path.join(DATA, "log"), "utf8").split("\n").filter((l) => /rror/.test(l)).slice(-4).join("\n").slice(0, 1200)); }
await browser?.close(); srv.kill("SIGKILL"); mock.close(); fs.rmSync(DATA, { recursive: true, force: true });
console.log(fail ? `✗ ${fail} failed, ${pass} passed` : `✓ ${pass} Budget ₹5 screen checks passed`); process.exit(fail ? 1 : 0);
