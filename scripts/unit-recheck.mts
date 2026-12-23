// Second-check rules: which answers are worth paying for twice, which pages are sent, and how the two markings merge.
// Usage: cd server && npx tsx ../scripts/unit-recheck.mts   (uses a throwaway database)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vv-recheck-"));
const { doubtfulQuestions, fitSecondCheck, pagesFor, mergeSecondCheck, partsFor, settleDoubts } = await import("../server/src/routes/tests.js");
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const q = (id: string, marks: number, type = "short") => ({ id, type, marks, negative_marks: 0, text: "", options: [], rubric: [], topic: "", solution: "" }) as any;
const e = (id: string, marks: number, got: number, o: any = {}) => ({ question_id: id, attempted: true, transcription: "x", steps: [], marks_awarded: got, max_marks: marks, feedback: "first", confidence: "high",
  mistake_type: "concept", mistake_note: "first note", location: { page: 3, top: 0.1, bottom: 0.3, mark_x: 0.5, mark_y: 0.3 }, annotations: [], ...o }) as any;
const ev = (...qs: any[]) => ({ questions: qs, strengths: [], gaps: [], overall_feedback: "", student_name_on_sheet: null }) as any;
const filler = [q("pad", 30)], pad = e("pad", 30, 30); // keeps the total away from the pass mark
const doubt = (qu: any, ans: any) => doubtfulQuestions(ev(ans, pad), [qu, ...filler]).includes(qu.id);

// ---- Budget mode with Sonnet deciding: only the cut-out answers are sent, and nothing is left to check
{ const at = (page: number, top: number, bottom: number) => ({ location: { page, top, bottom, mark_x: 0, mark_y: 0 } }), F = ["1.jpg", "2.jpg", "3.jpg", "4.jpg"], r = (v: any) => JSON.stringify(v.map((p: any) => [p.n, +(p.top ?? 0).toFixed(2), +(p.bottom ?? 1).toFixed(2)]));
  ok(r(partsFor(ev(e("a", 2, 1, at(3, 0.4, 0.5)), e("b", 2, 1, at(1, 0.4, 0.5))), ["a"], F)) === "[[3,0.33,0.57]]", "only the doubtful answer is cut out");
  ok(r(partsFor(ev(e("a", 2, 1, at(3, 0.3, 0.4)), e("b", 2, 1, at(3, 0.45, 0.6))), ["a", "b"], F)) === "[[3,0.23,0.67]]", "answers next to each other are sent as one piece");
  ok(r(partsFor(ev(e("a", 5, 1, at(2, 0.05, 0.3))), ["a"], F)) === "[[1,0.6,1],[2,0,0.37]]", "an answer at the top of a page brings the end of the page before");
  ok([at(0, 0, 0), at(9, 0.1, 0.2), at(2, 0.5, 0.4)].every((l) => partsFor(ev(e("a", 2, 1, l)), ["a"], F).length === 4), "whole pages when its place isn't known");
  const flag = { needs_review: true, check_note: "x", confidence: "low" }, x = ev(e("a", 3, 1, flag), e("b", 3, 2, flag), e("c", 3, 2, flag), e("d", 3, 2, flag), e("z", 3, 3)), qs = ["a", "b", "c", "d", "z"].map((k) => q(k, 3)), b = (id: string, m: number, o = {}) => ({ question_id: id, attempted: true, marks_awarded: m, confidence: "low", feedback: "s", mistake_type: "none", mistake_note: "", steps: [], ...o });
  settleDoubts(x, { questions: [b("a", 3), b("b", 2), b("c", 0, { attempted: false })] } as any, ["a", "b", "c", "d"], qs); const [A, B, C, D, Z] = x.questions as any[];
  ok(A.marks_awarded === 3 && A.first_marks === 1 && !A.needs_review && !A.check_note, "Sonnet's mark is final, also when far from Haiku's"); ok(B.marks_awarded === 2 && !B.needs_review, "agreeing clears the flag too");
  ok(C.marks_awarded === 2 && C.needs_review && D.needs_review, "an answer Sonnet didn't find or return keeps its mark and is still shown"); ok(Z.marks_awarded === 3 && !Z.second_check, "sure answers are left alone"); }
ok(doubt(q("a", 1, "mcq"), e("a", 1, 0, { confidence: "medium" })), "any doubt makes an answer a candidate for the second check");
ok(doubt(q("a", 2), e("a", 2, 1)), "marks lost on a short, clearly read answer are checked");
ok(doubt(q("a", 3), e("a", 3, 3)), "full marks on a longer written answer are checked (a wrong part is easily missed)");
ok(!doubt(q("a", 1, "mcq"), e("a", 1, 1)) && !doubt(q("a", 2), e("a", 2, 2)), "short answers with full marks aren't paid for twice");
ok(!doubt(q("a", 3), e("a", 3, 0, { attempted: false })), "a blank answer isn't paid for twice");
{ const x = ev(e("a", 2, 2), e("b", 5, 3), e("c", 1, 0, { attempted: false })), qs = [q("a", 2), q("b", 5), q("c", 1)], other = new Map([["a", 1], ["b", 3], ["c", 1]]);
  ok(doubtfulQuestions(x, qs, other).join() === "a,b,c", "answers the two reads marked differently are checked, also one the first read missed");
  ok(fitSecondCheck(x, ["a", "b", "c"], qs, ["1.jpg"], 1, other)?.ids.join() === "c,a,b", "and they come first"); }
ok(doubt(q("a", 1, "mcq"), e("a", 1, 0, { confidence: "low" })), "unclear handwriting is always checked");
ok(doubt(q("a", 2), e("a", 2, 1, { confidence: "medium" })), "some doubt on a 2-mark answer is checked");
ok(doubt(q("a", 5), e("a", 5, 3)), "partial marks on a long answer are checked");
ok(doubt(q("a", 3), e("a", 3, 3, { steps: [{ step: "s", max_marks: 3, awarded: 1, comment: "" }] })), "marks that don't add up are checked");
ok(doubtfulQuestions(ev(e("a", 2, 1), e("b", 1, 0), e("c", 3, 1)), [q("a", 2), q("b", 1), q("c", 3)]).join() === "a,b,c", "near the pass mark, every written answer that lost marks is a candidate");
{
  const qs = [q("m1", 1), q("m5", 5), q("low", 1)], x = ev(e("m1", 1, 0, { confidence: "medium" }), e("m5", 5, 2, { confidence: "medium" }), e("low", 1, 0, { confidence: "low" }));
  const fit = (usd: number) => fitSecondCheck(x, ["m1", "m5", "low"], qs, ["1.jpg", "2.jpg", "3.jpg", "4.jpg"], usd);
  ok(fit(1)?.ids.join() === "low,m5,m1", "order: unclear handwriting first, then the most marks at stake");
  ok(fit(0.055)?.ids.join() === "low,m5" || fit(0.055)?.ids.join() === "low", "a small budget checks only the most important ones");
  ok(fit(0.01) === null, "no money left: no second check");
}

const files = ["1.jpg", "2.jpg", "3.jpg", "4.jpg", "5.jpg", "6.jpg"];
const pages = (ans: any, f = files) => pagesFor(ev(ans), ["a"], f).map((p: any) => p.n).join();
ok(pages(e("a", 5, 3)) === "2,3", `only the answer's page and the one before (${pages(e("a", 5, 3))})`);
ok(pages(e("a", 5, 3, { location: { page: 1 } })) === "1", "first page: nothing before it");
ok(pages(e("a", 5, 3, { annotations: [{ page: 5, text: "x", mark: "cross", bbox: {} }] })) === "2,3,5", "pages with a note on the answer too");
ok(pages(e("a", 5, 3, { confidence: "low" })) === "1,2,3,4,5,6", "unclear handwriting: every page");
ok(pages(e("a", 5, 3, { location: { page: 0 } })) === "1,2,3,4,5,6", "place unknown: every page");
ok(pages(e("a", 5, 3), ["scan.pdf", "2.jpg", "3.jpg"]) === "1,2,3", "old PDF uploads: everything");

const second = (got: number, o: any = {}) => ({ questions: [{ question_id: "a", attempted: true, marks_awarded: got, confidence: "high", feedback: "second", mistake_type: "careless", mistake_note: "second note", steps: [], ...o }] }) as any;
const merge = (first: any, sec: any) => { const x = ev(first); mergeSecondCheck(x, sec, ["a"], [q("a", 5)]); return x.questions[0]; };
const note = { page: 3, bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 }, text: "first note", mark: "cross" };
let r = merge(e("a", 5, 3), second(3));
ok(r.second_check === "agreed" && r.marks_awarded === 3 && r.feedback === "first", "agreement keeps the first marking");
r = merge(e("a", 5, 3), second(3.5));
ok(r.marks_awarded === 3.5 && r.second_check === "changed" && !r.needs_review, "half a mark apart: the stronger model's mark, no need to ask the teacher");
r = merge(e("a", 5, 1, { annotations: [note] }), second(4));
ok(r.second_check === "changed" && r.marks_awarded === 4 && r.first_marks === 1 && r.needs_review && r.feedback === "second", "disagreement: stronger model's marks, flagged");
ok(r.transcription === "x" && r.location.page === 3 && r.max_marks === 5 && r.annotations[0].text === "second note", "what was written and where is kept; the red note matches the new marks");
ok(merge(e("a", 5, 1, { annotations: [note] }), second(5)).annotations.length === 0, "no correction note left on an answer raised to full marks");
r = merge(e("a", 5, 3), second(0, { attempted: false }));
ok(r.marks_awarded === 3 && r.needs_review && r.second_check === "failed", "an answer the second check couldn't find keeps its marks and is flagged");
r = merge(e("a", 5, 3), null);
ok(r.marks_awarded === 3 && r.needs_review, "a failed second check keeps the first marks and flags the answer");
console.log(fail ? `✗ ${fail} second-check rules failed` : `✓ ${pass} second-check rules passed`);
process.exit(fail ? 1 : 0);
