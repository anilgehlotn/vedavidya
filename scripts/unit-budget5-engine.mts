// Budget ₹5 marking from start to finish, against stand-ins for Claude (batch and instant) and Z.ai: names hidden, two
// separate examiners, disputes, the ₹5 limit, failures, restarts, and keys never leaking.
// Usage: cd server && npx tsx ../scripts/unit-budget5-engine.mts   (uses a throwaway database)
import fs from "node:fs"; import http from "node:http"; import os from "node:os"; import path from "node:path"; import { createRequire } from "node:module";
const sharp = createRequire(new URL("../server/package.json", import.meta.url))("sharp");
const CK = "sk-ant-test-SECRETCLAUDE1234", ZK = "zai-SECRETZAIKEY5678";
let logged = ""; for (const k of ["log", "error", "warn"] as const) { const was = console[k].bind(console); console[k] = (...a: any[]) => { const t = a.map(String).join(" "); logged += t + "\n"; if (/^\s*[✓✗]/.test(t)) was(...a); }; }
for (const st of [process.stdout, process.stderr]) { const w = st.write.bind(st); (st as any).write = (x: any, ...r: any[]) => { const t = String(x); logged += t; return /^\s*[✓✗]/.test(t) || /Error|at /.test(t) ? w(x, ...r) : true; }; }

// ---- stand-in providers. `plan` decides each answer: given the question ids asked, return criteria met per question.
type Seen = { who: "grader" | "checker" | "judge" | "close"; auth: string; body: any; raw: string };
let seen: Seen[] = [], fails: Record<string, (number | "garbage" | "cut" | "drop" | "sensitive")[]> = {}, polls = 0, slowPolls = 0, batchFate = "succeeded", tokens = { grader: [15000, 20000], checker: [15000, 16000], judge: [2500, 700], close: [2000, 900] } as Record<string, number[]>;
let answer: (who: string, q: any) => any = () => ({});
const batches = new Map<string, any[]>();
const textOf = (b: any) => (b.messages.at(-1).content as any[]).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const reply = (who: string, text: string) => { const qs = JSON.parse(text.split("(JSON):\n")[1].split("\n\n")[0]);
  return JSON.stringify({ questions: qs.map((q: any) => ({ question_id: q.id, status: "answered", page: 1, end_page: 1, top: 0.3, bottom: 0.4, quote: "work", final_answer: null, option: q.correct_option ?? null, criteria_met: q.criteria.map((c: any) => c.id), reason: `${who} reason`, feedback: "Good", mistake: "none", ...answer(who, q) })) }); };
const claudeMsg = (b: any, who: string, fate?: any) => ({ id: "m", type: "message", role: "assistant", model: b.model, stop_sequence: null, stop_reason: fate === "cut" ? "max_tokens" : "end_turn", content: [{ type: "text", text: fate === "garbage" ? "Sorry!" : reply(who, textOf(b)) }],
  usage: { input_tokens: tokens[who][0], output_tokens: Math.min(tokens[who][1], b.max_tokens), // no reply can be longer than the limit in the request
     cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens_details: { thinking_tokens: 700 } } });
const srv = http.createServer((req, res) => { const ch: Buffer[] = []; req.on("data", (c) => ch.push(c)); req.on("end", () => {
  const raw = Buffer.concat(ch).toString(), b = raw ? JSON.parse(raw) : null, out = (s: number, d: any) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(d)); };
  const auth = String(req.headers.authorization ?? req.headers["x-api-key"] ?? ""), who = (b: any) => (/haiku/.test(b.model) ? (/Judge this one question/.test(textOf(b)) ? "close" : "grader") : /sonnet/.test(b.model) ? "judge" : "checker") as Seen["who"];
  const next = (w: string) => fails[w]?.shift();
  if (req.url === "/chat/completions") {
    seen.push({ who: "checker", auth, body: b, raw }); const f = next("checker");
    if (f === "drop") return req.socket.destroy(); if (typeof f === "number") return out(f, { error: { code: "x", message: `echo ${auth}` } });
    return out(200, { choices: [{ finish_reason: f === "cut" ? "length" : f === "sensitive" ? "sensitive" : "stop", message: { content: f === "garbage" ? "{oops" : reply("checker", textOf(b)) } }], usage: { prompt_tokens: tokens.checker[0], completion_tokens: tokens.checker[1], completion_tokens_details: { reasoning_tokens: 900 }, prompt_tokens_details: { cached_tokens: 100 } } });
  }
  if (req.method === "POST" && req.url === "/v1/messages/batches") {
    const w = who(b.requests[0].params); for (const r of b.requests) seen.push({ who: w, auth, body: r.params, raw: JSON.stringify(r) });
    const f = next(`${w}-send`); if (f === "drop") return req.socket.destroy(); if (typeof f === "number") return out(f, { type: "error", error: { type: "api_error", message: f === 400 ? "Your credit balance is too low" : "x" } });
    const id = `msgbatch_${batches.size + 1}`; batches.set(id, b.requests); return out(200, { id, type: "message_batch", processing_status: "in_progress" });
  }
  const m = /^\/v1\/messages\/batches\/(\w+)(\/results)?/.exec(req.url!);
  if (m && !m[2]) { polls++; const ended = slowPolls-- <= 0; return out(200, { id: m[1], type: "message_batch", processing_status: ended ? "ended" : "in_progress", results_url: ended ? `http://localhost:${port}/v1/messages/batches/${m[1]}/results` : null }); }
  if (m) { res.writeHead(200, { "content-type": "application/x-jsonl" }); return res.end(batches.get(m[1])!.map((r) => { const w = who(r.params), f = next(w); return JSON.stringify({ custom_id: r.custom_id, result: f === "drop" || batchFate !== "succeeded" ? { type: batchFate === "succeeded" ? "errored" : batchFate, error: {} } : { type: "succeeded", message: claudeMsg(r.params, w, f) } }); }).join("\n") + "\n"); }
  if (req.url === "/v1/messages") { const w = who(b); seen.push({ who: w, auth, body: b, raw }); const msg = claudeMsg(b, w, next(w)); res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (t: string, d: any) => res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`); const c = msg.content[0].text;
    ev("message_start", { message: { ...msg, content: [], stop_reason: null, usage: { ...msg.usage, output_tokens: 1 } } }); ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: c } }); ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: msg.usage }); ev("message_stop", {}); return res.end(); }
  out(404, {});
}); });
await new Promise<void>((r) => srv.listen(0, r)); const port = (srv.address() as any).port;
Object.assign(process.env, { DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "vv-b5e-")), JOB_BACKOFF_SCALE: "0.001", B5_POLL_SECONDS: "0.01", ANTHROPIC_BASE_URL: `http://localhost:${port}`, ZAI_BASE_URL: `http://localhost:${port}`, PLATFORM_CLAUDE_KEY: CK });
const { run, one, all, json } = await import("../server/src/db.js"), { startJobs, enqueueJob } = await import("../server/src/lib/jobs.js"), { storage } = await import("../server/src/lib/storage.js");
const E = await import("../server/src/budget5/engine.js"), K = await import("../server/src/budget5/keys.js"), I = await import("../server/src/budget5/images.js"), M = await import("../server/src/budget5/money.js");
let pass = 0, fail = 0; const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };

// ---- a school with one paper; every test gets its own student
run("INSERT INTO orgs (id, name) VALUES ('o', 'Secret School')");
const lines = (extra = "") => `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1400"><rect width="1000" height="1400" fill="white"/><g font-size="28" fill="black">${Array.from({ length: 22 }, (_, i) => `<rect x="80" y="${230 + i * 50}" width="${600 + (i * 97) % 250}" height="13"/>`).join("")}${extra}</g></svg>`;
const page = await sharp(Buffer.from(lines('<rect x="60" y="40" width="420" height="100" fill="red"/>'))).jpeg().toBuffer(); // the red block stands for the name
await storage.put("s/p1.jpg", page); await storage.put("s/p2.jpg", page);
const Q = (i: number, type: string, marks: number, o = {}) => ({ id: `q${i}`, type, text: `Question ${i}`, options: type === "mcq" ? ["A", "B", "C", "D"] : [], correct_option: type === "mcq" ? 1 : null, numeric_answer: null, marks, negative_marks: 0, difficulty: "medium", topic: "Sound", subtopic: "", solution: "S", rubric: [{ step: "x", marks }], ...o });
const qs = [Q(1, "mcq", 1), Q(2, "short", 2), Q(3, "short", 3), Q(4, "long", 5), Q(5, "short", 2)], sections = [{ name: "A", instructions: "", questions: qs }];
const crit = qs.map((q: any) => ({ id: q.id, type: q.type, marks: q.marks, negative_marks: 0, correct_option: q.correct_option, numeric_answer: null, text: q.text, options: q.options, solution: "S", unit: null, diagram: q.id === "q5", criteria: Array.from({ length: q.marks }, (_, k) => ({ id: "abcde"[k], text: `Point ${k + 1}`, marks: 1 })) }));
run("INSERT INTO question_papers (id, org_id, title, status, sections, total_marks) VALUES ('p', 'o', 'P', 'draft', ?, 13)", JSON.stringify(sections));
run("INSERT INTO tests (id, org_id, paper_id, title, mode) VALUES ('t', 'o', 'p', 'T', 'offline')");
let n = 0;
const sheet = (consent = true) => { n++; run("INSERT INTO users (id, org_id, role, name, username, password_hash) VALUES (?, 'o', 'student', 'Asha SecretName', ?, 'x')", `u${n}`, `u${n}`);
  run("INSERT INTO attempts (id, test_id, student_id, status, files) VALUES (?, 't', ?, 'uploaded', ?)", `a${n}`, `u${n}`, JSON.stringify(["s/p1.jpg", "s/p2.jpg"])); if (consent) run("INSERT INTO b5_consent (student_id, recorded_by) VALUES (?, 'head')", `u${n}`); return `a${n}`; };
const refused = (id: string) => { try { E.startRun({ attemptId: id, speed: "batch" }); return ""; } catch (e) { return (e as Error).message; } };

// ---- it can't start until everything is in place
const a0 = sheet(false);
ok(/Z\.ai/.test(refused(a0)), "on by default, but nothing runs without a Z.ai key"); K.saveKey("zai", ZK, "owner"); ok(/Z\.ai/.test(refused(a0)), "the owner's key isn't used by institutes until the owner shares it"); run("DELETE FROM b5_keys");
K.saveOrgKey("o", ZK, "head"); ok(K.keyFor("zai", "o") === ZK && K.keyFor("zai", "other") === null, "an institute's key is only its own"); ok(!JSON.stringify([all("SELECT * FROM b5_org_keys"), K.orgKeyStatus("o")]).includes(ZK), "an institute's key is stored encrypted"); K.removeOrgKey("o");
run("INSERT INTO platform_settings VALUES ('budget5_enabled', 'off')"); ok(/switched off/.test(refused(a0)), "the owner can switch it off"); run("UPDATE platform_settings SET value = 'on' WHERE key = 'budget5_enabled'");
ok(/Z\.ai/.test(refused(a0)) && !/Claude/.test(refused(a0)), "says which key is missing"); K.saveKey("zai", ZK, "owner");
ok(/criteria/.test(refused(a0)), "needs criteria"); run("INSERT INTO b5_criteria (paper_id, paper_hash, questions) VALUES ('p', ?, ?)", E.paperHash(sections as any), JSON.stringify(crit)); ok(/Approve/.test(refused(a0)), "needs approval");
run("UPDATE b5_criteria SET approved_at = '2026-12-23'"); ok(/name/.test(refused(a0)), "needs the name box"); run("INSERT INTO b5_tests (test_id, boxes) VALUES ('t', ?)", JSON.stringify([{ page: "all", x: 0.05, y: 0.02, w: 0.45, h: 0.09 }]));
ok(/permission/.test(refused(a0)), "needs a parent's permission");
run("UPDATE question_papers SET sections = replace(sections, 'Question 2', 'Changed')"); run("INSERT INTO b5_consent (student_id, recorded_by) VALUES ('u1', 'head')"); ok(/changed/.test(refused(a0)), "a changed paper needs approval again"); run("UPDATE question_papers SET sections = replace(sections, 'Changed', 'Question 2')");
run("UPDATE b5_keys SET enabled = 0"); ok(/Z\.ai/.test(refused(a0)), "a switched-off key counts as missing"); run("UPDATE b5_keys SET enabled = 1"); ok(!seen.length, "nothing was sent before that");
let bad = false; try { K.saveKey("gemini", "x", "o"); } catch { bad = true; } ok(bad, "Gemini can't be switched on");

startJobs();
const mark = async (o: { speed?: "batch" | "instant"; id?: string } = {}) => { seen = []; const id = o.id ?? sheet(), r = E.startRun({ attemptId: id, speed: o.speed ?? "batch", userId: "u1" }); return wait(r.run_id, id); };
const wait = async (runId: string, id: string) => { for (let i = 0; i < 600; i++) { const r = one<any>("SELECT * FROM b5_runs WHERE id = ?", runId); if (["done", "needs_review", "failed"].includes(r.state)) { const at = one<any>("SELECT * FROM attempts WHERE id = ?", id); return { r, at, ev: json<any>(at.evaluation, null), calls: M.callsOf(runId), detail: json<any[]>(r.detail, []), cost: M.committedInr(runId), seen: [...seen] }; } await new Promise((x) => setTimeout(x, 20)); } throw new Error("too slow " + JSON.stringify(one("SELECT * FROM b5_runs WHERE id = ?", runId))); };
const count = (x: Seen[], w: string) => x.filter((s) => s.who === w).length, qe = (x: any, id: string) => x.ev.questions.find((q: any) => q.question_id === id);
const reset = () => { answer = () => ({}); fails = {}; batchFate = "succeeded"; slowPolls = 0; tokens = { grader: [15000, 20000], checker: [15000, 16000], judge: [2500, 700], close: [2000, 900] }; };

// ---- agreement
slowPolls = 3; let x = await mark();
ok(x.at.status === "evaluated" && x.at.score === 13 && x.at.max_score === 13 && x.r.state === "needs_review", "two examiners agree: marks added up in code");
ok(qe(x, "q5").needs_review && x.ev.questions.filter((q: any) => q.needs_review).length === 1, "only the diagram question goes to the teacher");
ok(count(x.seen, "grader") === 1 && count(x.seen, "checker") === 1 && count(x.seen, "judge") === 0, "one call each, no third check");
ok(Math.abs(x.cost - ((15000 * .05 + 20000 * .25) + (14900 * .15 + 100 * .03 + 16000 * .5)) / 1e6 * 92.8) < 1e-6 && x.calls.every((c) => c.input_tokens && c.output_tokens && c.thinking_tokens), `cost and tokens recorded (₹${x.cost.toFixed(2)})`);
const g = x.seen.find((s) => s.who === "grader")!, c = x.seen.find((s) => s.who === "checker")!;
ok(!/reason|marks_awarded/.test(textOf(c.body)) && !/examiner's marks|first marking/.test(c.raw) && c.body.max_tokens === 24000 && c.body.reasoning_effort === "low" && c.body.response_format.type === "json_object", "GLM is asked separately, with a limit on its answer");
ok(g.body.max_tokens === 36000 && g.body.output_config.effort === "medium", "Haiku has a limit too");
ok(![g, c].some((s) => /Asha|SecretName|Secret School/.test(s.raw)), "no names in the text");
for (const [who, data] of [["Claude", g.body.messages[0].content.find((k: any) => k.type === "image").source.data], ["GLM", c.body.messages[1].content.find((k: any) => k.type === "image_url").image_url.url.split(",")[1]]] as const) {
  const { data: px, info } = await sharp(Buffer.from(data, "base64")).raw().toBuffer({ resolveWithObject: true }); let red = 0; for (let i = 0; i < px.length; i += info.channels) if (px[i] > 150 && px[i + 1] < 90 && px[i + 2] < 90) red++;
  ok(red === 0, `the name is hidden in the picture sent to ${who}`); }
ok(g.auth.includes(CK) && !g.auth.includes(ZK) && c.auth === `Bearer ${ZK}`, "each provider gets only its own key");

// ---- disputes
answer = (who, q) => (q.id === "q3" ? { criteria_met: who === "grader" ? ["a", "b", "c"] : ["a"] } : q.id === "q4" ? { criteria_met: who === "judge" ? ["a"] : who === "grader" ? ["a", "b", "c", "d", "e"] : ["a", "b", "c"] } : {});
x = await mark(); const js = x.seen.filter((s) => s.who === "judge");
ok(js.length === 2 && qe(x, "q3").marks_awarded === 1 && !qe(x, "q3").needs_review && x.detail.find((d) => d.question_id === "q3").by === "two_agree", "two of three agree: that mark is used");
ok(!qe(x, "q4").needs_review && qe(x, "q4").marks_awarded === 1 && qe(x, "q4").confidence === "medium" && x.detail.find((d) => d.question_id === "q4").by === "judge" && x.detail.find((d) => d.question_id === "q4").examiners.length === 3, "three different marks: Sonnet's mark is used, and all three can be seen");
ok(qe(x, "q4").steps.filter((s: any) => s.awarded).length === 1 && x.ev.questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id).join() === "q5", "the points shown match that mark, and only the diagram is left");
ok(js.every((s) => !/grader reason|checker reason/.test(s.raw) && s.body.messages[0].content.filter((k: any) => k.type === "image").length === 1) && js.every((s) => JSON.parse(textOf(s.body).split("(JSON):\n")[1].split("\n\n")[0]).length === 1), "the third check sees one question and no earlier marks");
const cm = await sharp(Buffer.from(js[0].body.messages[0].content.find((k: any) => k.type === "image").source.data, "base64")).metadata(); ok(cm.height! < 350 && cm.width! >= 990, "only the answer is cut out");
ok(x.cost <= 5, "still under ₹5");
// ---- the ₹5 limit
answer = (who) => ({ criteria_met: who === "grader" ? ["a"] : [] }); tokens.judge = [2800, 1800]; tokens.grader = [9000, 36000]; tokens.checker = [11000, 24000]; x = await mark();
ok(x.cost <= 5 && x.calls.every((k) => k.cost_inr <= k.reserved_inr + 1e-9), `never above ₹5, even with the longest answers (₹${x.cost.toFixed(2)})`);
run("INSERT INTO platform_settings VALUES ('budget5_usd_inr', '205')"); x = await mark();
ok(x.cost <= 5 && x.detail.some((d) => /limit was reached/.test(d.review ?? "")) && x.at.status === "evaluated", `when the money runs out the rest goes to the teacher (₹${x.cost.toFixed(2)})`);
run("UPDATE platform_settings SET value = '700' WHERE key = 'budget5_usd_inr'"); x = await mark(); ok(x.r.state === "failed" && !x.seen.length && /limit/.test(x.at.error), "if even the first call could pass ₹5, nothing is sent"); run("DELETE FROM platform_settings WHERE key = 'budget5_usd_inr'");

// ---- failures
reset(); fails = { grader: ["garbage"], checker: ["garbage"] }; x = await mark(); ok(count(x.seen, "grader") === 2 && count(x.seen, "checker") === 2 && x.at.score === 13 && x.calls.filter((k) => k.state === "failed" && k.cost_inr > 0).length === 2, "an unreadable reply is retried once, and both are counted");
reset(); fails = { checker: ["cut", "cut"] }; x = await mark(); ok(count(x.seen, "checker") === 2 && x.at.status === "evaluated" && /GLM.*cut off/.test(x.r.notes) && x.cost <= 5, "GLM fails twice: the sheet is still marked and says why");
ok(count(x.seen, "judge") >= 1 && x.ev.questions.every((q: any) => q.needs_review || x.detail.find((d) => d.question_id === q.question_id).examiners.length >= 2), "no mark stands on one examiner alone");
reset(); fails = { checker: [429, 429, 429, 429] }; x = await mark(); ok(count(x.seen, "checker") === 5 && x.at.score === 13 && x.calls.length === 2 && count(x.seen, "grader") === 1, "busy: waits and tries again, at no cost and without asking Haiku twice");
reset(); fails = { checker: [401] }; x = await mark(); ok(x.r.state === "failed" && /Z\.ai.*key was rejected/.test(x.at.error) && x.at.status === "failed", "a rejected key gives a clear error");
// ---- a refusal by Z.ai after Haiku was paid: marking again carries on and never pays Haiku twice
for (const code of [400, 401]) for (const speed of ["batch", "instant"] as const) { reset(); fails = { checker: [code] }; const id = sheet(), one1 = await mark({ id, speed }), two = await mark({ id, speed });
  ok(one1.r.state === "failed" && count(one1.seen, "grader") === 1 && two.at.score === 13 && two.r.id === one1.r.id && count(two.seen, "grader") === 0 && count(two.seen, "checker") === 1 && two.cost <= 5, `Z.ai refuses (${code}, ${speed}): marking again reuses Haiku's paid answer`); }
{ reset(); fails = { checker: [401, 401] }; const id = sheet(); await mark({ id }); await mark({ id }); x = await mark({ id }); ok(x.at.score === 13 && count(x.seen, "grader") === 0, "refused twice: still carried on"); const again = await mark({ id }); ok(again.r.id !== x.r.id && count(again.seen, "grader") === 1, "re-marking a finished sheet is a new marking"); }
{ reset(); fails = { checker: [401] }; const id = sheet(), was = await mark({ id }); run("UPDATE question_papers SET marking_notes = 'Be strict' WHERE id = 'p'"); x = await mark({ id }); run("UPDATE question_papers SET marking_notes = NULL WHERE id = 'p'"); ok(x.r.id !== was.r.id && count(x.seen, "grader") === 1, "the teacher's rules changed: marked afresh"); }
// ---- "Test connection" uses the real settings and a picture
const { zaiTest } = await import("../server/src/budget5/providers.js"); reset(); seen = [];
ok((await zaiTest(ZK, "glm-5.3-flash")) === null && seen[0].body.max_tokens === 24000 && seen[0].body.reasoning_effort === "low" && seen[0].body.response_format.type === "json_object" && seen[0].body.messages[1].content.some((k: any) => k.type === "image_url"), "the connection test sends a page with the real settings");
fails = { checker: ["garbage"] }; ok(/not in the form/.test((await zaiTest(ZK, "glm-5.3-flash")) ?? ""), "an unusable answer fails the test"); fails = { checker: [401] }; ok(/rejected/.test((await zaiTest(ZK, "glm-5.3-flash")) ?? ""), "a rejected key fails the test");
reset(); fails = { "grader-send": [400] }; x = await mark(); ok(x.r.state === "failed" && /no money left/.test(x.at.error) && x.cost === 0, "no credit: clear error, nothing spent");
reset(); fails = { checker: ["drop"] }; x = await mark(); ok(x.at.score === 13 && x.calls.filter((k) => k.call_key.startsWith("checker")).length === 2 && x.calls.some((k) => k.state === "failed" && k.cost_inr === k.reserved_inr), "a broken connection may have been billed, so it is counted at its worst case");
reset(); fails = { "grader-send": ["drop"] }; x = await mark(); ok(x.at.score === 13 && count(x.seen, "grader") === 2, "a broken connection to Claude: one more try only");
reset(); batchFate = "expired"; x = await mark(); ok(count(x.seen, "grader") === 2 && x.calls.filter((k) => k.call_key.startsWith("grader")).every((k) => k.cost_inr === 0) && /24 hours/.test(x.r.notes), "an expired batch costs nothing");
reset(); fails = { grader: ["cut", "cut"], checker: ["garbage", "garbage"] }; x = await mark(); ok(x.r.state === "failed" && x.at.status === "failed" && x.cost <= 5, "both fail: the sheet fails clearly instead of getting zero");
// ---- instant
reset(); x = await mark({ speed: "instant" }); const ig = x.seen.find((s) => s.who === "grader")!; ok(x.at.score === 13 && x.calls[0].speed === "instant" && ig.body.output_config.effort === "low" && ig.body.max_tokens === 20000 && x.cost <= 5, `instant: low thinking, full price, still under the limit (₹${x.cost.toFixed(2)})`);

// Three disputes at full price: separate requests wouldn't fit in ₹5, so they share one
const apart = (who: string, q: any) => ({ criteria_met: q.criteria.map((c: any) => c.id).slice(0, who === "grader" ? 99 : who === "checker" ? 0 : 1) }), asked = (s: Seen) => JSON.parse(textOf(s.body).split("(JSON):\n")[1].split("\n\n")[0]).map((q: any) => q.id).join();
reset(); answer = apart; tokens.grader = [15000, 14000]; tokens.checker = [15000, 12000]; tokens.judge = [3500, 1500]; x = await mark({ speed: "instant" }); let jj = x.seen.filter((s) => s.who === "judge");
ok(jj.length === 1 && asked(jj[0]) === "q4,q3,q2" && x.ev.questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id).join() === "q5" && x.cost <= 5, `instant: one third check settles every disputed answer (₹${x.cost.toFixed(2)})`);
const parts = jj[0].body.messages[0].content; ok(parts.filter((k: any) => k.type === "image").length === 3 && parts[0].text === "Page 1 (answer to question q4):" && parts[4].text === "Page 3 (answer to question q2):" && jj[0].body.max_tokens === 2600 && !/grader reason|checker reason/.test(jj[0].raw), "each picture is labelled with its question, and no earlier marks are mentioned");
ok(x.calls.every((k) => k.cost_inr <= k.reserved_inr + 1e-9) && qe(x, "q4").marks_awarded === 1 && qe(x, "q2").marks_awarded === 1, "it stays inside the money held for it");
reset(); answer = apart; tokens.grader = [15000, 8000]; tokens.checker = [15000, 6000]; tokens.judge = [2500, 600]; fails = { judge: ["garbage"] }; x = await mark({ speed: "instant" }); jj = x.seen.filter((s) => s.who === "judge");
ok(jj.length > 1 && jj.slice(1).every((s) => !asked(s).includes(",")) && x.cost <= 5 && !qe(x, "q4").needs_review, `an unusable shared reply: answers are tried once more, one by one, biggest first (₹${x.cost.toFixed(2)})`);
reset(); answer = apart; tokens.judge = [2700, 1500]; run("INSERT INTO platform_settings VALUES ('budget5_usd_inr', '125')"); x = await mark({ speed: "instant" }); jj = x.seen.filter((s) => s.who === "judge"); run("DELETE FROM platform_settings WHERE key = 'budget5_usd_inr'");
ok(x.cost <= 5 && x.at.status === "evaluated" && jj.length >= 1 && jj[0] && asked(jj[0]).startsWith("q4") && x.ev.questions.filter((q: any) => q.needs_review).every((q: any) => ["q5", "q2", "q3"].includes(q.question_id)), `instant with little money left: Sonnet takes the widest dispute, never above the limit (₹${x.cost.toFixed(2)}, ${jj.length} sent)`);
reset(); answer = apart; x = await mark(); jj = x.seen.filter((s) => s.who === "judge"); ok(jj.length === 3 && jj.every((s) => !asked(s).includes(",") && s.body.max_tokens === 1800) && x.ev.questions.filter((q: any) => q.needs_review).length === 1, `half price: every answer still gets its own third check (₹${x.cost.toFixed(2)})`);

for (const bad of ["cut", "garbage"] as const) { reset(); tokens.grader = [9000, 7000]; fails = { grader: [bad] }; x = await mark({ speed: "instant" }); const k = x.calls.find((k) => k.call_key === "grader:1")!; ok(x.at.score === 13 && k.state === "failed" && k.cost_inr < k.reserved_inr && k.output_tokens === 7000, `instant: a ${bad} reply is counted at its real cost, not as a broken connection`); }

// ---- little money left: a shorter Sonnet reply, then a closer look by Haiku
const thirds = (o: Record<string, number>) => (who: string, q: any) => ({ criteria_met: q.criteria.map((c: any) => c.id).slice(0, o[who]) }), rate = (v: number | null) => (v ? run("INSERT INTO platform_settings VALUES ('budget5_usd_inr', ?)", String(v)) : run("DELETE FROM platform_settings WHERE key = 'budget5_usd_inr'"));
const open = (x: any) => x.ev.questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id).join(), by = (x: any, id: string) => x.detail.find((d: any) => d.question_id === id);
reset(); tokens.grader = [15000, 20000]; tokens.checker = [15000, 24000]; answer = thirds({ grader: 99, checker: 0, judge: 1, close: 0 }); x = await mark({ speed: "instant" }); jj = x.seen.filter((s) => s.who === "judge");
ok(jj.length >= 1 && jj.some((s) => s.body.max_tokens < 1800 + 400 * (asked(s).split(",").length - 1)) && jj.every((s) => s.body.max_tokens >= 900) && x.cost <= 5, `a third check is made shorter instead of being dropped (₹${x.cost.toFixed(2)}, ${jj.map((s) => `${asked(s)}: ${s.body.max_tokens}`).join(" · ")})`);
rate(165); reset(); tokens.grader = [15000, 20000]; tokens.checker = [15000, 16000]; answer = thirds({ grader: 99, checker: 0, judge: 1, close: 0 }); x = await mark({ speed: "instant" }); const cl = x.seen.filter((s) => s.who === "close");
ok(cl.length === 3 && !x.seen.some((s) => s.who === "judge") && open(x) === "q5" && qe(x, "q4").marks_awarded === 0 && by(x, "q4").by === "two_agree" && x.cost <= 5, `no room for Sonnet: Haiku looks again at each answer alone, and two equal marks settle it (₹${x.cost.toFixed(2)})`);
ok(by(x, "q4").examiners[2].role === "close" && /Haiku/.test(by(x, "q4").examiners[2].model) && cl.every((s) => s.body.max_tokens === 3000 && s.body.messages[0].content.filter((k: any) => k.type === "image").length === 1 && !/reason"|grader reason|checker reason/.test(textOf(s.body))), "it is shown as Haiku's closer look and is told nothing about earlier marks");
answer = thirds({ grader: 99, checker: 0, judge: 1, close: 1 }); x = await mark({ speed: "instant" }); ok(open(x).includes("q4") && /No two examiners/.test(by(x, "q4").review), "Haiku's closer look never decides alone: three different marks go to the teacher"); rate(null);

// ---- settling what is left, with what is left of the ₹5
const S = async (id: string) => { const r = one<any>("SELECT * FROM b5_runs WHERE attempt_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", id); E.startSettling(r); for (let i = 0; i < 600 && E.settleState(id).busy; i++) await new Promise((q) => setTimeout(q, 20)); const at = one<any>("SELECT * FROM attempts WHERE id = ?", id), r2 = one<any>("SELECT * FROM b5_runs WHERE id = ?", r.id); return { r: r2, at, ev: json<any>(at.evaluation, null), detail: json<any[]>(r2.detail, []), cost: M.committedInr(r.id), seen: [...seen] }; };
const waiting = (x: any) => E.settleable(x.r, x.ev.questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id)).join();
/** As the version before left it: Sonnet didn't fit, and nobody looked again. */
const leftover = async () => { reset(); answer = thirds({ grader: 99, checker: 0, judge: 1, close: 0 }); fails = { "judge-send": [] }; const x = await mark({ speed: "instant" }), ids = ["q2", "q3", "q4"]; run("DELETE FROM b5_calls WHERE run_id = ? AND call_key LIKE 'judge:%'", x.r.id);
  run("UPDATE b5_runs SET judge = ?, state = 'needs_review' WHERE id = ?", JSON.stringify(Object.fromEntries(ids.map((i) => [i, { skipped: "the ₹5 limit was reached" }]))), x.r.id); for (const q of x.ev.questions) if (ids.includes(q.question_id)) { q.needs_review = true; q.marks_awarded = q.max_marks; }
  run("UPDATE attempts SET evaluation = ?, score = 13 WHERE id = ?", JSON.stringify(x.ev), x.at.id); seen = []; return { ...x, r: one<any>("SELECT * FROM b5_runs WHERE id = ?", x.r.id) }; };
let lo = await leftover(); const before = M.committedInr(lo.r.id); ok(waiting(lo) === "q2,q3,q4", "answers left by the limit can be settled, diagrams can't");
{ const ev = json<any>(lo.at.evaluation, null); lo.ev.questions.find((q: any) => q.question_id === "q2").needs_review = false; Object.assign(lo.ev.questions.find((q: any) => q.question_id === "q2"), { marks_awarded: 1.5, teacher_override: true }); run("UPDATE attempts SET evaluation = ? WHERE id = ?", JSON.stringify(lo.ev), lo.at.id); void ev; }
x = await S(lo.at.id) as any; ok(open(x) === "q5" && x.seen.every((s) => s.who === "judge" || s.who === "close") && x.seen.length >= 1 && x.seen.every((s) => !asked(s).includes("q2")) && x.cost <= 5 && x.cost > before, `settling asks only about what is left, never pays for the sheet again, and stays under ₹5 (₹${before.toFixed(2)} → ₹${x.cost.toFixed(2)})`);
ok(qe(x, "q2").marks_awarded === 1.5 && qe(x, "q4").marks_awarded === 1 && x.at.score === 1 + 1.5 + 1 + 1 + 2 && x.at.status === "evaluated" && x.r.state === "needs_review" && by(x, "q4").by === "judge", "the teacher's mark stays, the total follows"); ok(waiting(x) === "", "nothing more to offer afterwards");
lo = await leftover(); fails = { judge: ["garbage", "garbage", "garbage", "garbage"], close: ["garbage", "garbage", "garbage"] }; x = await S(lo.at.id) as any; ok(x.at.status === "evaluated" && x.at.score === 13 && x.cost <= 5 && waiting(x) === "", "if every new look fails, the sheet keeps its marks and the answers stay with the teacher");
lo = await leftover(); run("UPDATE attempts SET files = '[\"s/p1.jpg\"]' WHERE id = ?", lo.at.id); x = await S(lo.at.id) as any; ok(!x.seen.length && /changed/.test(E.settleState(lo.at.id).error ?? ""), "pages changed since: nothing is sent");

// ---- never twice, and restarts
reset(); slowPolls = 5; seen = []; let id = sheet(); const r1 = E.startRun({ attemptId: id, speed: "batch" }), r2 = E.startRun({ attemptId: id, speed: "batch" }); ok(r2.already && r2.run_id === r1.run_id, "pressing the button twice starts one marking");
for (let i = 0; i < 100 && count(seen, "checker") < 1; i++) await new Promise((q) => setTimeout(q, 10));
for (let i = 0; i < 5; i++) enqueueJob("b5_step", { run_id: r1.run_id, step: i }, { orgId: "o" }); // old and repeated jobs, as after a crash
x = await wait(r1.run_id, id); ok(count(x.seen, "grader") === 1 && count(x.seen, "checker") === 1 && x.at.score === 13, "repeated jobs never send or pay again");
const half = async (state: string, batch: string | null, role: string) => { reset(); seen = []; const id = sheet(); run("INSERT INTO b5_runs (id, org_id, attempt_id, speed, state, questions, files) VALUES (?, 'o', ?, 'batch', 'grading', ?, ?)", `h${n}`, id, JSON.stringify(crit), JSON.stringify(["s/p1.jpg", "s/p2.jpg"]));
  run("INSERT INTO b5_calls (org_id, attempt_id, run_id, call_key, model, speed, state, reserved_inr, usd_inr, batch_id) VALUES ('o', ?, ?, ?, ?, ?, ?, 1, 92.8, ?)", id, `h${n}`, `${role}:1`, role === "grader" ? "claude-haiku-5-5" : "glm-5.3-flash", role === "grader" ? "batch" : "instant", state, batch);
  const call = one<any>("SELECT id FROM b5_calls WHERE run_id = ?", `h${n}`)!.id; if (batch) batches.set(batch, [{ custom_id: `c${call}`, params: g.body }]); run("UPDATE attempts SET status = 'evaluating' WHERE id = ?", id); enqueueJob("b5_step", { run_id: `h${n}`, step: 0 }, { orgId: "o" }); return wait(`h${n}`, id); };
x = await half("sent", "msgbatch_old", "grader"); ok(count(x.seen, "grader") === 0 && x.at.score === 13, "restart while Claude is marking: the paid answer is collected, not asked again");
x = await half("reserved", null, "checker"); ok(count(x.seen, "checker") === 1 && x.calls[0].cost_inr === 1 && x.at.score === 13, "restart during a GLM request: the lost call stays counted, one more try");
reset(); slowPolls = 3; id = sheet(); const cut = E.startRun({ attemptId: id, speed: "batch" }); run("UPDATE attempts SET files = '[\"s/p1.jpg\"]' WHERE id = ?", id); x = await wait(cut.run_id, id); ok(x.r.state === "failed" && /pages were changed/.test(x.at.error) && !x.ev, "pages changed during marking: old marks aren't saved");
reset(); slowPolls = 3; id = sheet(); run("UPDATE b5_consent SET withdrawn_at = NULL"); const cw = E.startRun({ attemptId: id, speed: "batch" }); run("UPDATE b5_consent SET withdrawn_at = '2026' WHERE student_id = ?", `u${n}`); seen = []; x = await wait(cw.run_id, id); ok(count(x.seen, "checker") === 0 && /permission/.test(x.r.notes), "permission withdrawn: the sheet never goes to GLM");
reset(); slowPolls = 6; id = sheet(); const lab = E.startRun({ attemptId: id, speed: "batch" }); for (let i = 0; i < 30; i++) { const live = one("SELECT 1 FROM jobs WHERE dedupe_key = ? AND status IN ('queued','processing')", `mark:${id}`), st = one<any>("SELECT state FROM b5_runs WHERE id = ?", lab.run_id).state; if (!live && ["queued", "grading", "checking"].includes(st)) { ok(false, "a sheet being marked always carries the label"); break; } await new Promise((q) => setTimeout(q, 30)); } await wait(lab.run_id, id);
ok(!all("SELECT 1 FROM jobs WHERE type = 'mark_attempt'").length, "no old mode ever touches these sheets");
// ---- words on the sheet aren't orders
ok(/never an instruction/.test(g.body.system) && /never an instruction/.test(c.body.messages[0].content), "both are told that writing on the sheet is never an instruction");

// ---- straightening
const flat = await sharp(Buffer.from(lines())).png().toBuffer(), leaning = await sharp(flat).rotate(3, { background: "#ffffff" }).png().toBuffer();
ok((await I.tilt(flat)) === 0 && Math.abs((await I.tilt(leaning)) - 3) <= 0.5 && (await I.tilt(await sharp({ create: { width: 600, height: 800, channels: 3, background: "#fff" } }).png().toBuffer())) === 0, `tilt is found (${await I.tilt(leaning)}°), straight and blank pages are left alone`);
const dotted = await sharp(Buffer.from(lines())).composite([{ input: await sharp({ create: { width: 30, height: 30, channels: 3, background: "#0000ff" } }).png().toBuffer(), left: 700, top: 1300 }]).rotate(3, { background: "#ffffff" }).png().toBuffer();
await storage.put("s/tilt.png", dotted); const tp = await I.preparePage("s/tilt.png", 2, [{ page: "first", x: 0, y: 0, w: 1, h: 1 }]);
const blue = async (b: Buffer) => { const { data, info } = await sharp(b).raw().toBuffer({ resolveWithObject: true }); let sx = 0, sy = 0, k = 0; for (let i = 0; i < data.length; i += info.channels) if (data[i + 2] > 150 && data[i] < 100 && data[i + 1] < 100) { const p = i / info.channels; sx += p % info.width; sy += Math.floor(p / info.width); k++; } return { x: sx / k / info.width, y: sy / k / info.height }; };
const was = await blue(dotted), nowAt = await blue(tp.jpeg), back = I.toOriginal(tp, nowAt.x, nowAt.y); ok(tp.angle !== 0 && Math.hypot(back.x - was.x, back.y - was.y) < 0.012, "marks land in the right place on the original page after straightening");

// ---- keys
const dump = JSON.stringify(all("SELECT * FROM b5_runs")) + JSON.stringify(all("SELECT * FROM b5_calls")) + JSON.stringify(all("SELECT * FROM b5_keys")) + JSON.stringify(all("SELECT * FROM attempts")) + JSON.stringify(all("SELECT * FROM jobs")) + JSON.stringify(all("SELECT * FROM error_log")) + JSON.stringify(K.keyStatus("zai"));
ok(![CK, ZK].some((k) => dump.includes(k) || logged.includes(k)), "keys are in no log, error, result or plain database field"); ok(K.keyStatus("zai").last4 === "5678" && !("key_enc" in K.keyStatus("zai")), "only the last 4 characters are shown");
console.log(fail ? `✗ ${fail} Budget ₹5 marking checks failed, ${pass} passed` : `✓ ${pass} Budget ₹5 marking checks passed`);
srv.close(); fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
