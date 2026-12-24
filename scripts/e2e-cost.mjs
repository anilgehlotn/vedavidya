// The cost cap: marking one student's 4-page sheet (29 questions, 60 marks) must never bill more than Rs 10, even when
// the handwriting is unclear or the models "think" a lot. The bill is worked out from the tokens the API reports.
// Usage (server on :4300 with the mock on :4999): node scripts/e2e-cost.mjs
import { createRequire } from "node:module";
import { uploadAll, waitProcessed } from "./upload-helper.mjs";
const require = createRequire(new URL("../server/package.json", import.meta.url));
const sharp = require("sharp");
const API = process.env.API ?? "http://localhost:4300/api", MOCK = process.env.MOCK ?? "http://localhost:4999";
const CAP = Number(process.env.MARK_COST_CAP_INR ?? 10), INR = Number(process.env.INR_PER_USD ?? 95);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const call = async (method, p, { token, body } = {}) => {
  const r = await fetch(API + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const mode = (b) => fetch(`${MOCK}/__mode`, { method: "POST", body: JSON.stringify(b) });
await fetch(`${MOCK}/__reset`, { method: "POST" }); await mode({ failRate: 0 });
const s = Date.now().toString(36);
const tok = (await call("POST", "/auth/register", { body: { institute: "Cost School", name: "Admin", email: `cost-${s}@school.test`, password: "Cost#2026!x" } })).data.token;
await call("PUT", "/settings/ai", { token: tok, body: { key: "sk-ant-test-valid-cost-0001" } });
const cases = [["clear handwriting", { thinking: 250 }, 4], ["unclear handwriting", { thinking: 250, lowConfidence: true }, 4], ["models that think a lot", { thinking: 900 }, 4],
  ["unclear, and thinking a lot", { thinking: 900, lowConfidence: true }, 4], ["an 8-page sheet", { thinking: 250 }, 8]];
const batch = (await call("POST", "/batches", { token: tok, body: { name: "9th CBSE", course: "CBSE" } })).data.id;
await call("POST", "/students/bulk", { token: tok, body: { batch_id: batch, csv: cases.map((_, i) => `Student ${i + 1},${i + 1}`).join("\n") } });
const lorem = "Explain how the wavelength, frequency and speed of a sound wave are related, and work out the missing value. ";
const q = (i, type, marks) => ({ id: `q${i}`, type, text: `${i}. ${lorem}`, options: type === "mcq" ? ["Longitudinal", "Transverse", "Both", "Neither"] : [], correct_option: type === "mcq" ? 0 : null, numeric_answer: null, marks, negative_marks: 0,
  difficulty: "medium", topic: "Sound", solution: lorem.repeat(marks), rubric: Array.from({ length: marks }, (_, k) => ({ step: `Step ${k + 1}: states and uses the right relation`, marks: 1 })) });
const questions = [...Array(12)].map((_, i) => q(i + 1, "mcq", 1)).concat([...Array(9)].map((_, i) => q(i + 13, "short", 2)), [...Array(5)].map((_, i) => q(i + 22, "short", 3)), [...Array(3)].map((_, i) => q(i + 27, "long", 5)));
const paper = (await call("POST", "/papers", { token: tok, body: { title: "Sound Waves", duration_min: 60, sections: [{ name: "A", instructions: "", questions }] } })).data;
const test = (await call("POST", "/tests", { token: tok, body: { title: "Cost test", paper_id: paper.id, mode: "offline", batch_ids: [batch] } })).data.id;
const page = await sharp({ create: { width: 1414, height: 2000, channels: 3, background: "#fdfdf8" } }).jpeg().toBuffer();
const atts = (await call("GET", `/tests/${test}`, { token: tok })).data.attempts;
for (const [i, c] of cases.entries()) {
  const files = Array.from({ length: c[2] }, (_, k) => [`p${k + 1}.jpg`, page]);
  await call("POST", `/attempts/${atts.find((a) => a.student_name === `Student ${i + 1}`).id}/files`, { token: tok, body: { upload_ids: await uploadAll(API, tok, files, "student_sheet") } });
}
await waitProcessed(API, tok, test);
const bill = async () => (await call("GET", "/settings/ai/usage", { token: tok })).data.items.filter((i) => ["marking", "recheck"].includes(i.task));
const sum = (items, t) => items.filter((i) => !t || i.task === t).reduce((x, i) => x + i.usd, 0) * INR;
for (const [i, [name, m, pages]] of cases.entries()) {
  const id = atts.find((a) => a.student_name === `Student ${i + 1}`).id, before = await bill();
  await mode({ lowConfidence: false, ...m });
  await call("POST", `/tests/${test}/evaluate`, { token: tok, body: { attempt_ids: [id] } });
  let a; for (let k = 0; k < 150; k++) { a = (await call("GET", `/attempts/${id}`, { token: tok })).data; if (a.status !== "evaluating") break; await new Promise((r) => setTimeout(r, 300)); }
  const after = await bill(), cost = sum(after) - sum(before), cap = CAP * Math.max(1, pages / 4);
  const qs = a.evaluation?.questions ?? [];
  console.log(`  ${name}: Rs ${cost.toFixed(2)} (Haiku ${(sum(after, "marking") - sum(before, "marking")).toFixed(2)} + Sonnet ${(sum(after, "recheck") - sum(before, "recheck")).toFixed(2)}), ${qs.filter((x) => x.second_check).length} answers double-checked, ${qs.filter((x) => x.needs_review).length} for the teacher`);
  ok(a.status === "evaluated" && qs.length === 29, `${name}: marked (${a.status} ${a.error ?? ""})`);
  ok(cost > 0 && cost <= cap, `${name}: Rs ${cost.toFixed(2)} is within the Rs ${cap} cap`);
  ok(qs.every((x) => x.confidence !== "low" || x.second_check || x.needs_review), `${name}: no unclear answer slips through (double-checked or sent to the teacher)`);
}
// Budget mode, one sheet with everything unclear: first the teacher decides, then Sonnet (Settings → Let Sonnet decide doubtful answers).
{ await call("PUT", "/settings/ai/mode", { token: tok, body: { mode: "budget" } }); const id = atts.find((a) => a.student_name === "Student 2").id;
  for (const on of [false, true]) {
    const st = (await call("PUT", "/settings/ai/settle", { token: tok, body: { on } })).data; ok(st.settle_doubts === on && Boolean(st.models.recheck) === on, `the switch is ${on ? "on" : "off"}`);
    const before = await bill(); await mode({ thinking: 250, lowConfidence: false }); await call("POST", `/tests/${test}/evaluate`, { token: tok, body: { attempt_ids: [id] } });
    let a; for (let k = 0; k < 150; k++) { a = (await call("GET", `/attempts/${id}`, { token: tok })).data; if (a.status !== "evaluating") break; await new Promise((r) => setTimeout(r, 300)); }
    const after = await bill(), qs = a.evaluation?.questions ?? [], cost = sum(after) - sum(before), sonnet = sum(after, "recheck") - sum(before, "recheck"), left = qs.filter((x) => x.needs_review).length, sent = qs.filter((x) => x.second_check).length;
    console.log(`  Budget, Sonnet decides ${on ? "on" : "off"}: Rs ${cost.toFixed(2)} (Sonnet ${sonnet.toFixed(2)}), ${sent} answers sent to Sonnet, ${left} for the teacher`);
    ok(a.status === "evaluated" && cost <= CAP, "marked within the cap"); ok(on ? left === 0 && (sent === 0) === (sonnet === 0) && sent < 29 : sonnet === 0 && sent === 0, on ? "only doubtful answers go to Sonnet and none are left to check" : "off: Sonnet isn't used"); }
  await call("PUT", "/settings/ai/mode", { token: tok, body: { mode: "mixed" } }); ok((await call("GET", "/settings/ai", { token: tok })).data.settle_doubts === true, "the switch covers Mixed too");
  for (const m of ["sonnet", "opus"]) { await call("PUT", "/settings/ai/mode", { token: tok, body: { mode: m } }); ok((await call("GET", "/settings/ai", { token: tok })).data.settle_doubts === false, `it does nothing in ${m} mode, which has no second check`); }
  await call("PUT", "/settings/ai/mode", { token: tok, body: { mode: "mixed" } }); }
// Mixed mode, a sheet with unclear handwriting: with the switch off the teacher is asked, and can keep Sonnet's marks in one click; with it on nobody is asked.
{ const id = atts.find((a) => a.student_name === "Student 2").id, row = async () => (await call("GET", `/tests/${test}`, { token: tok })).data.attempts.find((x) => x.id === id);
  for (const on of [false, true]) {
    await call("PUT", "/settings/ai/settle", { token: tok, body: { on } }); await mode({ thinking: 250, lowConfidence: true }); await call("POST", `/tests/${test}/evaluate`, { token: tok, body: { attempt_ids: [id] } });
    let a; for (let k = 0; k < 150; k++) { a = (await call("GET", `/attempts/${id}`, { token: tok })).data; if (a.status !== "evaluating") break; await new Promise((r) => setTimeout(r, 300)); }
    const qs = a.evaluation.questions, twice = (x) => ["agreed", "changed"].includes(x.second_check), asked = qs.filter((x) => x.needs_review), r = await row();
    console.log(`  Mixed, Sonnet decides ${on ? "on" : "off"}: ${qs.filter(twice).length} answers marked twice, ${asked.length} for the teacher, ${asked.filter(twice).length} of them already marked by Sonnet`);
    ok(r.checks === asked.length && r.second_marked === asked.filter(twice).length, "the test page counts them");
    if (on) ok(qs.some(twice) && !asked.some(twice), "on: no answer Sonnet marked is left to check");
    else { ok(asked.some(twice), "off: the teacher is asked"); const s = await call("POST", `/tests/${test}/accept-second-check`, { token: tok }), b = (await call("GET", `/attempts/${id}`, { token: tok })).data, n = await row();
      ok(s.status === 200 && s.data.cleared >= asked.filter(twice).length && n.second_marked === 0 && n.checks === asked.length - asked.filter(twice).length, "one click keeps Sonnet's marks and leaves the others");
      ok(b.score === a.score && JSON.stringify(b.evaluation.questions.map((x) => x.marks_awarded)) === JSON.stringify(qs.map((x) => x.marks_awarded)), "and no mark changes");
      ok((await call("POST", `/tests/nope/accept-second-check`, { token: tok })).status === 404, "an unknown test is refused"); } }
  await call("PUT", "/settings/ai/settle", { token: tok, body: { on: false } }); await mode({ thinking: 250, lowConfidence: false }); }
// A reply that is too long is cut off: the sheet is marked again in two halves by itself, still within the cap.
{ await call("PUT", "/settings/ai/mode", { token: tok, body: { mode: "budget" } });
  for (const [who, pages, cut, want] of [["Student 5", 8, 1, "evaluated"], ["Student 1", 4, 1, "evaluated"], ["Student 5", 8, 9, "failed"]]) {
    const id = atts.find((a) => a.student_name === who).id, before = await bill(), n0 = (await (await fetch(`${MOCK}/__stats`)).json()).tooLong ?? 0; await mode({ thinking: 250, lowConfidence: false, tooLong: cut });
    await call("POST", `/tests/${test}/evaluate`, { token: tok, body: { attempt_ids: [id] } });
    let a; for (let k = 0; k < 150; k++) { a = (await call("GET", `/attempts/${id}`, { token: tok })).data; if (a.status !== "evaluating") break; await new Promise((r) => setTimeout(r, 300)); }
    await mode({ tooLong: 0 }); const cost = sum(await bill()) - sum(before), cap = CAP * Math.max(1, pages / 4), n = (await (await fetch(`${MOCK}/__stats`)).json()).tooLong - n0;
    console.log(`  ${pages} pages, ${cut} repl${cut > 1 ? "ies" : "y"} too long: ${a.status}, Rs ${cost.toFixed(2)}`);
    ok(a.status === want && cost <= cap, `too long (${pages} pages, ${cut}): ${a.status} ${a.error ?? ""}, Rs ${cost.toFixed(2)} of ${cap}`);
    if (want === "evaluated") ok(a.evaluation.meta.grading === "chunked" && a.evaluation.questions.length === 29 && a.evaluation.questions.every((q) => q.location.page <= pages), "marked in halves, every question once, real page numbers");
    else ok(n === 2 && /too long/.test(a.error), `gives up after one more try instead of paying again and again (${n})`); }
  await call("PUT", "/settings/ai/mode", { token: tok, body: { mode: "mixed" } }); }
const items = (await call("GET", "/settings/ai/usage", { token: tok })).data.items;
ok(items.every((i) => /haiku-5-5|sonnet-5-6/.test(i.model)), `only Haiku and Sonnet 5.6 were used (${items.map((i) => i.model).join(", ")})`);
await fetch(`${MOCK}/__reset`, { method: "POST" });
console.log(fail ? `✗ ${fail} failed, ${pass} passed` : `✓ ${pass} cost checks passed, 0 failed`);
process.exit(fail ? 1 : 0);
