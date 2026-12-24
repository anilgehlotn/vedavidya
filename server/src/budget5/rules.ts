// Budget ₹5's rules: what a model must answer, adding up marks, checking sums in code, and deciding what is disputed.
// No AI here. The models only say which criteria are met; the marks always come from this file.
import { z } from "zod";

export const Criterion = z.object({ id: z.string().min(1), text: z.string().min(1), marks: z.union([z.literal(0.5), z.literal(1)]) });
export interface B5Question { id: string; type: "mcq" | "numeric" | "short" | "long"; marks: number; negative_marks: number; diagram: boolean;
  correct_option: number | null; numeric_answer: number | null; /** e.g. "m/s"; null when no unit is needed. */ unit: string | null; criteria: z.infer<typeof Criterion>[] }

/** Does the question offer a choice ("OR")? Only a capital OR, or one alone on its line, so that an ordinary "or" doesn't count. */
export const hasChoice = (text: string) => /(^|[\s.?!)(])OR(?=$|[\s:(])/.test(text) || /^\s*\(?(or|अथवा|या)\)?\s*$/im.test(text);
/** Problems that stop a set of criteria from being approved. */
export function criteriaProblems(q: B5Question): string[] {
  const out: string[] = [], total = q.criteria.reduce((t, c) => t + c.marks, 0);
  if (!q.criteria.length) out.push("has no criteria");
  if (q.criteria.some((c) => !Criterion.safeParse(c).success)) out.push("has a criterion that isn't worth 0.5 or 1 mark");
  if (new Set(q.criteria.map((c) => c.id)).size !== q.criteria.length) out.push("has two criteria with the same id");
  if (Math.abs(total - q.marks) > 1e-9) out.push(`has criteria worth ${total}, but the question is worth ${q.marks}`);
  return out;
}

export const Read = z.object({
  question_id: z.string(), /** Where the answer starts and ends. */ page: z.number().int().min(0), end_page: z.number().int().min(0), status: z.enum(["answered", "partial", "unanswered", "unreadable"]),
  quote: z.string(), criteria_met: z.array(z.string()), final_answer: z.string().nullable(), option: z.number().int().nullable(),
  top: z.number().min(0).max(1), bottom: z.number().min(0).max(1), reason: z.string(), feedback: z.string(),
  mistake: z.enum(["none", "concept", "careless", "incomplete", "presentation", "not_attempted"]),
});
export type Read = z.infer<typeof Read>;
const Reads = z.object({ questions: z.array(Read) });

/** Reads a model's reply. Anything missing, extra, repeated or impossible is an error, never quietly repaired. */
export function parseReads(text: string, questions: B5Question[], pages: number): { ok: true; reads: Map<string, Read> } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { return { ok: false, error: "not valid JSON" }; }
  const r = Reads.safeParse(raw);
  if (!r.success) return { ok: false, error: `wrong shape at ${r.error.issues[0]?.path.join(".") || "the top"}` };
  const reads = new Map<string, Read>(), byId = new Map(questions.map((q) => [q.id, q]));
  for (const x of r.data.questions) {
    const q = byId.get(x.question_id);
    if (!q) return { ok: false, error: `unknown question ${x.question_id}` };
    if (reads.has(x.question_id)) return { ok: false, error: `question ${x.question_id} answered twice` };
    if (new Set(x.criteria_met).size !== x.criteria_met.length || x.criteria_met.some((c) => !q.criteria.some((k) => k.id === c))) return { ok: false, error: `bad criteria for ${x.question_id}` };
    const written = x.status === "answered" || x.status === "partial";
    if (x.page > pages || x.end_page > pages || (written && (x.page < 1 || x.end_page < x.page || (x.end_page === x.page && x.bottom <= x.top)))) return { ok: false, error: `bad position for ${x.question_id}` };
    if (!written && x.criteria_met.length) return { ok: false, error: `marks for an ${x.status} answer: ${x.question_id}` };
    reads.set(x.question_id, x);
  }
  const missing = questions.find((q) => !reads.has(q.id));
  return missing ? { ok: false, error: `question ${missing.id} is missing` } : { ok: true, reads };
}

/** The mark for one read. Objective questions are decided by the answer key, not by the model's opinion. */
export function marksFor(q: B5Question, r: Read): number {
  if (r.status === "unanswered" || r.status === "unreadable") return 0;
  if (q.type === "mcq" && q.correct_option !== null) return r.option === null ? 0 : r.option === q.correct_option ? q.marks : -q.negative_marks;
  const got = q.criteria.reduce((t, c) => t + (r.criteria_met.includes(c.id) ? c.marks : 0), 0);
  if (q.type === "numeric" && got === 0) return -q.negative_marks;
  return Math.min(q.marks, got);
}

// ---- Checks in code ----
/** Works out a plain sum such as "340 × 2 / 4". Null when it isn't one. Never uses eval. */
export function calc(src: string): number | null {
  const s = src.replace(/[×·]/g, "*").replace(/÷/g, "/").replace(/[−–]/g, "-").replace(/\s+/g, "");
  if (!s || s.length > 80 || !/^[\d.+\-*/^()]+$/.test(s)) return null;
  let i = 0;
  const atom = (): number => {
    if (s[i] === "-") { i++; return -power(); }
    if (s[i] === "(") { i++; const v = sum(); if (s[i++] !== ")") throw 0; return v; }
    const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i)); if (!m) throw 0; i += m[0].length; return Number(m[0]);
  };
  const power = (): number => { const b = atom(); if (s[i] === "^") { i++; return b ** power(); } return b; };
  const product = (): number => { let v = power(); while (s[i] === "*" || s[i] === "/") { const op = s[i++], w = power(); v = op === "*" ? v * w : v / w; } return v; };
  const sum = (): number => { let v = product(); while (s[i] === "+" || s[i] === "-") { const op = s[i++], w = product(); v = op === "+" ? v + w : v - w; } return v; };
  try { const v = sum(); return i === s.length && Number.isFinite(v) ? v : null; } catch { return null; }
}
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.01 * Math.abs(b), 0.005);
/** Sums the student wrote that don't work out, e.g. "340 × 2 = 720". Rounding to 1% is accepted. */
export function wrongSums(quote: string): string[] {
  const out: string[] = [];
  for (const line of quote.split(/[\n;,]/)) {
    const parts = line.split("=").map((p) => p.trim());
    for (let k = 0; k + 1 < parts.length; k++) {
      const left = calc(parts[k]), right = /^-?[\d.]+(?!\s*[\d.*×/÷+^(-])/.exec(parts[k + 1].replace(/^[−–]/, "-"));
      if (left !== null && /[*×·/÷+^−–-]/.test(parts[k].slice(1)) && right && !near(Number(right[0]), left)) out.push(`${parts[k]} = ${right[0]}`);
    }
  }
  return out;
}
const unitKey = (u: string) => u.toLowerCase().replace(/\s+|\^|\.|·/g, "").replace(/²/g, "2").replace(/³/g, "3").replace(/⁻¹|-1/g, "/1").replace(/^(.+?)([a-z]+)\/1$/, "$1/$2")
  .replace(/metres?|meters?/g, "m").replace(/seconds?|secs?/g, "s").replace(/hertz/g, "hz").replace(/per/g, "/").replace(/ohms?/g, "ω");
/** Does the student's final answer have the expected value and unit? Null when it can't be read as a number. */
export function answerRight(q: B5Question, final: string | null): { value: boolean; unit: boolean } | null {
  if (q.numeric_answer === null || !final) return null;
  const m = /(-?\d[\d,]*\.?\d*(?:\s*[×x*]\s*10\s*\^?\s*-?\d+)?)\s*([^\d=]*[^=]*)$/.exec(final.replace(/[−–]/g, "-").trim());
  if (!m) return null;
  const sci = /^(-?[\d.]+)\s*[×x*]\s*10\s*\^?\s*(-?\d+)$/.exec(m[1].replace(/,/g, "")), v = sci ? Number(sci[1]) * 10 ** Number(sci[2]) : Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(v)) return null;
  return { value: near(v, q.numeric_answer), unit: !q.unit || unitKey(m[2]) === unitKey(q.unit) };
}
/** Marks that the code can show are doubtful: full marks for a wrong value, wrong unit or wrong sum, or none for a right value. */
export function codeCheck(q: B5Question, r: Read): string | null {
  if (r.status === "unanswered" || r.status === "unreadable" || q.type === "mcq") return null;
  const got = marksFor(q, r), a = answerRight(q, r.final_answer);
  if (a && got >= q.marks && !a.value) return "full marks, but the final answer is not the expected value";
  if (a && got >= q.marks && !a.unit) return "full marks, but the unit is missing or wrong";
  if (a?.value && got <= 0) return "no marks, but the final answer is the expected value";
  const sums = got >= q.marks ? wrongSums(r.quote) : [];
  return sums.length ? `full marks, but this sum is wrong: ${sums[0]}` : null;
}

// ---- Disputes ----
/** Smallest difference that counts as a dispute: half a mark up to 4 marks, one mark for bigger questions. */
export const disputeGap = (marks: number) => (marks <= 4 ? 0.5 : 1);
export type Reason = "marks_differ" | "code_check" | "unreadable" | "missing" | "wrong_place" | "one_reader";
export function disputes(q: B5Question, a: Read | null, b: Read | null): Reason[] {
  if (!a || !b) return ["one_reader"];
  const out = new Set<Reason>(), blank = (r: Read) => r.status === "unanswered";
  if (Math.abs(marksFor(q, a) - marksFor(q, b)) >= disputeGap(q.marks) - 1e-9) out.add("marks_differ");
  if (codeCheck(q, a) || codeCheck(q, b)) out.add("code_check");
  if (a.status === "unreadable" || b.status === "unreadable") out.add("unreadable");
  if (blank(a) !== blank(b)) out.add("missing");
  if (!blank(a) && !blank(b) && a.page && b.page && Math.abs(a.page - b.page) > 1) out.add("wrong_place");
  return [...out];
}

/** How far apart two examiners are, in marks. The widest disputes are looked at first. */
export const gapOf = (q: B5Question, a: Read | null, b: Read | null) => (a && b ? Math.abs(marksFor(q, a) - marksFor(q, b)) : q.marks);

export type Outcome = { marks: number; by: "grader" | "two_agree" | "judge"; review: null } | { marks: number; by: "teacher"; review: string };
/** The final mark, or a reason for the teacher to decide. `marks` is then only the main examiner's suggestion.
 *  A disputed answer gets the mark two examiners share, or else the third examiner's, if that is the strongest model (`strong`). */
export function decide(q: B5Question, a: Read | null, b: Read | null, third: Read | null, strong = true): Outcome {
  const suggestion = a ? marksFor(q, a) : b ? marksFor(q, b) : 0;
  const teacher = (review: string): Outcome => ({ marks: suggestion, by: "teacher", review });
  if (q.diagram) return teacher("Diagram questions are always marked by a teacher");
  if (!disputes(q, a, b).length) return { marks: suggestion, by: "grader", review: null };
  if (!third) return teacher("The examiners disagreed and there was no third check");
  const usable = [a, b, third].filter((r): r is Read => Boolean(r) && r!.status !== "unreadable" && !codeCheck(q, r!));
  for (const x of usable) for (const y of usable) if (x !== y && marksFor(q, x) === marksFor(q, y) && (x.status === "unanswered") === (y.status === "unanswered"))
    return { marks: marksFor(q, x), by: "two_agree", review: null };
  if (!strong) return teacher("No two examiners gave the same mark");
  if (third.status === "unreadable") return teacher("The third examiner couldn't read this answer");
  if (third.status === "unanswered") return teacher("The third examiner found no answer here"); // it sees only a cut-out, so never a silent zero
  const wrong = codeCheck(q, third);
  return wrong ? teacher(`The third examiner's mark doesn't add up: ${wrong}`) : { marks: marksFor(q, third), by: "judge", review: null };
}
/** The sheet's total, added up in code. Never below zero. */
export const sheetTotal = (marks: number[]) => Math.max(0, Math.round(marks.reduce((t, m) => t + m, 0) * 100) / 100);
