// Marks one sheet with Budget ₹5: Haiku and GLM examine it separately → code adds the marks and finds disputes →
// Sonnet decides disputed answers while the ₹5 lasts → the rest go to the teacher.
// Runs as short background jobs. Every step saves what it did before the next begins, so a restart carries on from
// there, and a call that has been made is never made again (b5_calls has one row per call).
import crypto from "node:crypto";
import { db, json, one, run, uid } from "../db.js";
import type { Section, SheetEvaluation } from "../ai/schemas.js";
import { aiProblem } from "../ai/claude.js";
import { refund } from "../lib/credits.js";
import { AppError } from "../lib/errors.js";
import { checkStopped, enqueueJob, latestJob, PermanentError, registerJob, stage } from "../lib/jobs.js";
import { log } from "../lib/log.js";
import { queuePracticeForTest } from "../routes/practice.js";
import { storage } from "../lib/storage.js";
import "./tables.js";
import { CAP_INR, CLOSE_LOOK, IMAGE_TOKENS, INSTANT_LIMITS, JUDGE_EXTRA_OUTPUT, JUDGE_LEAST_OUTPUT, LIMITS, MODE_ID, MODELS, SETUP, type Role, type Speed } from "./config.js";
import { crop, preparePage, toOriginal, type MaskBox, type Page } from "./images.js";
import { availability, keyFor, missingKey } from "./keys.js";
import { callsOf, committedInr, forget, lose, markSent, outputThatFits, release, reserve, settle } from "./money.js";
import { cropPrompt, RULES, SHAPE, sheetPrompt, type RunQuestion } from "./prompts.js";
import { claudeBatch, claudeBatchResults, claudeInstant, ProviderError, zaiInstant, type Answer, type Ask } from "./providers.js";
import { criteriaProblems, decide, disputes, gapOf, marksFor, parseReads, sheetTotal, type Read, type Reason } from "./rules.js";

export interface RunRow { id: string; org_id: string; attempt_id: string; speed: Speed; state: string; step: number; questions: string; files: string; geometry: string | null;
  grader: string | null; checker: string | null; judge: string; notes: string; charge_ref: string | null; context: string | null; detail: string | null }
type Reads = { reads: Read[] } | { error: string };
type Judged = Record<string, { read: Read; /** Not Sonnet but a closer look by the main examiner. */ close?: true } | { skipped: string }>;
const NOT_FOUND = "the answer couldn't be found on the pages";
const ACTIVE = "('queued','grading','checking')";
const POLL = () => Number(process.env.B5_POLL_SECONDS ?? 30);

/** Saves several things together, or none of them. */
function together<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
}
export const boxesOf = (testId: string) => json<MaskBox[]>(one<{ boxes: string }>("SELECT boxes FROM b5_tests WHERE test_id = ?", testId)?.boxes ?? null, []);
export const paperHash = (sections: Section[]) => crypto.createHash("sha256").update(JSON.stringify(sections.flatMap((s) => s.questions)
  .map((q) => [q.id, q.type, q.text, q.options, q.correct_option, q.numeric_answer, q.marks, q.negative_marks, q.solution, q.rubric]))).digest("hex");
export const hasConsent = (studentId: string) => Boolean(one("SELECT 1 FROM b5_consent WHERE student_id = ? AND withdrawn_at IS NULL", studentId));

/** Why this sheet can't be marked with Budget ₹5 yet, in words for the teacher. Null when it can. */
export function startProblem(attemptId: string): string | null {
  const a = one<any>("SELECT a.student_id, a.files, a.test_id, t.org_id, t.paper_id, p.status, p.sections FROM attempts a JOIN tests t ON t.id = a.test_id LEFT JOIN question_papers p ON p.id = t.paper_id WHERE a.id = ?", attemptId);
  if (!a) return "Sheet not found.";
  if (availability() === "off") return "Budget ₹5 is switched off.";
  const ai = aiProblem(a.org_id) ?? missingKey(a.org_id); if (ai) return ai;
  if (!a.paper_id || !["draft", "approved"].includes(a.status)) return "The question paper isn't ready.";
  const c = one<any>("SELECT * FROM b5_criteria WHERE paper_id = ?", a.paper_id);
  if (!c?.approved_at) return "Approve this paper's yes/no criteria first.";
  if (c.paper_hash !== paperHash(json<Section[]>(a.sections, []))) return "The question paper changed after its criteria were approved. Check and approve them again.";
  const qs = json<RunQuestion[]>(c.questions, []); if (!qs.length || qs.some((q) => criteriaProblems(q).length)) return "This paper's yes/no criteria aren't complete.";
  if (!boxesOf(a.test_id).length) return "Mark where the student's name is on the sheet first, so it can be hidden.";
  if (!hasConsent(a.student_id)) return "A parent's permission isn't recorded for this student.";
  if (!json<string[]>(a.files, []).length) return "No pages uploaded for this student.";
  return null;
}
/** A failed marking that already paid for something and stopped only because a provider refused or was busy, or null.
 *  It is carried on instead of started afresh, so the examiner that did answer isn't paid twice. */
function resumable(attemptId: string, speed: Speed, questions: string, files: string, context: string): RunRow | null {
  const r = one<RunRow & { error: string | null }>("SELECT * FROM b5_runs WHERE attempt_id = ? AND created_at > datetime('now', '-20 days') ORDER BY created_at DESC, rowid DESC LIMIT 1", attemptId); // Claude keeps batch answers for 29 days
  const a = one<{ status: string; error_code: string | null; error_ref: string | null }>("SELECT status, error_code, error_ref FROM attempts WHERE id = ?", attemptId)!;
  if (!r || r.state !== "failed" || a.status !== "failed" || !a.error_ref || !r.error?.includes(a.error_ref)) return null; // marked in another mode since
  if (r.speed !== speed || r.questions !== questions || r.files !== files || r.context !== context || !(committedInr(r.id) > 0)) return null;
  // "Invalid" counts only when a request was refused: a batch that can't be fetched any more would fail the same way every time.
  const refused = callsOf(r.id).some((c) => c.state === "failed" && c.cost_inr === 0);
  return ["AI_NO_CREDIT", "AI_KEY_REJECTED", "AI_BUSY"].includes(a.error_code ?? "") || (a.error_code === "AI_REQUEST_INVALID" && refused) ? r : null;
}
/** Starts marking a sheet. A sheet that is already being marked isn't started (or paid for) again. */
export function startRun(o: { attemptId: string; speed: Speed; userId?: string; chargeRef?: string | null }): { run_id: string; already: boolean } {
  const live = one<{ id: string }>(`SELECT id FROM b5_runs WHERE attempt_id = ? AND state IN ${ACTIVE}`, o.attemptId);
  if (live) return { run_id: live.id, already: true };
  const problem = startProblem(o.attemptId); if (problem) throw new PermanentError(problem, "B5_NOT_READY", { status: 400 });
  if (one("SELECT 1 FROM jobs WHERE dedupe_key = ? AND type = 'mark_attempt' AND status IN ('queued','processing')", `mark:${o.attemptId}`)) throw new PermanentError("This sheet is already being marked with another model.", "B5_NOT_READY", { status: 409 });
  const a = one<any>("SELECT a.files, a.test_id, t.org_id, t.paper_id, p.subject, p.marking_notes FROM attempts a JOIN tests t ON t.id = a.test_id JOIN question_papers p ON p.id = t.paper_id WHERE a.id = ?", o.attemptId)!;
  const questions = one<{ questions: string }>("SELECT questions FROM b5_criteria WHERE paper_id = ?", a.paper_id)!.questions;
  const context = JSON.stringify([boxesOf(a.test_id), a.subject, a.marking_notes]), old = resumable(o.attemptId, o.speed, questions, a.files, context), id = old?.id ?? uid("b5"), step = old ? old.step + 1 : 0;
  together(() => {
    if (old) {
      run("DELETE FROM b5_calls WHERE run_id = ? AND state = 'failed' AND cost_inr = 0", id); // refused, so free: may be made again
      run("UPDATE b5_runs SET state = 'queued', step = ?, error = NULL, finished_at = NULL, charge_ref = ?, created_by = ? WHERE id = ?", step, o.chargeRef ?? null, o.userId ?? null, id);
    } else run("INSERT INTO b5_runs (id, org_id, attempt_id, speed, questions, files, context, charge_ref, created_by) VALUES (?,?,?,?,?,?,?,?,?)", id, a.org_id, o.attemptId, o.speed, questions, a.files, context, o.chargeRef ?? null, o.userId ?? null);
    run("UPDATE attempts SET status = 'evaluating', error = NULL, error_code = NULL, error_ref = NULL WHERE id = ?", o.attemptId);
    next(o.attemptId, a.org_id, id, step);
  });
  return { run_id: id, already: false };
}

/** Queues the next step. Its job carries the sheet's "already being marked" label (mark:<sheet>), so nothing else in the
 *  app, such as the check for forgotten sheets at start-up, begins marking (and paying for) the same sheet. */
function next(attemptId: string, orgId: string, runId: string, step: number, delaySeconds = 0) {
  const job = enqueueJob("b5_step", { run_id: runId, step }, { orgId, delaySeconds });
  run("UPDATE jobs SET dedupe_key = ? WHERE id = ?", `mark:${attemptId}`, job);
}
const load = (id: string) => one<RunRow>("SELECT * FROM b5_runs WHERE id = ?", id);
const note = (id: string, text: string) => { const n = json<string[]>(load(id)!.notes, []); if (!n.includes(text)) run("UPDATE b5_runs SET notes = ? WHERE id = ?", JSON.stringify([...n, text]), id); };
const setState = (id: string, s: string) => run("UPDATE b5_runs SET state = ? WHERE id = ?", s, id);
// More than the text can need in any script (a Hindi letter is 3 bytes and at most about 1.5 tokens), plus the images and answer format.
const maxInput = (a: Ask, provider: string) => a.images.reduce((t, i) => t + (i.tokens ?? IMAGE_TOKENS[provider]) + 25, 0) + Math.ceil(Buffer.byteLength(RULES + (provider === "zai" ? SHAPE : "") + a.text) / 2) + 1500;

class Sheet {
  private made: Promise<Page[]> | null = null;
  constructor(public r: RunRow, public qs: RunQuestion[], public masks: MaskBox[], public subject: string | null, public notes: string | null, /** Settling leftover answers of a sheet that is already marked. */ public settling = false) {}
  /** Pages are prepared one at a time (memory), once per job, and only if something is about to be sent. */
  pages() {
    return (this.made ??= (async () => {
      stage("preparing the pages");
      const out: Page[] = [];
      for (const [i, f] of json<string[]>(this.r.files, []).entries()) {
        if (!(await storage.exists(f))) throw new PermanentError(`Page ${i + 1} of this sheet is missing on the server. Upload this student's sheet again.`, "PAGE_MISSING");
        out.push(await preparePage(f, i + 1, this.masks));
      }
      run("UPDATE b5_runs SET geometry = ? WHERE id = ?", JSON.stringify(out.map(({ angle, w0, h0 }) => ({ angle, w0, h0 }))), this.r.id);
      return out;
    })());
  }
}
const limitsFor = (model: string, role: Role, speed: Speed) => (speed === "instant" && MODELS[model].provider === "claude" && role === "grader" ? INSTANT_LIMITS : LIMITS[model][role]!);
const speedOf = (model: string, wanted: Speed): Speed => (wanted === "batch" && MODELS[model].batch ? "batch" : "instant");
function needKey(model: string, orgId: string) {
  const k = keyFor(MODELS[model].provider, orgId);
  if (!k) throw new PermanentError(missingKey(orgId) ?? `The ${MODELS[model].label} key is missing`, "AI_OFF");
  return k;
}
/** Sorts out a failed send: nothing spent → free; may have run → worst case counted. Throws when waiting or a person is needed. */
function sendFailed(ids: number[], e: unknown) {
  if (!(e instanceof ProviderError)) { ids.forEach((id) => lose(id, "Unexpected failure")); throw e; }
  if (e.busy) { ids.forEach(forget); throw e; }
  if (e.billed === "unbilled") ids.forEach((id) => release(id, e.message)); else ids.forEach((id) => lose(id, e.message));
  if (e.stop) throw new PermanentError(e.message, e.code, { cause: e });
}

/** One examiner's read of the whole sheet: at most two tries, and the second only if the money allows it. */
async function examine(s: Sheet, role: "grader" | "checker"): Promise<"done" | "waiting"> {
  if (load(s.r.id)![role]) return "done";
  const model = SETUP[role], provider = MODELS[model].provider as "claude" | "zai", speed = speedOf(model, s.r.speed), lim = limitsFor(model, role, s.r.speed), pages = json<string[]>(s.r.files, []).length;
  let why = "";
  /** Saves the cost and the reads together, so an answer that was paid for can't be lost in between. */
  const take = (id: number, a: Answer): boolean => {
    const p = a.ok ? parseReads(a.text, s.qs, pages) : { ok: false as const, error: a.error };
    together(() => {
      if (a.usage) settle(id, a.usage, p.ok ? null : p.error); else lose(id, p.ok ? null : p.error);
      if (p.ok) run(`UPDATE b5_runs SET ${role} = ? WHERE id = ?`, JSON.stringify({ reads: [...p.reads.values()] } satisfies Reads), s.r.id);
    });
    if (!p.ok) why = p.error;
    return p.ok;
  };
  for (const t of [1, 2]) {
    checkStopped();
    const was = callsOf(s.r.id).find((c) => c.call_key === `${role}:${t}`);
    if (was) {
      if (was.state === "failed") { why = was.error ?? ""; continue; }
      if (!was.batch_id) { lose(was.id, "The server stopped during this request"); why = "the server stopped during the request"; continue; }
      stage(`waiting for ${MODELS[model].label}`);
      const got = await claudeBatchResults(needKey(model, s.r.org_id), was.batch_id);
      if (!got) return "waiting";
      if (take(was.id, got.get(`c${was.id}`) ?? { ok: false, error: "The answer is missing from the batch", usage: null })) return "done";
      continue;
    }
    if (role === "checker" && !one("SELECT 1 FROM attempts a JOIN b5_consent c ON c.student_id = a.student_id AND c.withdrawn_at IS NULL WHERE a.id = ?", s.r.attempt_id)) { why = "the parent's permission was withdrawn"; break; }
    const key = needKey(model, s.r.org_id), images = (await s.pages()).map((p) => ({ label: `Page ${p.n}`, jpeg: p.jpeg }));
    const ask: Ask = { model, effort: lim.effort, maxOutput: lim.maxOutput, images, text: sheetPrompt(s.subject, s.qs, s.notes) };
    checkStopped();
    const hold = reserve({ orgId: s.r.org_id, attemptId: s.r.attempt_id, runId: s.r.id, key: `${role}:${t}`, model, speed, maxInput: maxInput(ask, provider), maxOutput: lim.maxOutput });
    if (!hold.ok) { why = why || `it could have passed the ₹${CAP_INR} limit`; break; }
    stage(`sending to ${MODELS[model].label}`);
    try {
      if (speed === "batch") { markSent(hold.id, await claudeBatch(key, [{ id: `c${hold.id}`, ask }])); return "waiting"; }
      if (take(hold.id, await (provider === "zai" ? zaiInstant(key, ask) : claudeInstant(key, ask)))) return "done";
    } catch (e) { sendFailed([hold.id], e); why = (e as Error).message; }
  }
  run(`UPDATE b5_runs SET ${role} = ? WHERE id = ?`, JSON.stringify({ error: why } satisfies Reads), s.r.id);
  note(s.r.id, `${MODELS[model].label} couldn't mark this sheet: ${why}`);
  log.warn("b5.examiner_failed", { run: s.r.id, role, model, why });
  return "done";
}
const readsOf = (raw: string | null) => { const v = json<Reads | null>(raw, null); return new Map(v && "reads" in v ? v.reads.map((x) => [x.question_id, x]) : []); };

/** Cuts out one answer from wherever the two examiners found it. */
async function strips(s: Sheet, reads: (Read | undefined)[]): Promise<{ jpeg: Buffer; tokens: number }[]> {
  const at = new Map<number, { top: number; bottom: number }>();
  for (const x of reads) if (x && x.page > 0) for (let p = x.page; p <= Math.max(x.page, x.end_page); p++) {
    const top = p === x.page ? x.top : 0, bottom = p >= x.end_page ? x.bottom : 1, was = at.get(p);
    at.set(p, { top: Math.min(top, was?.top ?? 1), bottom: Math.max(bottom, was?.bottom ?? 0) });
  }
  if (!at.size || at.size > 3) return []; // not found, or not one answer
  const pages = await s.pages(), out: { jpeg: Buffer; tokens: number }[] = [];
  for (const [n, b] of [...at].sort((a, b) => a[0] - b[0])) out.push(await crop(pages[n - 1], b.top, b.bottom));
  return out;
}
/** The third look at disputed answers, widest disagreement first, for as long as the ₹5 lasts. At half price (batch) every
 *  answer gets its own request. At full price they share one, so that more of them fit; a second try is always separate.
 *  What Sonnet can't take gets a closer look by the main examiner instead, which costs a few paise. */
async function judge(s: Sheet): Promise<"done" | "waiting"> {
  const model = SETUP.judge; if (!model) return "done";
  const lim = limitsFor(model, "judge", s.r.speed), speed = speedOf(model, s.r.speed);
  // A call's key names its questions and which try it is, e.g. judge:4:1, or judge:3+4:1 for two answers in one request.
  const judgeCalls = () => callsOf(s.r.id).filter((c) => c.call_key.startsWith("judge:")), qsOf = (c: Record<string, any>) => String(c.call_key).split(":")[1].split("+").map((i) => s.qs[Number(i)]);
  const save = (id: string, v: Judged[string]) => { const j = json<Judged>(load(s.r.id)!.judge, {}); j[id] = v; run("UPDATE b5_runs SET judge = ? WHERE id = ?", JSON.stringify(j), s.r.id); };
  const take = (callId: number, qs: RunQuestion[], a: Answer, count: number) => {
    const p = a.ok ? parseReads(a.text, qs, count) : { ok: false as const, error: a.error };
    together(() => { if (a.usage) settle(callId, a.usage, p.ok ? null : p.error); else lose(callId, p.ok ? null : p.error); if (p.ok) for (const q of qs) save(q.id, { read: p.reads.get(q.id)! }); });
  };
  const r0 = load(s.r.id)!, A = readsOf(r0.grader), B = readsOf(r0.checker);
  const disputed = s.qs.filter((q) => !q.diagram && disputes(q, A.get(q.id) ?? null, B.get(q.id) ?? null).length).sort((x, y) => gapOf(y, A.get(y.id) ?? null, B.get(y.id) ?? null) - gapOf(x, A.get(x.id) ?? null, B.get(x.id) ?? null) || y.marks - x.marks);
  const cuts = new Map<string, Awaited<ReturnType<typeof strips>>>();
  const askFor = (qs: RunQuestion[]): Ask => { let n = 0;
    return { model, effort: lim.effort, maxOutput: lim.maxOutput + JUDGE_EXTRA_OUTPUT * (qs.length - 1), text: cropPrompt(qs, s.notes),
      images: qs.flatMap((q) => cuts.get(q.id)!.map((c) => ({ ...c, label: `Page ${++n}${qs.length > 1 ? ` (answer to question ${q.id})` : ""}` }))) }; };
  const closeLook = async (q: RunQuestion, why: string) => {
    const m = SETUP.grader, key = `close:${s.qs.indexOf(q)}:1`, was = callsOf(s.r.id).find((c) => c.call_key === key);
    if (was && was.cost_inr === null) lose(was.id, "The server stopped during this request");
    if (was || MODELS[m].provider !== "claude") return save(q.id, { skipped: why });
    const ask: Ask = { ...askFor([q]), model: m, ...CLOSE_LOOK };
    const h = reserve({ orgId: s.r.org_id, attemptId: s.r.attempt_id, runId: s.r.id, key, model: m, speed: "instant", maxInput: maxInput(ask, "claude"), maxOutput: ask.maxOutput });
    if (!h.ok) return save(q.id, { skipped: why });
    stage("a closer look at one answer");
    try {
      const a = await claudeInstant(needKey(m, s.r.org_id), ask), p = a.ok ? parseReads(a.text, [q], ask.images.length) : { ok: false as const, error: a.error };
      together(() => { if (a.usage) settle(h.id, a.usage, p.ok ? null : p.error); else lose(h.id, p.ok ? null : p.error); save(q.id, p.ok ? { read: p.reads.get(q.id)!, close: true } : { skipped: why }); });
    } catch (e) { sendFailed([h.id], e); save(q.id, { skipped: why }); }
  };
  for (;;) {
    checkStopped();
    const open = judgeCalls().filter((c) => c.state === "reserved" || c.state === "sent");
    for (const c of open.filter((c) => !c.batch_id)) lose(c.id, "The server stopped during this request");
    for (const batch of new Set(open.map((c) => c.batch_id).filter(Boolean) as string[])) {
      stage(`waiting for ${MODELS[model].label}`);
      const got = await claudeBatchResults(needKey(model, s.r.org_id), batch);
      if (!got) return "waiting";
      for (const c of open.filter((c) => c.batch_id === batch)) take(c.id, qsOf(c), got.get(`c${c.id}`) ?? { ok: false, error: "The answer is missing from the batch", usage: null }, 3);
    }
    const done = json<Judged>(load(s.r.id)!.judge, {}), before = judgeCalls(), tries = (q: RunQuestion) => before.filter((c) => qsOf(c).includes(q)).length, todo: RunQuestion[] = [];
    for (const q of disputed.filter((q) => !done[q.id])) {
      if (!cuts.has(q.id)) cuts.set(q.id, await strips(s, [A.get(q.id), B.get(q.id)]));
      if (!cuts.get(q.id)!.length) save(q.id, { skipped: NOT_FOUND });
      else if (tries(q) >= 2) await closeLook(q, "the third check failed twice");
      else todo.push(q);
    }
    if (!todo.length) return "done";
    const key = needKey(model, s.r.org_id), send: { id: number; qs: RunQuestion[]; ask: Ask }[] = [];
    /** Holds the money for one request. With `shrink`, the reply may be shorter if only that fits. */
    const hold = (qs: RunQuestion[], shrink: boolean) => {
      const ask = askFor(qs), size = maxInput(ask, "claude"), fits = outputThatFits(s.r.id, model, speed, size);
      if (shrink && fits < ask.maxOutput && fits >= JUDGE_LEAST_OUTPUT[0] + JUDGE_LEAST_OUTPUT[1] * (qs.length - 1)) ask.maxOutput = fits;
      const h = reserve({ orgId: s.r.org_id, attemptId: s.r.attempt_id, runId: s.r.id, key: `judge:${qs.map((q) => s.qs.indexOf(q)).join("+")}:${tries(qs[0]) + 1}`, model, speed, maxInput: size, maxOutput: ask.maxOutput });
      if (h.ok) send.push({ id: h.id, qs, ask });
      return h.ok;
    };
    let left: RunQuestion | null = null; // doesn't fit even alone
    if (speed === "instant") {
      const fresh = todo.filter((q) => !tries(q)); let group = fresh.length ? fresh : todo.slice(0, 1);
      while (group.length && !hold(group, true)) { if (group.length === 1) left = group[0]; group = group.slice(0, -1); } // the narrowest disputes wait: there may be room once the real cost is known
    } else for (const q of todo) {
      if (hold([q], !send.length)) continue;
      if (!send.length) left = q; // else: calls being sent now are counted at their worst case, so there may be room again later
      break;
    }
    if (left) await closeLook(left, `the ₹${CAP_INR} limit was reached`);
    if (!send.length) continue;
    const count = send.reduce((t, x) => t + x.qs.length, 0); if (!s.settling) setState(s.r.id, "checking"); stage(`third check of ${count} answer${count > 1 ? "s" : ""}`);
    try {
      if (speed === "batch") { const id = await claudeBatch(key, send.map((x) => ({ id: `c${x.id}`, ask: x.ask }))); together(() => send.forEach((x) => markSent(x.id, id))); return "waiting"; }
      for (const x of send) take(x.id, x.qs, await claudeInstant(key, x.ask), x.ask.images.length);
    } catch (e) { sendFailed(send.map((x) => x.id), e); }
  }
}

const WHY: Record<Reason, string> = { marks_differ: "the examiners gave different marks", code_check: "a sum, value or unit doesn't match the marks", unreadable: "the writing is hard to read",
  missing: "only one examiner found this answer", wrong_place: "the examiners found this answer in different places", one_reader: "only one examiner marked this answer" };
const thirdOf = (j: Judged[string] | undefined) => (j && "read" in j ? { read: j.read, strong: !j.close } : { read: null, strong: true });
/** Decides every mark, in the same form as the other modes so every screen and report can show it. */
function outcome(s: Sheet) {
  const r = load(s.r.id)!, A = readsOf(r.grader), B = readsOf(r.checker), J = json<Judged>(r.judge, {});
  if (!A.size && !B.size) throw new PermanentError(json<string[]>(r.notes, []).join(". ") || "Neither examiner could mark this sheet", "AI_ERROR");
  const geo = json<Pick<Page, "angle" | "w0" | "h0">[]>(r.geometry, []), detail: unknown[] = [];
  const questions = s.qs.map((q) => {
    const a = A.get(q.id) ?? null, b = B.get(q.id) ?? null, j = J[q.id], { read: c, strong } = thirdOf(j), why = disputes(q, a, b), out = decide(q, a, b, c, strong);
    const used = (out.by === "judge" ? c : null) ?? [a, b, c].find((x) => x && marksFor(q, x) === out.marks) ?? a ?? b!, placed = a?.page ? a : b?.page ? b : used, blank = used.status === "unanswered";
    const spot = (y: number, n: number) => (geo[n - 1] ? toOriginal(geo[n - 1], 0.9, y) : { x: 0.9, y });
    const end = placed.page ? spot(placed.bottom, placed.end_page) : { x: 0, y: 0 }, start = placed.page && placed.page === placed.end_page ? spot(placed.top, placed.page).y : 0;
    const extra = out.review && j && "skipped" in j ? ` (no third check: ${j.skipped})` : "";
    const where = !placed.page ? [] : Array.from({ length: Math.min(3, Math.max(0, placed.end_page - placed.page) + 1) }, (_, i) => { const n = placed.page + i;
      return { page: n, top: n === placed.page ? spot(placed.top, n).y : 0, bottom: n === placed.end_page ? spot(placed.bottom, n).y : 1 }; });
    detail.push({ question_id: q.id, where, max: q.marks, final: out.marks, by: out.by, disputed: why, review: out.review ? (q.diagram ? out.review : `${out.review}${extra}`) : null,
      examiners: ([["grader", a], ["checker", b], ["judge", c]] as const).flatMap(([role, x]) => (x ? [{ role: role === "judge" && !strong ? "close" : role, model: MODELS[role === "judge" && !strong ? SETUP.grader : SETUP[role]!].label, marks: marksFor(q, x), status: x.status, quote: x.quote, criteria_met: x.criteria_met, reason: x.reason, page: role === "judge" ? null : x.page }] : [])) });
    const right = q.type === "mcq" && q.correct_option !== null ? out.marks >= q.marks : null;
    return { question_id: q.id, attempted: !blank, transcription: used.quote,
      steps: q.criteria.map((k) => ({ step: k.text, max_marks: k.marks, awarded: !blank && (right ?? used.criteria_met.includes(k.id)) ? k.marks : 0, comment: "" })),
      marks_awarded: out.marks, max_marks: q.marks, feedback: used.feedback, confidence: out.review ? "low" as const : out.by === "grader" ? "high" as const : "medium" as const,
      mistake_type: out.marks >= q.marks ? "none" as const : blank ? "not_attempted" as const : used.mistake === "none" || used.mistake === "not_attempted" ? "incomplete" as const : used.mistake,
      mistake_note: out.marks >= q.marks || blank ? "" : used.reason, location: { page: blank ? 0 : placed.end_page, top: start, bottom: end.y, mark_x: end.x, mark_y: end.y }, annotations: [],
      ai_marks: out.marks, needs_review: Boolean(out.review), check_note: !out.review ? "" : q.diagram ? "Diagram question: please mark this one yourself." : `Please check: ${WHY[why[0]] ?? "the examiners disagreed"}.` };
  });
  return { r, questions, detail };
}
function finish(s: Sheet) {
  stage("working out the score");
  const { r, questions, detail } = outcome(s);
  const review = questions.filter((q) => q.needs_review).length, score = sheetTotal(questions.map((q) => q.marks_awarded)), max = s.qs.reduce((t, q) => t + q.marks, 0), cost = committedInr(r.id);
  const ev = { student_name_on_sheet: null, questions, overall_feedback: "", strengths: [], gaps: [], meta: { mode: MODE_ID, model: SETUP.grader, recheck_model: SETUP.judge, marked_at: new Date().toISOString(), grading: "whole", pages: json<string[]>(r.files, []).length } } as unknown as SheetEvaluation;
  checkStopped();
  stage("saving");
  together(() => {
    const now = one<{ files: string }>("SELECT files FROM attempts WHERE id = ?", r.attempt_id);
    if (now?.files !== r.files) throw new PermanentError("The pages were changed while this sheet was being marked. Mark it again.", "PAGE_MISSING");
    run("UPDATE attempts SET status = 'evaluated', error = NULL, error_code = NULL, error_ref = NULL, evaluation = ?, score = ?, max_score = ?, reviewed = 0, evaluated_at = CURRENT_TIMESTAMP WHERE id = ?", JSON.stringify(ev), score, max, r.attempt_id);
    run("UPDATE b5_runs SET state = ?, detail = ?, error = NULL, finished_at = CURRENT_TIMESTAMP WHERE id = ?", review ? "needs_review" : "done", JSON.stringify(detail), r.id);
  });
  // As in the other modes: a re-marked sheet gets a fresh Fix-it plan if results are already out.
  if (one("SELECT 1 FROM practice_sets WHERE attempt_id = ?", r.attempt_id)) {
    run("DELETE FROM practice_sets WHERE attempt_id = ?", r.attempt_id);
    const out = one<{ id: string }>("SELECT t.id FROM tests t JOIN attempts a ON a.test_id = t.id WHERE a.id = ? AND t.results_published = 1", r.attempt_id);
    if (out) queuePracticeForTest(out.id, [r.attempt_id]);
  }
  log.info("b5.done", { run: r.id, attempt: r.attempt_id, org: r.org_id, inr: Math.round(cost * 100) / 100, review, questions: s.qs.length });
  if (cost > CAP_INR) log.error("b5.over_limit", { run: r.id, inr: cost }); // a provider counted more tokens than its documented maximum
}

function sheetOf(r: RunRow, settling = false): Sheet | null {
  const t = one<any>("SELECT t.id, p.subject, p.marking_notes FROM attempts a JOIN tests t ON t.id = a.test_id JOIN question_papers p ON p.id = t.paper_id WHERE a.id = ?", r.attempt_id);
  if (!t) return null;
  const masks = boxesOf(t.id);
  if (!masks.length) throw new PermanentError("The name box isn't marked for this test, so nothing was sent.", "B5_NOT_READY");
  return new Sheet(r, json<RunQuestion[]>(r.questions, []), masks, t.subject, t.marking_notes, settling);
}
/** Takes a run as far as it can go now: to the end, or until Claude's batch has to be waited for. */
async function advance(r: RunRow) {
  const s = sheetOf(r); if (!s) return { skipped: "test deleted" };
  if (r.state === "queued") setState(r.id, "grading");
  const a = await examine(s, "grader"), b = await examine(s, "checker"); // the second is read while the first waits in Claude's batch queue
  const waiting = a === "waiting" || b === "waiting" || (await judge(s)) === "waiting";
  if (!waiting) { finish(s); return { done: true }; }
  checkStopped();
  // Look again soon at first, then every two minutes. The number makes sure only one job carries the run on.
  together(() => {
    if (run("UPDATE b5_runs SET step = step + 1 WHERE id = ? AND step = ?", r.id, r.step).changes)
      next(r.attempt_id, r.org_id, r.id, r.step + 1, r.step < 10 ? POLL() : POLL() * 4);
  });
  return { waiting: true };
}
/** Runs being worked on in this server right now. Two jobs for one run would each take the other's request for a lost one. */
const working = new Set<string>();
registerJob<{ run_id: string; step: number }>("b5_step", {
  concurrency: Math.max(1, Number(process.env.B5_CONCURRENCY ?? 4)),
  describe: ({ run_id }) => `Budget ₹5 marking ${run_id}`,
  run: async ({ run_id, step }) => {
    const r = load(run_id);
    if (!r || r.step !== step || !["queued", "grading", "checking"].includes(r.state)) return { skipped: "already handled" };
    if (working.has(run_id)) throw new AppError("B5_IN_PROGRESS", "This sheet is already being worked on.", { retryable: true, busy: true }); // look again later
    working.add(run_id);
    try { return await advance(r); } finally { working.delete(run_id); }
  },
  onRetry: ({ run_id }, message, _job, wait) => { const r = load(run_id); if (r) run("UPDATE attempts SET error = ? WHERE id = ? AND status = 'evaluating'", `${message} Trying again in about ${Math.max(1, Math.round(wait))} s.`, r.attempt_id); },
  onFail: ({ run_id }, _message, _job, info) => {
    const r = load(run_id); if (!r) return;
    const text = `${info.message}${info.stage ? ` (while ${info.stage})` : ""} · ref ${info.errorId}`;
    run("UPDATE b5_runs SET state = 'failed', error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?", text, r.id);
    run("UPDATE attempts SET status = 'failed', error = ?, error_code = ?, error_ref = ? WHERE id = ?", text, info.code, info.errorId, r.attempt_id);
    refund(r.org_id, r.charge_ref, "Refund: the sheet couldn't be marked");
  },
});

// ---- Settling what is left on a sheet that is already marked, with what is left of its ₹5 ----
const settleKey = (attemptId: string) => `b5settle:${attemptId}`;
/** Answers still waiting for the teacher that a further look, or the current rules, could settle. */
export function settleable(r: RunRow, waiting: string[]): string[] {
  const A = readsOf(r.grader), B = readsOf(r.checker), J = json<Judged>(r.judge, {}), qs = json<RunQuestion[]>(r.questions, []), looked = new Set(callsOf(r.id).filter((c) => c.call_key.startsWith("close:")).map((c) => Number(c.call_key.split(":")[1])));
  return qs.filter((q, i) => { const j = J[q.id], { read, strong } = thirdOf(j);
    return waiting.includes(q.id) && !q.diagram && (!j || "skipped" in j ? j?.skipped !== NOT_FOUND && !looked.has(i) : !decide(q, A.get(q.id) ?? null, B.get(q.id) ?? null, read, strong).review); }).map((q) => q.id);
}
export const settleState = (attemptId: string) => { const j = latestJob(settleKey(attemptId)), busy = Boolean(j && ["queued", "processing"].includes(j.status)); return { busy, error: !busy && j?.status === "failed" ? j.last_error : null }; };
export const startSettling = (r: RunRow) => enqueueJob("b5_settle", { run_id: r.id }, { orgId: r.org_id, dedupeKey: settleKey(r.attempt_id), maxAttempts: 3 });
registerJob<{ run_id: string }>("b5_settle", {
  concurrency: 2, describe: ({ run_id }) => `Budget ₹5 settling ${run_id}`,
  run: async ({ run_id }) => {
    const r = load(run_id), current = () => { const a = one<any>("SELECT status, files, evaluation FROM attempts WHERE id = ?", r!.attempt_id), last = one<{ id: string }>("SELECT id FROM b5_runs WHERE attempt_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", r!.attempt_id);
      const ev = json<any>(a?.evaluation, null); return a?.status === "evaluated" && a.files === r!.files && ev?.meta?.mode === MODE_ID && last?.id === r!.id ? ev : null; };
    const gone = () => new PermanentError("This sheet has been marked again or changed, so nothing was settled.", "B5_NOT_READY");
    if (!r || !current()) throw gone();
    if (working.has(run_id)) throw new AppError("B5_IN_PROGRESS", "This sheet is already being worked on.", { retryable: true, busy: true });
    working.add(run_id);
    try {
      const s = sheetOf({ ...r, speed: "instant" }, true); if (!s) throw gone();
      const todo = settleable(r, current().questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id)), J = json<Judged>(r.judge, {});
      for (const q of s.qs) { const j = J[q.id]; if (j && "skipped" in j) { if (todo.includes(q.id)) delete J[q.id]; } } // looked at once more; the rest keep their reason
      run("UPDATE b5_runs SET judge = ? WHERE id = ?", JSON.stringify(J), r.id);
      await judge(s);
      checkStopped();
      const out = outcome(s), ev = current(); if (!ev) throw gone();
      const fresh = new Map(out.questions.map((q) => [q.question_id, q])), was = json<any[]>(load(r.id)!.detail, []), now = new Map((out.detail as any[]).map((d) => [d.question_id, d])), open = new Set(ev.questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id));
      ev.questions = ev.questions.map((q: any) => (open.has(q.question_id) ? fresh.get(q.question_id) ?? q : q)); // what the teacher has decided stays
      const left = ev.questions.filter((q: any) => q.needs_review).length;
      together(() => {
        run("UPDATE attempts SET evaluation = ?, score = ? WHERE id = ?", JSON.stringify(ev), sheetTotal(ev.questions.map((q: any) => q.marks_awarded)), r.attempt_id);
        run("UPDATE b5_runs SET state = ?, detail = ? WHERE id = ?", left ? "needs_review" : "done", JSON.stringify(was.map((d) => (open.has(d.question_id) ? now.get(d.question_id) ?? d : d))), r.id);
      });
      log.info("b5.settled", { run: r.id, before: open.size, left, inr: Math.round(committedInr(r.id) * 100) / 100 });
      return { left };
    } finally { working.delete(run_id); }
  },
});
