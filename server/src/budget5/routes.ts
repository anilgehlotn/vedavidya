// The API behind Budget ₹5's screens. Everything is hidden (404) unless the app owner has switched it on.
import { Router, type NextFunction, type Request, type Response } from "express";
import sharp from "sharp";
import { z } from "zod";
import { all, db, json, one, run, uid } from "../db.js";
import { adminOnly, staff } from "../auth.js";
import { charge, refund, requireCredits } from "../lib/credits.js";
import { PermanentError } from "../lib/jobs.js";
import { storage } from "../lib/storage.js";
import { rateLimit } from "../ratelimit.js";
import { isSuperAdmin, superAdmin } from "../routes/admin.js";
import { CAP_INR, DEFAULT_USD_INR, MODE_ID, MODE_NAME, MODELS, PROVIDERS, SETUP, type ProviderId } from "./config.js";
import { makeCriteria, paperOf } from "./criteria.js";
import { boxesOf, hasConsent, paperHash, settleable, settleState, startProblem, startRun, startSettling } from "./engine.js";
import { preparePage } from "./images.js";
import { availability, keyFor, keyStatus, missingKey, orgKey, orgKeyStatus, orgKeyTested, removeOrgKey, saveKey, saveOrgKey, sharedKey } from "./keys.js";
import { usdInr } from "./money.js";
import type { RunQuestion } from "./prompts.js";
import { zaiTest } from "./providers.js";
import { criteriaProblems, hasChoice, sheetTotal } from "./rules.js";

export const budget5Routes = Router();
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
const setSetting = (key: string, value: string) => run("INSERT INTO platform_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
const visible = (userId: string) => { const a = availability(); return ((a === "on" || a === "own") && !one("SELECT 1 FROM users u JOIN orgs o ON o.id = u.org_id WHERE u.id = ? AND o.is_demo = 1", userId)) || (a === "test" && isSuperAdmin(userId)); };
const only = (req: Request, res: Response, next: NextFunction) => (visible(req.user!.id) ? next() : res.status(404).json({ error: "Not found" }));
const chosen = (orgId: string) => one<{ value: string }>("SELECT value FROM platform_settings WHERE key = ?", `budget5_org:${orgId}`)?.value === "1";
/** True when this person's marking button should use Budget ₹5. With it off (or in owner-only testing), the old modes run as before. */
export const budget5Chosen = (req: Request) => chosen(req.user!.org_id) && visible(req.user!.id);
const creditPrice = () => { const v = Number(one<{ value: string }>("SELECT value FROM platform_settings WHERE key = 'budget5_credits'")?.value ?? 0.5); return Number.isFinite(v) && v >= 0 ? v : 0.5; };

function info(req: Request) {
  const org = req.user!.org_id, z = orgKeyStatus(org);
  return { visible: true, chosen: chosen(req.user!.org_id), missing: missingKey(req.user!.org_id), name: MODE_NAME, text: "Haiku + GLM, up to ₹5 per student", cap: CAP_INR, credits: creditPrice(), testing: availability() === "test",
    keys: req.user!.role === "admin" ? { claude: Boolean(keyFor("claude", org)), zai: { ...z, shared: !z.saved && Boolean(keyFor("zai", org)) } } : null };
}
budget5Routes.get("/budget5", staff, (req, res) => { res.json(visible(req.user!.id) ? info(req) : { visible: false }); });
const Key = z.string().trim().min(16, "that key is too short").max(300).regex(/^[\x21-\x7e]+$/, "that doesn't look like a key");
const orgKeyLimit = rateLimit("b5-org-key", 10, 10 * 60_000, (r) => r.user?.org_id ?? r.ip ?? "?");
/** Tries the institute's key on a made-up page. The result is dropped if the key was replaced meanwhile. */
async function testOrgKey(org: string) {
  const key = orgKey(org); if (!key) return;
  const problem = await zaiTest(key, SETUP.checker); if (orgKey(org) === key) orgKeyTested(org, problem);
}
budget5Routes.put("/budget5/key", adminOnly, only, orgKeyLimit, wrap(async (req, res) => {
  const { key } = z.object({ key: Key }).parse(req.body);
  if (/^sk-ant-/.test(key)) return res.status(400).json({ error: "That is a Claude key. Paste the key from z.ai here." });
  saveOrgKey(req.user!.org_id, key, req.user!.id); await testOrgKey(req.user!.org_id); res.json(info(req));
}));
budget5Routes.post("/budget5/key/test", adminOnly, only, orgKeyLimit, wrap(async (req, res) => {
  if (!orgKey(req.user!.org_id)) return res.status(400).json({ error: "No Z.ai key saved yet." });
  await testOrgKey(req.user!.org_id); res.json(info(req));
}));
budget5Routes.delete("/budget5/key", adminOnly, only, (req, res) => {
  removeOrgKey(req.user!.org_id);
  if (missingKey(req.user!.org_id)) setSetting(`budget5_org:${req.user!.org_id}`, "0"); // back to the normal mode, so marking keeps working
  res.json(info(req));
});
budget5Routes.put("/budget5/choose", adminOnly, only, (req, res) => {
  const { on } = z.object({ on: z.boolean() }).parse(req.body), missing = missingKey(req.user!.org_id);
  if (on && missing) return res.status(400).json({ error: `${missing}.` });
  const failed = orgKeyStatus(req.user!.org_id).test_error;
  if (on && failed) return res.status(400).json({ error: `The Z.ai key doesn't work yet: ${failed}` });
  setSetting(`budget5_org:${req.user!.org_id}`, on ? "1" : "0"); // the institute's normal mode is left as it is
  res.json({ chosen: on });
});

// ---- Owner: providers and switches ----
const providerList = () => ({ availability: availability(), usd_inr: usdInr(), default_usd_inr: DEFAULT_USD_INR, cap: CAP_INR,
  roles: (Object.entries(SETUP) as [string, string | null][]).map(([role, m]) => ({ role, model: m && MODELS[m].label })),
  providers: PROVIDERS.map((p) => ({ id: p.id, label: p.label, base_url: p.baseUrl, state: p.state, note: p.note, ...keyStatus(p.id) })) });
const keyLimit = rateLimit("b5-key", 20, 10 * 60_000, (r) => r.user?.id ?? r.ip ?? "?");
const usable = (id: string) => PROVIDERS.find((p) => p.id === id && p.state === "ready");
budget5Routes.get("/admin/providers", superAdmin, (_req, res) => res.json(providerList()));
budget5Routes.put("/admin/providers/:id", superAdmin, keyLimit, (req, res) => {
  const p = usable(String(req.params.id)); if (!p) return res.status(400).json({ error: PROVIDERS.find((x) => x.id === req.params.id)?.note ?? "Unknown provider" });
  const b = z.object({ key: Key.optional(), enabled: z.boolean().optional() }).parse(req.body);
  if (b.key) saveKey(p.id, b.key, req.user!.id);
  if (b.enabled !== undefined) run("UPDATE b5_keys SET enabled = ? WHERE provider = ?", b.enabled ? 1 : 0, p.id);
  res.json(providerList());
});
budget5Routes.post("/admin/providers/:id/test", superAdmin, keyLimit, wrap(async (req, res) => {
  const p = usable(String(req.params.id)); if (!p) return res.status(400).json({ error: "This provider can't be tested yet." });
  const key = sharedKey(p.id); if (!key) return res.status(400).json({ error: "Save the key and switch it on first." });
  const problem = await zaiTest(key, SETUP.checker);
  run("UPDATE b5_keys SET tested_at = CURRENT_TIMESTAMP, test_error = ? WHERE provider = ?", problem, p.id);
  res.json(providerList());
}));
budget5Routes.delete("/admin/providers/:id", superAdmin, (req, res) => { run("DELETE FROM b5_keys WHERE provider = ?", String(req.params.id) as ProviderId); res.json(providerList()); });
budget5Routes.put("/admin/budget5", superAdmin, (req, res) => {
  const b = z.object({ availability: z.enum(["off", "test", "own", "on"]).optional(), usd_inr: z.number().min(50).max(200).optional() }).parse(req.body);
  if (b.availability) setSetting("budget5_enabled", b.availability);
  if (b.usd_inr) setSetting("budget5_usd_inr", String(b.usd_inr));
  res.json(providerList());
});

// ---- Criteria ----
const getPaper = (req: Request) => paperOf(String(req.params.id), req.user!.org_id);
function criteriaView(paper: NonNullable<ReturnType<typeof getPaper>>) {
  const c = one<any>("SELECT * FROM b5_criteria WHERE paper_id = ?", paper.id), questions = json<RunQuestion[]>(c?.questions ?? null, []);
  return { paper: { id: paper.id, title: paper.title }, state: c?.state ?? "none", error: c?.error ?? null, cost_inr: c?.cost_inr ?? 0, approved_at: c?.approved_at ?? null, outdated: Boolean(c) && c.paper_hash !== paperHash(paper.sections),
    questions: questions.map((q) => ({ id: q.id, type: q.type, text: q.text, marks: q.marks, diagram: q.diagram, unit: q.unit, numeric_answer: q.numeric_answer, choice: hasChoice(q.text), criteria: q.criteria, problems: criteriaProblems(q) })) };
}
budget5Routes.get("/papers/:id/criteria", staff, only, (req, res) => { const p = getPaper(req); return p ? res.json(criteriaView(p)) : res.status(404).json({ error: "Not found" }); });
budget5Routes.post("/papers/:id/criteria", staff, only, rateLimit("b5-criteria", 20, 60 * 60_000, (r) => r.user?.org_id ?? "?"), (req, res) => {
  const p = getPaper(req); if (!p) return res.status(404).json({ error: "Not found" });
  if (!["draft", "approved"].includes(p.status) || !p.sections.some((s) => s.questions.length)) return res.status(400).json({ error: "The question paper isn't ready yet." });
  const missing = !keyFor("claude", req.user!.org_id); if (missing) return res.status(400).json({ error: "The Claude key is needed for this." });
  makeCriteria(p.id, req.user!.org_id); res.json(criteriaView(p));
});
budget5Routes.put("/papers/:id/criteria", staff, only, (req, res) => {
  const p = getPaper(req); if (!p) return res.status(404).json({ error: "Not found" });
  const b = z.object({ approve: z.boolean(), questions: z.array(z.object({ id: z.string(), diagram: z.boolean(), unit: z.string().trim().max(30).nullable(),
    criteria: z.array(z.object({ text: z.string().trim().min(1, "every criterion needs a text").max(500), marks: z.union([z.literal(0.5), z.literal(1)]) })).max(60) })).max(300) }).parse(req.body);
  const c = one<any>("SELECT * FROM b5_criteria WHERE paper_id = ?", p.id);
  if (!c || c.state === "making") return res.status(409).json({ error: "The criteria are still being written. Try again in a minute." });
  if (c.paper_hash !== paperHash(p.sections)) return res.status(409).json({ error: "The question paper has changed since. Write the criteria again." });
  const qs = json<RunQuestion[]>(c.questions, []).map((q) => { const e = b.questions.find((x) => x.id === q.id); // marks, text and answers always come from the paper
    return e ? { ...q, diagram: e.diagram, unit: e.unit || null, criteria: e.criteria.map((k, i) => ({ id: i < 26 ? String.fromCharCode(97 + i) : `z${i}`, ...k })) } : q; });
  const bad = qs.findIndex((q) => criteriaProblems(q).length);
  if (b.approve && bad >= 0) return res.status(400).json({ error: `Question ${bad + 1} ${criteriaProblems(qs[bad])[0]}.` });
  run("UPDATE b5_criteria SET questions = ?, state = 'ready', error = NULL, approved_by = ?, approved_at = CASE WHEN ? THEN CURRENT_TIMESTAMP END, updated_at = CURRENT_TIMESTAMP WHERE paper_id = ?", JSON.stringify(qs), b.approve ? req.user!.id : null, b.approve ? 1 : 0, p.id);
  res.json(criteriaView(p));
});

// ---- One test: what is ready, name box, permission, marking, cost ----
const testOf = (req: Request) => one<{ id: string; paper_id: string | null }>("SELECT id, paper_id FROM tests WHERE id = ? AND org_id = ?", String(req.params.id), req.user!.org_id);
const sheetsOf = (testId: string) => all<any>("SELECT a.id, a.student_id, a.status, a.files, a.reviewed, u.name FROM attempts a JOIN users u ON u.id = a.student_id WHERE a.test_id = ? ORDER BY u.name", testId);
budget5Routes.get("/tests/:id/budget5", staff, only, (req, res) => {
  const t = testOf(req); if (!t) return res.status(404).json({ error: "Not found" });
  const paper = t.paper_id ? paperOf(t.paper_id, req.user!.org_id) : null, view = paper ? criteriaView(paper) : null, spent = new Map(all<any>("SELECT c.attempt_id id, sum(coalesce(c.cost_inr, c.reserved_inr)) inr FROM b5_calls c JOIN attempts a ON a.id = c.attempt_id WHERE a.test_id = ? GROUP BY c.attempt_id", t.id).map((r) => [r.id, r.inr as number]));
  let answers = 0, toTeacher = 0;
  const sheets = sheetsOf(t.id).map((a) => {
    const r = one<any>("SELECT id, state, notes, error, detail FROM b5_runs WHERE attempt_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", a.id);
    for (const q of json<{ review: string | null }[]>(r?.detail ?? null, [])) { answers++; if (q.review) toTeacher++; }
    return { id: a.id, student_id: a.student_id, name: a.name, pages: json<string[]>(a.files, []).length, consent: hasConsent(a.student_id), state: r?.state === "needs_review" && a.reviewed ? "done" : r?.state ?? null, notes: json<string[]>(r?.notes ?? null, []), error: r?.error ?? null,
      cost_inr: r ? one<{ t: number | null }>("SELECT sum(coalesce(cost_inr, reserved_inr)) t FROM b5_calls WHERE run_id = ?", r.id)?.t ?? 0 : null };
  });
  res.json({ chosen: chosen(req.user!.org_id), missing: missingKey(req.user!.org_id), paper_id: t.paper_id, criteria: !view || view.state === "none" ? "none" : view.outdated ? "outdated" : view.state === "making" ? "making" : view.approved_at ? "approved" : "waiting",
    boxes: boxesOf(t.id), instant: Boolean(one<{ i: number }>("SELECT instant i FROM b5_tests WHERE test_id = ?", t.id)?.i), cap: CAP_INR, sheets, review: { answers, to_teacher: toTeacher }, credits: creditPrice(),
    cost: { marking_inr: [...spent.values()].reduce((x, y) => x + y, 0), paper_inr: view?.cost_inr ?? 0 } });
});
const Box = z.object({ page: z.enum(["first", "all"]), x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0.02).max(1), h: z.number().min(0.01).max(1) });
budget5Routes.put("/tests/:id/budget5", staff, only, (req, res) => {
  const t = testOf(req); if (!t) return res.status(404).json({ error: "Not found" });
  const b = z.object({ boxes: z.array(Box).min(1).max(6).optional(), instant: z.boolean().optional() }).parse(req.body);
  run("INSERT OR IGNORE INTO b5_tests (test_id) VALUES (?)", t.id);
  if (b.boxes) run("UPDATE b5_tests SET boxes = ?, saved_by = ?, saved_at = CURRENT_TIMESTAMP WHERE test_id = ?", JSON.stringify(b.boxes), req.user!.id, t.id);
  if (b.instant !== undefined) run("UPDATE b5_tests SET instant = ? WHERE test_id = ?", b.instant ? 1 : 0, t.id);
  res.json({ ok: true });
});
/** Exactly what an examiner would receive for this page, so the teacher can check that the name is hidden. */
budget5Routes.get("/attempts/:id/budget5/hidden/:n", staff, only, wrap(async (req, res) => {
  const a = sheet(req), n = Number(req.params.n), f = a && json<string[]>(a.files, [])[n - 1]; if (!a || !f) return res.status(404).json({ error: "Not found" });
  res.type("jpeg").set("Cache-Control", "no-store").send((await preparePage(f, n, boxesOf(a.test_id))).jpeg);
}));
budget5Routes.put("/budget5/permission", staff, only, (req, res) => {
  const b = z.object({ student_ids: z.array(z.string()).min(1).max(1000), given: z.boolean(), note: z.string().trim().max(300).default("") }).parse(req.body);
  const ids = b.student_ids.filter((id) => one("SELECT 1 FROM users WHERE id = ? AND org_id = ? AND role = 'student'", id, req.user!.org_id));
  for (const id of ids) if (b.given) run(`INSERT INTO b5_consent (student_id, recorded_by, note) VALUES (?,?,?) ON CONFLICT(student_id) DO UPDATE SET recorded_by = excluded.recorded_by, note = excluded.note, given_at = CURRENT_TIMESTAMP, withdrawn_at = NULL`, id, req.user!.id, b.note);
    else run("UPDATE b5_consent SET withdrawn_at = CURRENT_TIMESTAMP WHERE student_id = ? AND withdrawn_at IS NULL", id);
  res.json({ saved: ids.length });
});
/** Replaces the normal marking request while Budget ₹5 is chosen (called from POST /tests/:id/evaluate). */
export function budget5Evaluate(req: Request, res: Response) {
  const t = testOf(req); if (!t) return res.status(404).json({ error: "Test not found" });
  const pick = z.array(z.string()).max(1000).optional().parse(req.body?.attempt_ids) ?? null, allowed = pick ? ["uploaded", "failed", "evaluated"] : ["uploaded", "failed"];
  const sheets = sheetsOf(t.id).filter((a) => allowed.includes(a.status) && json<string[]>(a.files, []).length && (!pick || pick.includes(a.id)));
  const ready: string[] = [], waiting: { name: string; why: string }[] = [];
  for (const a of sheets) { const why = startProblem(a.id); if (why) waiting.push({ name: a.name, why }); else ready.push(a.id); }
  if (!ready.length && waiting.length) return res.status(400).json({ error: `Budget ₹5: ${waiting[0].why}` });
  const org = req.user!.org_id, price = creditPrice(), speed = one<{ i: number }>("SELECT instant i FROM b5_tests WHERE test_id = ?", t.id)?.i ? "instant" as const : "batch" as const;
  requireCredits(org, price * ready.length);
  let queued = 0;
  for (const id of ready) {
    const ref = charge(org, "mark_sheet", `mark:${id}:${uid("c")}`, { amount: price, userId: req.user!.id, note: `Marking an answer sheet (${MODE_NAME})` });
    try { const r = startRun({ attemptId: id, speed, userId: req.user!.id, chargeRef: ref }); if (r.already) refund(org, ref, "Refund: already being marked"); else queued++; }
    catch (e) { refund(org, ref, "Refund: the sheet couldn't be marked"); if (!(e instanceof PermanentError)) throw e; waiting.push({ name: "", why: e.message }); }
  }
  res.json({ queued, waiting });
}

// ---- Teacher review ----
const sheet = (req: Request) => one<any>("SELECT a.*, t.org_id, t.paper_id FROM attempts a JOIN tests t ON t.id = a.test_id WHERE a.id = ? AND t.org_id = ?", String(req.params.id), req.user!.org_id);
const lastRun = (attemptId: string) => one<any>("SELECT * FROM b5_runs WHERE attempt_id = ? AND state IN ('needs_review','done') ORDER BY created_at DESC, rowid DESC LIMIT 1", attemptId);
/** The run whose marks are on the sheet now, or null when another mode has marked it since. */
const shown = (a: any) => ((json<any>(a.evaluation, null)?.meta?.mode === MODE_ID && a.status === "evaluated") ? lastRun(a.id) : null);
budget5Routes.get("/attempts/:id/budget5", staff, only, (req, res) => {
  const a = sheet(req); if (!a) return res.status(404).json({ error: "Not found" });
  const r = shown(a); if (!r) return res.json({ marked: false });
  const ev = json<any>(a.evaluation, null), calls = all<any>("SELECT call_key, model, speed, state, cost_inr, reserved_inr, input_tokens, output_tokens, thinking_tokens, error FROM b5_calls WHERE run_id = ? ORDER BY id", r.id);
  const detail = json<any[]>(r.detail, []).map((d) => { const q = ev.questions.find((x: any) => x.question_id === d.question_id); return { ...d, criteria: json<RunQuestion[]>(r.questions, []).find((x) => x.id === d.question_id)?.criteria ?? [], marks: q?.marks_awarded ?? d.final, needs_review: Boolean(q?.needs_review) }; });
  const waiting = ev.questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id), job = settleState(a.id);
  res.json({ marked: true, settling: job.busy, settle_error: job.error, settleable: settleable(r, waiting).length, state: r.state, notes: json<string[]>(r.notes, []), cost_inr: calls.reduce((t, c) => t + (c.cost_inr ?? c.reserved_inr), 0), cap: CAP_INR, questions: detail,
    calls: calls.map((c) => ({ ...c, model: MODELS[c.model]?.label ?? c.model })),
    history: all("SELECT v.question_id, v.old_marks, v.new_marks, v.note, v.at, u.name AS teacher FROM b5_reviews v LEFT JOIN users u ON u.id = v.teacher_id WHERE v.attempt_id = ? ORDER BY v.id DESC", a.id) });
});
/** Lets the AI settle the answers that are left, with what is left of this sheet's ₹5. Marks the teacher has set stay. */
budget5Routes.post("/attempts/:id/budget5/settle", staff, only, (req, res) => {
  const a = sheet(req); if (!a) return res.status(404).json({ error: "Not found" });
  const r = shown(a); if (!r) return res.status(409).json({ error: "This sheet isn't marked with Budget ₹5 any more. Refresh the page." });
  const problem = missingKey(a.org_id); if (problem) return res.status(400).json({ error: `${problem}.` });
  if (!settleable(r, json<any>(a.evaluation, null).questions.filter((q: any) => q.needs_review).map((q: any) => q.question_id)).length) return res.status(400).json({ error: "The AI can't settle any more answers on this sheet. Please decide them yourself." });
  startSettling(r); res.json({ settling: true });
});
/** The student's own answer, cut from the original page. Only for staff. */
budget5Routes.get("/attempts/:id/budget5/crop/:q/:part", staff, only, wrap(async (req, res) => {
  const a = sheet(req), r = a && shown(a), w = json<any[]>(r?.detail ?? null, []).find((d) => d.question_id === req.params.q)?.where?.[Number(req.params.part)];
  const f = w && json<string[]>(r.files, [])[w.page - 1]; if (!f) return res.status(404).json({ error: "Not found" });
  const { data, info } = await sharp(await storage.read(f), { failOn: "none" }).rotate().resize({ width: 1400, height: 2000, fit: "inside", withoutEnlargement: true }).toBuffer({ resolveWithObject: true });
  const y0 = Math.max(0, Math.floor((Math.min(w.top, w.bottom) - 0.04) * info.height)), y1 = Math.min(info.height, Math.ceil((Math.max(w.top, w.bottom) + 0.04) * info.height));
  res.type("jpeg").set("Cache-Control", "private, max-age=300").send(await sharp(data).extract({ left: 0, top: y0, width: info.width, height: Math.max(1, y1 - y0) }).jpeg({ quality: 80 }).toBuffer());
}));
budget5Routes.post("/attempts/:id/budget5/review", staff, only, (req, res) => {
  const b = z.object({ question_id: z.string(), marks: z.number().finite(), note: z.string().trim().max(1000).optional() }).parse(req.body);
  const a = sheet(req); if (!a) return res.status(404).json({ error: "Not found" });
  const r = shown(a); if (!r) return res.status(409).json({ error: "This sheet isn't marked with Budget ₹5 any more. Refresh the page." });
  const ev = json<{ questions: any[] }>(a.evaluation, { questions: [] }), q = json<RunQuestion[]>(r.questions, []).find((x) => x.id === b.question_id), qe = ev.questions.find((x) => x.question_id === b.question_id);
  if (!q || !qe) return res.status(404).json({ error: "Question not found" });
  if (b.marks > q.marks || b.marks < -q.negative_marks || Math.round(b.marks * 4) !== b.marks * 4) return res.status(400).json({ error: `Marks must be between ${-q.negative_marks || 0} and ${q.marks}, in quarters at most.` });
  const old = qe.marks_awarded;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (b.marks !== old || b.note) run(`INSERT INTO grade_corrections (org_id, test_id, attempt_id, paper_id, question_id, question_text, question_type, max_marks, ai_marks, ai_criteria, ai_reason, ai_confidence, teacher_marks, teacher_note, model, page_refs, teacher_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, a.org_id, a.test_id, a.id, a.paper_id, q.id, q.text.slice(0, 4000), q.type, q.marks, qe.ai_marks ?? old, JSON.stringify(qe.steps ?? []), qe.mistake_note || null, qe.confidence, b.marks, b.note || null, MODE_ID, JSON.stringify({ pages: json(r.files, []), location: qe.location }), req.user!.id);
    run("INSERT INTO b5_reviews (org_id, attempt_id, run_id, question_id, ai_marks, old_marks, new_marks, note, teacher_id) VALUES (?,?,?,?,?,?,?,?,?)", a.org_id, a.id, r.id, q.id, qe.ai_marks ?? old, old, b.marks, b.note || null, req.user!.id);
    if (b.marks !== old) { qe.marks_awarded = b.marks; qe.teacher_override = true; }
    if (b.note) qe.teacher_note = b.note;
    qe.needs_review = false; qe.check_note = "";
    if (b.marks >= q.marks) { qe.mistake_type = "none"; qe.mistake_note = ""; } else if (qe.attempted && qe.mistake_type === "none") qe.mistake_type = "incomplete";
    const left = ev.questions.filter((x) => x.needs_review).length, score = sheetTotal(ev.questions.map((x) => x.marks_awarded));
    run("UPDATE attempts SET evaluation = ?, score = ?, reviewed = ? WHERE id = ?", JSON.stringify(ev), score, left ? 0 : 1, a.id);
    run("UPDATE b5_runs SET state = ? WHERE id = ?", left ? "needs_review" : "done", r.id);
    db.exec("COMMIT"); res.json({ score, left });
  } catch (e) { db.exec("ROLLBACK"); throw e; }
});
