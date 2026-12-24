// Student profile: how strong a student is in each topic, and the questions to practise. Uses only the marks, questions and
// solutions already saved, so it never calls an AI and nothing about the student leaves this server.
import { Router } from "express";
import { z } from "zod";
import crypto from "node:crypto";
import { all, json, one, run } from "../db.js";
import { requireRole } from "../auth.js";
import { mistakeOf } from "./practice.js";
import type { Question, Section, SheetEvaluation } from "../ai/schemas.js";

export const profileRoutes = Router();
const student = requireRole("student");
const SET_SIZE = 5;
/** Same bands as the report card. A topic seen in fewer than MIN_QUESTIONS questions isn't judged yet. */
const STRONG = 75, WEAK = 50, MIN_QUESTIONS = 2;

type Level = "weak" | "improving" | "strong" | "unknown";
export interface Row { student_id: string; test_id: string; title: string; subject: string; evaluation: string; sections: string; published: number; paper_id: string; date: string }
export interface Item { student_id: string; blank: boolean; /** The question's text, for telling the same question apart from others. */ same: string; test_id: string; test_title: string; q: Question; key: string; topic: string; subject: string; got: number; max: number; mistake: string; note: string; published: boolean; paper_id: string }
interface Practised { test_id: string; question_id: string; correct: number; auto: number; tries: number; last_at: string }

/** "Circles", "circle " and "CIRCLES" are one topic; so are "Work & Energy" and "Work and energy". */
export const topicKey = (subject: string, topic: string) => {
  const words = (s: string) => s.toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim().split(" ").map((w) => (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w)).join(" ");
  return `${words(subject)}|${words(topic) || "other"}`;
};
export const sameText = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const figure = /\b(fig(ure)?|diagram|graph|map|picture|image)\b|चित्र|आकृति/i;

export const ITEM_ROWS = `SELECT a.student_id, a.test_id, t.title, a.evaluation, p.sections, t.results_published AS published, t.paper_id, coalesce(t.scheduled_at, t.created_at) AS date,
      coalesce(nullif(trim(t.subject), ''), nullif(trim(p.subject), ''), 'General') AS subject
    FROM attempts a JOIN tests t ON t.id = a.test_id JOIN question_papers p ON p.id = t.paper_id`;
/** Every question this student has been marked on, oldest test first. */
function itemsOf(studentId: string, publishedOnly: boolean): Item[] {
  return itemsFrom(all<Row>(`${ITEM_ROWS}
    WHERE a.student_id = ? AND a.score IS NOT NULL AND a.evaluation IS NOT NULL ${publishedOnly ? "AND t.results_published = 1" : ""} ORDER BY date, a.id`, studentId));
}
export function itemsFrom(rows: Row[]): Item[] {
  const papers = new Map<string, Map<string, Question>>(); // a class shares one paper: read it once
  return rows.flatMap((r) => {
    const qs = papers.get(r.test_id) ?? new Map(json<Section[]>(r.sections, []).flatMap((s) => s.questions).map((q) => [q.id, q]));
    papers.set(r.test_id, qs);
    return (json<SheetEvaluation | null>(r.evaluation, null)?.questions ?? []).flatMap((qe): Item[] => {
      const q = qs.get(qe.question_id);
      if (!q || !(qe.max_marks > 0)) return [];
      const topic = q.topic?.trim() || "Other";
      return [{ student_id: r.student_id, blank: !qe.attempted, same: sameText(q.text), test_id: r.test_id, test_title: r.title, q, topic, subject: r.subject, key: topicKey(r.subject, topic), got: Math.max(0, qe.marks_awarded), max: qe.max_marks,
        mistake: mistakeOf(qe), note: String((qe as { mistake_note?: string }).mistake_note ?? "").slice(0, 200), published: r.published === 1, paper_id: r.paper_id }];
    });
  });
}

/** How a question can be practised: the app checks choices and numbers; for written ones the student compares with the solution. */
const howOf = (q: Question): "mcq" | "numeric" | "written" | null =>
  q.type === "mcq" && q.options.length >= 2 && q.correct_option !== null && q.correct_option >= 0 && q.correct_option < q.options.length ? "mcq"
    : q.type === "numeric" && q.numeric_answer !== null ? "numeric" : q.solution?.trim() || q.rubric?.length ? "written" : null;

/** The question texts of a paper. Remembered by the paper's content (so an edited paper is read again): a school can have
 *  hundreds of papers, and a whole class opens this page at once when results come out. */
const paperTexts = new Map<string, string[]>();
function textsOf(sections: string) {
  const k = crypto.createHash("sha1").update(sections).digest("base64");
  let t = paperTexts.get(k);
  if (!t) {
    t = json<Section[]>(sections, []).flatMap((s) => s.questions).map((q) => sameText(q.text));
    if (paperTexts.size >= 1000) paperTexts.clear();
    paperTexts.set(k, t);
  }
  return t;
}

/** What may be practised: published tests only, each question once (its latest result), and nothing that is also in a test
 *  whose results aren't out yet, because its answer would give that test away. */
function practisable(items: Item[], orgId: string): Item[] {
  const open = items.filter((i) => i.published && howOf(i.q));
  if (!open.length) return [];
  const papers = all<{ id: string; sections: string }>(`SELECT DISTINCT p.id, p.sections FROM question_papers p JOIN tests t ON t.paper_id = p.id WHERE t.org_id = ? AND t.results_published = 0`, orgId);
  const secretPapers = new Set(papers.map((p) => p.id)), secret = new Set(papers.flatMap((p) => textsOf(p.sections)));
  const latest = new Map<string, Item>();
  for (const i of open) if (!secretPapers.has(i.paper_id) && !secret.has(i.same)) latest.set(`${i.key}|${i.same}`, i);
  return [...latest.values()];
}
const id = (testId: string, questionId: string) => `${testId}:${questionId}`;
const practisedBy = (studentId: string) => new Map(all<Practised>("SELECT test_id, question_id, correct, auto, tries, last_at FROM topic_practice WHERE student_id = ?", studentId).map((p) => [id(p.test_id, p.question_id), p]));

const levelOf = (pct: number, questions: number): Level => (questions < MIN_QUESTIONS ? "unknown" : pct >= STRONG ? "strong" : pct >= WEAK ? "improving" : "weak");
const ORDER: Record<Level, number> = { weak: 0, improving: 1, unknown: 2, strong: 3 };

/** The profile part of the report card. Staff see every marked test; the student only published ones. */
export function studentProfile(studentId: string, orgId: string, forStudent: boolean, subject: string | null) {
  const items = itemsOf(studentId, forStudent).filter((i) => !subject || i.subject === subject);
  const pool = practisable(items, orgId), done = practisedBy(studentId);
  const byTopic = new Map<string, Item[]>();
  for (const i of items) byTopic.set(i.key, [...(byTopic.get(i.key) ?? []), i]);
  const topics = [...byTopic.entries()].map(([key, list]) => {
    const got = list.reduce((t, i) => t + i.got, 0), max = list.reduce((t, i) => t + i.max, 0), pct = Math.round((got / max) * 100), last = list.at(-1)!;
    const questions = new Set(list.map((i) => i.same)).size;
    const lost = list.filter((i) => i.got < i.max).sort((a, b) => (b.max - b.got) - (a.max - a.got));
    const mine = pool.filter((i) => i.key === key), tried = mine.flatMap((i) => done.get(id(i.test_id, i.q.id)) ?? []);
    // A question can come up in several tests; it is practised once, so its result is found by its text and it is listed once.
    const result = new Map(mine.map((i) => [i.same, done.get(id(i.test_id, i.q.id))]));
    const seen = new Set<string>(), lostOnce = lost.filter((i) => !seen.has(i.same) && seen.add(i.same));
    const byMistake = new Map<string, number>();
    for (const i of lost) if (i.mistake !== "unclassified" && i.mistake !== "none") byMistake.set(i.mistake, (byMistake.get(i.mistake) ?? 0) + i.max - i.got);
    const mistake = [...byMistake.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return { key, topic: last.topic, subject: last.subject, got, max, pct, questions, level: levelOf(pct, questions), mistake, note: lost.find((i) => i.mistake === mistake && i.note)?.note ?? "",
      lost: lostOnce.slice(0, 10).map((i) => ({ id: id(i.test_id, i.q.id), test_title: i.test_title, text: i.q.text, got: i.got, max: i.max, practised: result.get(i.same) ? result.get(i.same)!.correct === 1 : null })), lost_count: lostOnce.length,
      practice: { available: mine.length, tried: tried.length, right: tried.filter((p) => p.correct).length, self_checked: tried.filter((p) => !p.auto).length } };
  }).sort((a, b) => ORDER[a.level] - ORDER[b.level] || a.pct - b.pct || b.max - a.max);
  return { topics, unpublished_tests: new Set(items.filter((i) => !i.published).map((i) => i.test_id)).size };
}

const mine = (studentId: string, orgId: string) => practisable(itemsOf(studentId, true), orgId);
export const solutionOf = (q: Question) => ({ solution: q.solution?.trim() ?? "", steps: (q.rubric ?? []).map((r) => ({ step: r.step, marks: r.marks })) });

/** The next questions to practise in a topic: first the ones still wrong, then new ones, then the ones practised longest ago. */
profileRoutes.get("/my/topics/practice", student, (req, res) => {
  const { topic } = z.object({ topic: z.string().min(1).max(300) }).parse(req.query);
  const u = req.user!, pool = mine(u.id, u.org_id).filter((i) => i.key === topic), done = practisedBy(u.id);
  if (!pool.length) return res.status(404).json({ error: "There are no questions to practise in this topic yet." });
  const rank = (i: Item) => { const p = done.get(id(i.test_id, i.q.id)); return i.got < i.max && !p?.correct ? 0 : !p ? 1 : p.correct ? 3 : 2; };
  const at = (i: Item) => done.get(id(i.test_id, i.q.id))?.last_at ?? "";
  const pick = [...pool].sort((a, b) => rank(a) - rank(b) || at(a).localeCompare(at(b)) || (b.max - b.got) - (a.max - a.got)).slice(0, SET_SIZE);
  res.json({ topic: pool.at(-1)!.topic, subject: pool.at(-1)!.subject, total: pool.length, questions: pick.map((i) => {
    const how = howOf(i.q)!; // the answer isn't sent: it comes back once the student has answered (or asked for the solution)
    return { id: id(i.test_id, i.q.id), type: how, text: i.q.text, options: how === "mcq" ? i.q.options : [], marks: i.q.marks, test_title: i.test_title, got: i.got, max: i.max, figure: figure.test(i.q.text) };
  }) });
});

const find = (studentId: string, orgId: string, qid: string) => mine(studentId, orgId).find((i) => id(i.test_id, i.q.id) === qid);
/** The worked solution of a written question, to compare with. For choices and numbers it comes with the checked answer. */
profileRoutes.get("/my/topics/solution", student, (req, res) => {
  const { id: qid } = z.object({ id: z.string().min(1).max(200) }).parse(req.query);
  const i = find(req.user!.id, req.user!.org_id, qid);
  if (!i) return res.status(404).json({ error: "This question can't be practised right now." });
  if (howOf(i.q) !== "written") return res.status(400).json({ error: "Answer the question first" });
  res.json(solutionOf(i.q));
});

profileRoutes.post("/my/topics/answer", student, (req, res) => {
  const b = z.object({ id: z.string().min(1).max(200), answer: z.number().finite().optional(), got_it: z.boolean().optional() }).parse(req.body);
  const u = req.user!, i = find(u.id, u.org_id, b.id);
  if (!i) return res.status(404).json({ error: "This question can't be practised right now." });
  const how = howOf(i.q)!, q = i.q;
  let correct: boolean;
  if (how === "written") { if (b.got_it === undefined) return res.status(400).json({ error: "Say whether you got it right" }); correct = b.got_it; }
  else {
    if (b.answer === undefined) return res.status(400).json({ error: "Answer the question first" });
    if (how === "mcq" && !(Number.isInteger(b.answer) && b.answer >= 0 && b.answer < q.options.length)) return res.status(400).json({ error: "Pick one of the options" });
    correct = how === "mcq" ? b.answer === q.correct_option : Math.abs(b.answer - q.numeric_answer!) <= Math.max(1e-6, Math.abs(q.numeric_answer!) * 0.01);
  }
  run(`INSERT INTO topic_practice (student_id, test_id, question_id, org_id, auto, correct) VALUES (?,?,?,?,?,?)
    ON CONFLICT (student_id, test_id, question_id) DO UPDATE SET correct = excluded.correct, auto = excluded.auto, tries = tries + 1, last_at = strftime('%Y-%m-%d %H:%M:%f', 'now')`,
    u.id, i.test_id, q.id, u.org_id, how === "written" ? 0 : 1, correct ? 1 : 0);
  res.json({ correct, answer: how === "mcq" ? q.correct_option : how === "numeric" ? q.numeric_answer : null, ...solutionOf(q) });
});
