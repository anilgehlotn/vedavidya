// Budget ₹5 rules without any AI: prices by date, the ₹5 limit, never paying twice, adding up marks, reading replies,
// sums and units checked in code, and dispute rules.
// Usage: cd server && npx tsx ../scripts/unit-budget5.mts   (uses a throwaway database)
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vv-b5-")); process.env.LOG_QUIET = "1";
const { run, one, db } = await import("../server/src/db.js");
const M = await import("../server/src/budget5/money.js"), R = await import("../server/src/budget5/rules.js"), C = await import("../server/src/budget5/config.js");
type Q = import("../server/src/budget5/rules.js").B5Question; type Rd = import("../server/src/budget5/rules.js").Read;
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

// ---- prices
ok(close(M.usd("claude-haiku-5-5", "batch", { input: 20000, output: 21000, thinking: 9000, cached: 0 }), 0.00625), "Haiku batch cost (thinking is inside output, not added again)");
ok(close(M.usd("claude-haiku-5-5", "batch", { input: 100001, output: 0, thinking: 0, cached: 0 }), 100001 * 0.25 / 1e6), "Haiku's higher price for long requests");
ok(close(M.usd("glm-5.3-flash", "instant", { input: 1000, output: 0, thinking: 0, cached: 400 }), (600 * 0.15 + 400 * 0.03) / 1e6), "cached input is cheaper");
C.MODELS["test-dated"] = { provider: "gemini", label: "t", batch: true, imageInput: true, prices: [{ from: "2026-01-01", speed: "batch", in: 0.375, out: 1.875, cachedIn: 0 }, { from: "2027-01-01", speed: "batch", in: 0.75, out: 3.75, cachedIn: 0 }] };
ok(M.priceOn("test-dated", "batch", new Date("2026-12-31T23:59:59Z")).in === 0.375 && M.priceOn("test-dated", "batch", new Date("2027-01-01T00:00:00Z")).in === 0.75, "prices change by date");
let threw = false; try { M.priceOn("glm-5.3-flash", "batch"); } catch { threw = true; } ok(threw, "no made-up batch price for GLM");
ok(M.usdInr() === 92.8, "rate defaults to 92.8");
run("INSERT INTO platform_settings (key, value) VALUES ('budget5_usd_inr', '100')"); ok(M.usdInr() === 100, "rate comes from settings");
run("UPDATE platform_settings SET value = 'abc' WHERE key = 'budget5_usd_inr'"); ok(M.usdInr() === 92.8, "a bad rate is ignored");

// ---- the ₹5 limit
run("INSERT INTO orgs (id, name) VALUES ('o', 'o')");
db.exec("PRAGMA foreign_keys = OFF"); // calls need no real test and student here
const plan = (runId: string, key: string, model: string, speed: "batch" | "instant", maxInput: number, maxOutput: number) => ({ orgId: "o", attemptId: "a", runId, key, model, speed, maxInput, maxOutput });
const g = M.reserve(plan("r1", "grader:1", "claude-haiku-5-5", "batch", 30000, 36000)); ok(g.ok, "first call fits");
ok((M.reserve(plan("r1", "grader:1", "claude-haiku-5-5", "batch", 30000, 36000)) as any).why === "already_made", "the same call is never made twice");
const held = M.committedInr("r1"); ok(close(held, (30000 * .05 + 36000 * .25) / 1e6 * 92.8), "worst case is held");
if (g.ok) { M.markSent(g.id, "b1"); M.settle(g.id, { input: 20000, output: 21000, thinking: 9000, cached: 0 }); const c = M.committedInr("r1"); M.settle(g.id, { input: 9e6, output: 9e6, thinking: 0, cached: 0 }); ok(c < held && close(M.committedInr("r1"), c), "the real cost replaces it, once"); }
ok(M.callsOf("r1")[0].thinking_tokens === 9000 && M.callsOf("r1")[0].batch_id === "b1", "tokens and batch are recorded");
let n = 0; while (M.reserve(plan("r1", `judge:q${n}:1`, "claude-sonnet-5-6", "batch", 3000, 1800)).ok) n++;
ok(n >= 3 && M.committedInr("r1") <= 5 && M.committedInr("r1") + M.worstCaseInr("claude-sonnet-5-6", "batch", 3000, 1800) > 5, `third checks stop at the limit (${n} fitted, ₹${M.committedInr("r1").toFixed(2)})`);
ok((M.reserve(plan("r2", "x", "claude-sonnet-5-6", "instant", 20000, 21000)) as any).why === "over_limit", "one call that could pass ₹5 is refused");
ok((M.reserve(plan("r2", "nan", "claude-haiku-5-5", "batch", NaN, 100)) as any).why === "over_limit", "an unknown size is refused");
const d = M.reserve(plan("r3", "checker:1", "glm-5.3-flash", "instant", 30000, 24000)); if (d.ok) M.markSent(d.id);
ok(M.committedInr("r3") > 1.5, "a call cut off by a crash stays counted");
if (d.ok) M.release(d.id, "refused"); ok(M.committedInr("r3") === 0, "a refused call costs nothing");
const sure = (["grader", "checker"] as const).reduce((t, role) => { const m = C.SETUP[role]; return t + M.worstCaseInr(m, C.MODELS[m].batch ? "batch" : "instant", 25000, C.LIMITS[m][role]!.maxOutput); }, 0);
ok(sure < 3, `worst case for both examiners leaves money for third checks (₹${sure.toFixed(2)})`);

// ---- marks
const q = (o: Partial<Q> = {}): Q => ({ id: "q1", type: "short", marks: 3, negative_marks: 0, diagram: false, correct_option: null, numeric_answer: null, unit: null, criteria: [{ id: "a", text: "Formula", marks: 1 }, { id: "b", text: "Working", marks: 1 }, { id: "c", text: "Answer", marks: 0.5 }, { id: "d", text: "Unit", marks: 0.5 }], ...o });
const r = (met: string[], o: Partial<Rd> = {}): Rd => ({ question_id: "q1", page: 1, end_page: 1, mistake: "none", status: "answered", quote: "", criteria_met: met, final_answer: null, option: null, top: 0.1, bottom: 0.2, reason: "", feedback: "", ...o });
ok(R.marksFor(q(), r(["a", "c"])) === 1.5 && R.marksFor(q(), r(["a", "b", "c", "d"])) === 3 && R.marksFor(q(), r([])) === 0, "marks are added from the criteria");
const mcq = q({ type: "mcq", marks: 1, negative_marks: 0.25, correct_option: 2, criteria: [{ id: "a", text: "Right option", marks: 1 }] });
ok(R.marksFor(mcq, r([], { option: 2 })) === 1 && R.marksFor(mcq, r(["a"], { option: 1 })) === -0.25 && R.marksFor(mcq, r(["a"], { option: null })) === 0, "the answer key decides MCQs");
ok(R.sheetTotal([1, 0.5, 2.5]) === 4 && R.sheetTotal([-1, 0.5]) === 0, "sheet total");
ok(!R.criteriaProblems(q()).length && R.criteriaProblems(q({ marks: 4 })).length === 1 && R.criteriaProblems(q({ criteria: [{ id: "a", text: "x", marks: 3 as any }] })).length === 1, "criteria must be 0.5 or 1 and add up");

ok(["(a) Show it.\nOR\n(a) State it.", "Find x. OR Find y.", "Find x.\n(or)\nFind y.", "प्रश्न\nअथवा\nदूसरा"].every(R.hasChoice) && !["Is it true or false?", "FOR all n", "ORDER these", "Find the ORIGIN"].some(R.hasChoice), "questions with a choice are noticed, an ordinary 'or' isn't");
// ---- reading replies
const good = JSON.stringify({ questions: [r(["a"])] }), parse = (t: string) => R.parseReads(t, [q()], 4);
ok(parse(good).ok && parse("```json\n" + good + "\n```").ok, "a good reply is read");
const bad = (x: any) => parse(JSON.stringify({ questions: x }));
ok(!parse("Sure! Here you go").ok && !parse("{}").ok && !parse(good.slice(0, -4)).ok, "broken replies are refused");
ok(!bad([]).ok && !bad([r([]), r([])]).ok && !bad([r([], { question_id: "q9" })]).ok, "missing, repeated and unknown questions are refused");
ok(!bad([r(["z"])]).ok && !bad([r(["a", "a"])]).ok && !bad([r([], { page: 9, end_page: 9 })]).ok && !bad([r(["a"], { status: "unanswered" })]).ok, "impossible criteria, pages and marks are refused");

// ---- checks in code
ok(R.calc("340 × 2 / 4") === 170 && R.calc("2+3*4^2") === 50 && R.calc("(1−3)×2") === -4 && R.calc("process.exit()") === null && R.calc("v*2") === null, "sums are worked out safely");
ok(R.wrongSums("v = 340 × 2 = 720 m/s").length === 1 && !R.wrongSums("v = 340 × 2 = 680 m/s").length && !R.wrongSums("22/7 = 3.14").length && !R.wrongSums("x = 5").length, "wrong sums are found, right and rounded ones are not");
const num = q({ type: "numeric", numeric_answer: 320, unit: "m/s", marks: 1, criteria: [{ id: "a", text: "320 m/s", marks: 1 }] });
ok(R.codeCheck(num, r(["a"], { final_answer: "20 m/s" })) !== null, "full marks for 20 m/s instead of 320 m/s are caught");
ok(R.codeCheck(num, r(["a"], { final_answer: "v = 320 m/s" })) === null && R.codeCheck(num, r(["a"], { final_answer: "320 ms^-1" })) === null && R.codeCheck(num, r(["a"], { final_answer: "3.2 × 10^2 m/s" })) === null, "right answers written in other ways pass");
ok(/unit/.test(R.codeCheck(num, r(["a"], { final_answer: "320" })) ?? "") && /no marks/.test(R.codeCheck(num, r([], { final_answer: "320 m/s" })) ?? ""), "a missing unit, and no marks for a right answer, are caught");

// ---- disputes
ok(R.disputeGap(1) === 0.5 && R.disputeGap(3) === 0.5 && R.disputeGap(5) === 1 && R.disputeGap(10) === 1, "dispute limits");
ok(!R.disputes(q(), r(["a"]), r(["b"])).length && R.disputes(q(), r(["a"]), r(["a", "c"])).includes("marks_differ"), "half a mark on a 3-mark question is a dispute");
const five = q({ marks: 5, criteria: [..."abcde"].map((id) => ({ id, text: id, marks: 1 as const })).slice(0, 4).concat([{ id: "e", text: "e", marks: 0.5 as any }, { id: "f", text: "f", marks: 0.5 as any }]) });
ok(!R.disputes(five, r(["a"]), r(["a", "e"])).length && R.disputes(five, r(["a"]), r(["a", "b"])).length === 1, "a 5-mark question needs a whole mark");
ok(R.disputes(q(), r([]), r([], { status: "unreadable" })).includes("unreadable") && R.disputes(q(), r([]), r([], { status: "unanswered", page: 0 })).includes("missing") && R.disputes(q(), r([], { page: 1 }), r([], { page: 4 })).includes("wrong_place") && R.disputes(q(), r([]), null)[0] === "one_reader", "unreadable, missing, misplaced and single reads are disputes");
const dec = (a: any, b: any, c: any, o = {}) => R.decide(q(o), a, b, c);
ok(dec(r(["a"]), r(["a"]), null).by === "grader", "no dispute: the main examiner's mark");
ok(dec(r(["a"]), r(["a", "b"]), r(["a", "b"])).marks === 2 && dec(r(["a"]), r(["a", "b"]), r(["a", "b"])).by === "two_agree", "two of three agree: that mark");
const third = dec(r(["a"]), r(["a", "b"]), r(["a", "c"])); ok(third.by === "judge" && third.marks === 1.5 && third.review === null, "three different marks: the third examiner decides");
ok(dec(r(["a"]), r(["a", "b"]), r([])).marks === 0 && dec(r(["a"]), null, r(["a", "b"])).by === "judge" && dec(r(["a"]), null, r(["a", "b"])).marks === 2, "it decides downwards too, and when one examiner failed");
ok(dec(r(["a"]), r(["a", "b"]), null).by === "teacher", "no third check: the teacher");
ok(dec(r(["a"]), r(["a", "b"]), r([], { status: "unreadable" })).by === "teacher" && dec(r(["a"]), r(["a", "b"]), r([], { status: "unanswered", page: 0 })).by === "teacher", "a third examiner who can't read or find the answer never gives a silent zero");
ok(R.decide(num, r(["a"], { final_answer: "20 m/s" }), r([], { final_answer: "20 m/s" }), r([], { final_answer: "320 m/s" })).by === "teacher" && R.decide(num, r(["a"], { final_answer: "20 m/s" }), r([], { status: "unreadable" }), r([], { final_answer: "20 m/s" })).marks === 0, "its mark must pass the checks in code too");
ok(dec(r(["a"]), r(["a"]), null, { diagram: true }).by === "teacher", "diagrams always go to the teacher");
const wrong = r(["a"], { final_answer: "20 m/s" }); ok(R.decide(num, wrong, wrong, wrong).by === "teacher", "three examiners agreeing on a mark the code shows is wrong: the teacher");
ok(R.decide(q(), r([], { status: "unreadable" }), r([], { status: "unreadable" }), r([], { status: "unreadable" })).by === "teacher", "unreadable to all: the teacher, never a silent zero");

console.log(fail ? `✗ ${fail} Budget ₹5 checks failed, ${pass} passed` : `✓ ${pass} Budget ₹5 checks passed`);
fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
