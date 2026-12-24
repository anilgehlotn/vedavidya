// Turns a paper's marking scheme into yes/no criteria worth 0.5 or 1 mark, once per paper. The AI only proposes them:
// nothing is marked with them until a teacher has approved them.
import { z } from "zod";
import { json, one, run } from "../db.js";
import type { Question, Section } from "../ai/schemas.js";
import { PermanentError, registerJob, enqueueJob, stage } from "../lib/jobs.js";
import { CRITERIA } from "./config.js";
import { paperHash } from "./engine.js";
import { keyFor } from "./keys.js";
import { usd, usdInr } from "./money.js";
import { runQuestion, type RunQuestion } from "./prompts.js";
import { claudeJson, ProviderError } from "./providers.js";
import { criteriaProblems } from "./rules.js";

export const paperOf = (paperId: string, orgId: string) => {
  const p = one<any>("SELECT id, title, subject, status, sections, marking_notes FROM question_papers WHERE id = ? AND org_id = ?", paperId, orgId);
  return p ? { ...p, sections: json<Section[]>(p.sections, []) } as { id: string; title: string; subject: string | null; status: string; sections: Section[]; marking_notes: string | null } : null;
};
const ID = (i: number) => (i < 26 ? String.fromCharCode(97 + i) : `z${i}`);
/** Without AI: small steps are kept as they are; bigger ones are cut into parts that a teacher has to word. */
export function plainCriteria(q: Question): RunQuestion["criteria"] {
  const out: RunQuestion["criteria"] = [];
  for (const s of q.rubric) {
    const halves = Math.round(s.marks * 2); if (halves <= 0) continue;
    const parts = [...Array(Math.floor(halves / 2)).fill(1), ...(halves % 2 ? [0.5] : [])] as (0.5 | 1)[];
    parts.forEach((marks, i) => out.push({ id: ID(out.length), text: parts.length > 1 ? `${s.step} (part ${i + 1} of ${parts.length})` : s.step, marks }));
  }
  return out;
}
const looksLikeDiagram = (q: Question) => /\b(draw|sketch|diagram|label(l?ed)?|graph|plot|construct|ray diagram|circuit diagram)\b|चित्र|आरेख/i.test(q.text);
export const Proposal = z.object({ questions: z.array(z.object({ id: z.string(), diagram: z.boolean(), unit: z.string().nullable(), criteria: z.array(z.object({ text: z.string(), marks: z.number() })) })) });

/** The AI's proposal where it is complete, otherwise the plain version of that question. */
export function combine(sections: Section[], p: z.infer<typeof Proposal> | null): RunQuestion[] {
  const by = new Map((p?.questions ?? []).map((x) => [x.id, x]));
  return sections.flatMap((s) => s.questions).map((q) => {
    const x = by.get(q.id), own = { diagram: x?.diagram || looksLikeDiagram(q), unit: x?.unit?.trim() || null };
    const ai = runQuestion(q, { ...own, criteria: (x?.criteria ?? []).map((c, i) => ({ id: ID(i), text: c.text.trim(), marks: c.marks as 0.5 | 1 })) });
    return x && !criteriaProblems(ai).length ? ai : runQuestion(q, { ...own, criteria: plainCriteria(q) });
  });
}
export function makeCriteria(paperId: string, orgId: string) {
  const p = paperOf(paperId, orgId)!;
  run(`INSERT INTO b5_criteria (paper_id, paper_hash, questions, state) VALUES (?, ?, '[]', 'making') ON CONFLICT(paper_id) DO UPDATE SET state = 'making', error = NULL, approved_at = NULL, approved_by = NULL`, paperId, paperHash(p.sections));
  return enqueueJob("b5_criteria", { paper_id: paperId, org_id: orgId }, { orgId, dedupeKey: `b5criteria:${paperId}`, maxAttempts: 2 });
}
registerJob<{ paper_id: string; org_id: string }>("b5_criteria", {
  concurrency: 2, describe: ({ paper_id }) => `yes/no criteria for paper ${paper_id}`,
  run: async ({ paper_id, org_id }) => {
    const p = paperOf(paper_id, org_id); if (!p) return { skipped: "paper deleted" };
    const key = keyFor("claude", org_id); if (!key) throw new PermanentError("The Claude key is missing", "AI_OFF");
    stage("writing yes/no criteria");
    const qs = p.sections.flatMap((s) => s.questions);
    let model = CRITERIA.model, r: Awaited<ReturnType<typeof claudeJson<z.infer<typeof Proposal>>>>;
    const ask = () => claudeJson(key, { model, maxOutput: CRITERIA.maxOutput, format: Proposal,
        system: "You turn an exam's marking scheme into yes/no criteria for examiners in Indian schools. Each criterion is one thing the student's answer must show, checkable with yes or no, naming the expected result, and worth exactly 0.5 or 1 mark. " +
          "For each question the marks must add up exactly to the question's marks, split over the scheme's steps and sub-parts as the scheme does. Don't add anything the scheme doesn't ask for. Accepting other valid methods is the examiner's job: word criteria by result or idea, not by one method. " +
          "Make each criterion clear enough that two examiners would decide the same: name the exact value, statement or idea, and never join two things that could be half right. Give separate ideas their own 0.5 marks where the scheme allows it. " +
          "Start a criterion with its sub-part, such as (a) or (ii), when the question has them, and give each sub-part the marks printed for it. Where the student may choose an example, a counterexample or wording, say that any correct one counts, and give one or two as examples. " +
          "If a question offers a choice (OR), a full answer to either choice must earn all the marks: every criterion covers both, written as 'First choice: ... OR second choice: ...'. If the scheme or solution covers only one choice, work out the other yourself. " +
          "Work out each answer yourself. If the scheme is wrong, still follow it, because the teacher decides. For multiple choice, write one criterion naming the correct option's letter and text. " +
          "unit: for questions with one numeric answer that needs a unit, that unit, else null. diagram: true only if marks are given for something the student must draw.",
        text: `Paper: ${p.title}${p.subject ? ` (${p.subject})` : ""}\n${p.marking_notes?.trim() ? `The teacher's own marking rules: ${p.marking_notes.trim()}\n` : ""}\nQuestions (JSON):\n` +
          JSON.stringify(qs.map((q) => ({ id: q.id, type: q.type, marks: q.marks, question: q.text, options: q.options.length ? q.options : undefined, correct_option: q.correct_option === null ? undefined : ID(q.correct_option).toUpperCase(), numeric_answer: q.numeric_answer ?? undefined, solution: q.solution, scheme: q.rubric }))) + "\n\nWrite the criteria for every question, in order." });
    try {
      r = await ask().catch((e) => { if (!(e instanceof ProviderError) || e.code !== "AI_REQUEST_INVALID") throw e; model = CRITERIA.spare; return ask(); }); // refused, so nothing was paid
    } catch (e) { if (e instanceof ProviderError && !e.busy) throw new PermanentError(e.message, e.code, { cause: e }); throw e; } // never sent twice after a doubtful failure
    const cost = usd(model, "instant", r.usage) * usdInr();
    // Also counted in the institute's monthly AI bill, like every other use of Claude.
    run("INSERT INTO ai_usage (org_id, task, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, 'criteria', ?, ?, ?, ?, 0)", org_id, model, r.usage.input - r.usage.cached, r.usage.output, r.usage.cached);
    run("UPDATE b5_criteria SET questions = ?, paper_hash = ?, state = 'ready', error = ?, cost_inr = cost_inr + ?, updated_at = CURRENT_TIMESTAMP WHERE paper_id = ?",
      JSON.stringify(combine(p.sections, r.data)), paperHash(p.sections), r.data ? null : "The AI's suggestion couldn't be read. The marking scheme was split by rule instead: please reword it.", cost, paper_id);
    return { cost_inr: cost };
  },
  onFail: ({ paper_id, org_id }, message) => { const p = paperOf(paper_id, org_id); // still usable: the teacher can word the parts
    if (p) run("UPDATE b5_criteria SET questions = ?, paper_hash = ?, state = 'failed', error = ? WHERE paper_id = ?", JSON.stringify(combine(p.sections, null)), paperHash(p.sections), message, paper_id); },
});
