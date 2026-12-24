// "Teach again": for teachers, the topics where a class lost the most marks, why, on which questions, and who needs help.
// Worked out from the marks already saved, so it never calls an AI.
import { Router } from "express";
import { all, one } from "../db.js";
import { staff } from "../auth.js";
import { WEAK } from "../reports.js";
import { ITEM_ROWS, itemsFrom, solutionOf, type Item, type Row } from "./profile.js";

export const teachRoutes = Router();
const RECENT = 5;
/** Same rule as the class report PDF: half the class weak → teach everyone; a quarter → a small group. */
const actionFor = (share: number) => (share >= 50 ? "class" : share >= 25 ? "group" : "fine");
const ORDER = { class: 0, group: 1, fine: 2 };
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : null);
const r1 = (n: number) => Math.round(n * 10) / 10;
const lostIn = (list: Item[]) => list.reduce((t, i) => t + Math.max(0, i.max - i.got), 0);
const groupBy = <K,>(list: Item[], key: (i: Item) => K) => { const m = new Map<K, Item[]>(); for (const i of list) { const k = key(i), g = m.get(k); if (g) g.push(i); else m.set(k, [i]); } return m; };

teachRoutes.get("/analytics/teach-again", staff, (req, res) => {
  const org = req.user!.org_id, wantTest = text(req.query.test), wantBatch = text(req.query.batch), wantSubject = text(req.query.subject);
  // Every marked test per class: newest first, and of the classes that sat it, the one with most marked sheets first.
  const marked = all<{ batch_id: string; batch: string; id: string; title: string; date: string; subject: string; marked: number }>(`SELECT b.id AS batch_id, b.name AS batch, t.id, t.title, coalesce(t.scheduled_at, t.created_at) AS date,
      coalesce(nullif(trim(t.subject), ''), nullif(trim(p.subject), ''), 'General') AS subject, count(*) AS marked
    FROM attempts a JOIN tests t ON t.id = a.test_id JOIN question_papers p ON p.id = t.paper_id JOIN enrollments e ON e.student_id = a.student_id JOIN batches b ON b.id = e.batch_id
    WHERE t.org_id = ? AND b.org_id = ? AND a.score IS NOT NULL AND a.evaluation IS NOT NULL GROUP BY b.id, t.id ORDER BY date DESC, t.rowid DESC, marked DESC, b.name`, org, org);
  const batches = [...new Map(marked.map((m) => [m.batch_id, { id: m.batch_id, name: m.batch }])).values()].sort((a, b) => a.name.localeCompare(b.name));
  if (wantBatch && !one("SELECT id FROM batches WHERE id = ? AND org_id = ?", wantBatch, org)) return res.status(404).json({ error: "Batch not found" });
  if (wantTest && wantTest !== "recent" && !one("SELECT id FROM tests WHERE id = ? AND org_id = ?", wantTest, org)) return res.status(404).json({ error: "Test not found" });
  const oneTest = wantTest && wantTest !== "recent" ? wantTest : null;
  const batch = wantBatch ?? marked.find((m) => !oneTest || m.id === oneTest)?.batch_id ?? null;
  const tests = marked.filter((m) => m.batch_id === batch), subjects = [...new Set(tests.map((t) => t.subject))].sort();
  const subject = wantTest === "recent" && subjects.includes(wantSubject ?? "") ? wantSubject : null;
  const used = wantTest === "recent" ? tests.filter((t) => !subject || t.subject === subject).slice(0, RECENT) : oneTest ? tests.filter((t) => t.id === oneTest) : tests.slice(0, 1);
  const names = new Map(all<{ id: string; name: string; roll_no: string | null }>("SELECT u.id, u.name, e.roll_no FROM enrollments e JOIN users u ON u.id = e.student_id WHERE e.batch_id = ?", batch ?? "").map((s) => [s.id, s]));
  const items = !used.length ? [] : itemsFrom(all<Row>(`${ITEM_ROWS} WHERE a.test_id IN (${used.map(() => "?").join(",")}) AND a.student_id IN (SELECT student_id FROM enrollments WHERE batch_id = ?)
    AND a.score IS NOT NULL AND a.evaluation IS NOT NULL ORDER BY date, a.id`, ...used.map((t) => t.id), batch));
  const totalLost = lostIn(items);
  const topics = [...groupBy(items, (i) => i.key).entries()].map(([key, list]) => {
    const got = list.reduce((t, i) => t + i.got, 0), max = list.reduce((t, i) => t + i.max, 0), lost = lostIn(list);
    const students = [...groupBy(list, (i) => i.student_id).entries()].map(([id, l]) => ({ id, name: names.get(id)?.name ?? "?", roll_no: names.get(id)?.roll_no ?? null, pct: Math.round((l.reduce((t, i) => t + i.got, 0) / l.reduce((t, i) => t + i.max, 0)) * 100) }));
    const weak = students.filter((s) => s.pct < WEAK).sort((a, b) => a.pct - b.pct || a.name.localeCompare(b.name));
    const missed = list.filter((i) => i.got < i.max).sort((a, b) => (b.max - b.got) - (a.max - a.got));
    const reasons = [...groupBy(missed.filter((i) => i.mistake !== "none"), (i) => i.mistake).entries()].map(([type, l]) => ({ type, lost: r1(lostIn(l)), students: new Set(l.map((i) => i.student_id)).size })).sort((a, b) => b.lost - a.lost);
    const questions = [...groupBy(list, (i) => i.same).values()].map((l) => {
      const q = l.at(-1)!, sat = new Set(l.map((i) => i.student_id)).size;
      return { text: q.q.text, test_title: q.test_title, lost: r1(lostIn(l)), max: r1(l.reduce((t, i) => t + i.max, 0)), students: sat, students_lost: new Set(l.filter((i) => i.got < i.max).map((i) => i.student_id)).size,
        blank: new Set(l.filter((i) => i.blank).map((i) => i.student_id)).size, ...solutionOf(q.q) };
    }).filter((q) => q.lost > 0).sort((a, b) => b.lost - a.lost);
    // What the marking said went wrong, each remark once, the costliest first.
    const notes = [...new Map(missed.filter((i) => i.note.trim()).map((i) => [i.note.trim().toLowerCase(), i.note.trim()])).values()].slice(0, 4);
    return { key, topic: list[0].topic, subject: list[0].subject, pct: Math.round((got / max) * 100), lost: r1(lost), lost_share: totalLost ? Math.round((lost / totalLost) * 100) : 0,
      students: students.length, weak, action: actionFor((weak.length / students.length) * 100) as keyof typeof ORDER, reasons, notes, questions: questions.slice(0, 3), question_count: questions.length };
  }).sort((a, b) => ORDER[a.action] - ORDER[b.action] || b.lost - a.lost || a.pct - b.pct);
  res.json({ batches, batch, tests: tests.map((t) => ({ id: t.id, title: t.title, date: t.date, subject: t.subject })), used: used.map((t) => t.id), test: wantTest === "recent" ? "recent" : used[0]?.id ?? oneTest, subjects, subject,
    student_count: names.size, marked: new Set(items.map((i) => i.student_id)).size, lost: r1(totalLost),
    average: items.length ? Math.round((items.reduce((t, i) => t + i.got, 0) / items.reduce((t, i) => t + i.max, 0)) * 100) : null, topics });
});
