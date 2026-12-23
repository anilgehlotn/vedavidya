// PDF reports: a detailed report card for each student and a class report for teachers.
// Both are built from the marked answer sheets (per-question marks, topics, mistake types and feedback).
import PDFDocument from "pdfkit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import * as fontkit from "fontkit";
import { all, json, one } from "./db.js";
import type { Question, Section, SheetEvaluation, ReteachBrief } from "./ai/schemas.js";
import { storage } from "./lib/storage.js";
import { Semaphore } from "./lib/semaphore.js";
import { mathToText } from "./lib/mathText.js";
import { fmtMarks, layoutMarks, NOTE_SIZE, penCircle, seedOf, wavyLine } from "./lib/sheetMarks.js";

const FONTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fonts");
const KALAM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../assets/fonts/Kalam-Regular.ttf"); // OFL, bundled
const C = { ink: "#17171c", ink2: "#55555f", muted: "#8b8b96", line: "#e4e4ea", soft: "#f4f4f7", coral: "#ff6a4c", coralDark: "#e4522f", coralSoft: "#ffece6",
  green: "#12804e", greenSoft: "#e3f5ea", amber: "#a66500", amberSoft: "#fff3d1", red: "#e0452b", redSoft: "#fdebe6", blue: "#1f6fd1", violet: "#7b61ff" };

export const MISTAKES: Record<string, { label: string; color: string; tip: string }> = {
  concept: { label: "Concept not clear", color: C.red, tip: "Re-learn the idea, then try 3 fresh questions on it." },
  careless: { label: "Careless slip", color: C.amber, tip: "Slow down and re-check signs, units and arithmetic before moving on." },
  incomplete: { label: "Incomplete steps", color: C.violet, tip: "Write every step. Most marks are given for the working, not just the answer." },
  presentation: { label: "Presentation", color: C.blue, tip: "Show the formula, label diagrams and end with a clear final statement." },
  not_attempted: { label: "Not attempted", color: C.muted, tip: "Plan your time: attempt every question, even partly, to pick up step marks." },
  unclassified: { label: "Other", color: "#b9b9c2", tip: "" },
};
/** A topic below this percentage counts as weak; at or above STRONG as strong. */
export const WEAK = 50, STRONG = 75;

// ---------------------------------------------------------------- data

interface QReview {
  no: number; id: string; topic: string; chapter: string; sub: string; text: string; type: string; max: number; got: number; attempted: boolean;
  mistake: string; mistake_note: string; feedback: string; transcription: string; confidence: string;
  steps: { step: string; max_marks: number; awarded: number; comment: string }[];
}
/** Score on one exact sub-topic (or on the chapter, when a question has no sub-topic). `topic` is the unique key. */
interface TopicScore { topic: string; chapter: string; sub: string; got: number; max: number; pct: number }
/** "Sub-topic (Chapter)", or just the chapter. */
export const topicLabel = (t: { chapter: string; sub: string }) => (t.sub ? `${t.sub} (${t.chapter})` : t.chapter);
export interface StudentResult {
  attemptId: string; studentId: string; name: string; roll: string | null; batch: string | null;
  score: number; max: number; pct: number; rank: number; questions: QReview[]; topics: TopicScore[];
  lost: Record<string, number>; ev: SheetEvaluation; reviewed: boolean;
}
export interface TestReport {
  org: string; test: { id: string; title: string; subject: string | null; date: string | null; mode: string; batches: string; published: boolean };
  questions: Question[]; sections: Section[]; results: StudentResult[]; unmarked: { name: string; roll: string | null; batch: string | null; status: string }[];
  classAvg: number; topicAvg: Map<string, number>; brief: ReteachBrief | null; totalMarks: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pctOf = (got: number, max: number) => (max > 0 ? Math.round((Math.max(0, got) / max) * 100) : 0);

function analyse(ev: SheetEvaluation, questions: Question[]) {
  const byId = new Map(ev.questions.map((q) => [q.question_id, q]));
  const topics = new Map<string, { got: number; max: number; chapter: string; sub: string }>();
  const lost: Record<string, number> = {};
  const rows: QReview[] = questions.map((q, i) => {
    const e = byId.get(q.id) as (SheetEvaluation["questions"][number] & { mistake_type?: string; mistake_note?: string }) | undefined;
    const got = e?.marks_awarded ?? 0;
    const attempted = e?.attempted ?? false;
    const chapter = (q.topic || "Other").trim() || "Other";
    const sub = String((q as { subtopic?: string }).subtopic ?? "").trim();
    const topic = sub ? `${chapter} › ${sub}` : chapter;
    const t = topics.get(topic) ?? { got: 0, max: 0, chapter, sub };
    t.got += Math.max(0, got); t.max += q.marks; topics.set(topic, t);
    const gap = Math.max(0, q.marks - Math.max(0, got));
    const mistake = gap <= 0 ? "none" : !attempted ? "not_attempted" : e?.mistake_type && e.mistake_type !== "none" && MISTAKES[e.mistake_type] ? e.mistake_type : "unclassified";
    if (gap > 0) lost[mistake] = (lost[mistake] ?? 0) + gap;
    return { no: i + 1, id: q.id, topic, chapter, sub, text: q.text, type: q.type, max: q.marks, got, attempted, mistake, mistake_note: gap > 0 ? e?.mistake_note ?? "" : "",
      feedback: e?.feedback ?? "", transcription: e?.transcription ?? "", confidence: e?.confidence ?? "high", steps: e?.steps ?? [] };
  });
  const topicList = [...topics.entries()].map(([topic, t]) => ({ topic, chapter: t.chapter, sub: t.sub, got: round1(t.got), max: t.max, pct: pctOf(t.got, t.max) }));
  return { rows, topics: topicList, lost };
}

/** Everything both reports need for one test. Returns null if the test isn't in this institute.
 *  Analysing a whole class is the slow part of every report (a parent's PDF needs the class rank and averages), so
 *  the result is cached per test and rebuilt when anything in it changes (marks, sheets, the paper, the test, the
 *  roster), and at least once a minute. Treat the result as read-only: it is shared between requests. */
const reportCache = new Map<string, { sig: string; at: number; report: TestReport }>();
export function loadTestReport(testId: string, orgId: string): TestReport | null {
  const sig = JSON.stringify(one(`SELECT t.org_id, t.title, t.subject, t.scheduled_at, t.results_published, length(t.brief) b, p.updated_at pu, length(p.sections) ps,
      (SELECT json_array(count(*), count(a.score), total(a.score), max(coalesce(a.evaluated_at, '')), max(coalesce(a.submitted_at, '')), group_concat(a.status, ''),
         total(a.reviewed)) FROM attempts a WHERE a.test_id = t.id) a,
      (SELECT json_array(count(*), max(e.rowid)) FROM test_batches tb JOIN enrollments e ON e.batch_id = tb.batch_id WHERE tb.test_id = t.id) r
    FROM tests t LEFT JOIN question_papers p ON p.id = t.paper_id WHERE t.id = ?`, testId));
  const key = `${orgId}|${testId}`; // only ever served back to the same institute
  const hit = reportCache.get(key);
  if (hit && hit.sig === sig && Date.now() - hit.at < 60_000) return hit.report;
  const report = computeTestReport(testId, orgId);
  if (report) {
    if (reportCache.size > 30) reportCache.delete(reportCache.keys().next().value!);
    reportCache.set(key, { sig, at: Date.now(), report });
  }
  return report;
}

function computeTestReport(testId: string, orgId: string): TestReport | null {
  const t = one<any>(`SELECT t.*, o.name AS org_name, p.sections, p.total_marks,
      (SELECT group_concat(b.name, ', ') FROM test_batches tb JOIN batches b ON b.id = tb.batch_id WHERE tb.test_id = t.id) AS batch_names
    FROM tests t JOIN orgs o ON o.id = t.org_id LEFT JOIN question_papers p ON p.id = t.paper_id WHERE t.id = ? AND t.org_id = ?`, testId, orgId);
  if (!t) return null;
  const sections = json<Section[]>(t.sections, []);
  const questions = sections.flatMap((s) => s.questions);
  const rows = all<any>(`SELECT a.id, a.status, a.score, a.max_score, a.evaluation, a.reviewed, u.id AS student_id, u.name,
      (SELECT e.roll_no FROM enrollments e JOIN test_batches tb ON tb.batch_id = e.batch_id AND tb.test_id = a.test_id WHERE e.student_id = a.student_id LIMIT 1) AS roll_no,
      (SELECT b.name FROM enrollments e JOIN test_batches tb ON tb.batch_id = e.batch_id AND tb.test_id = a.test_id JOIN batches b ON b.id = e.batch_id WHERE e.student_id = a.student_id LIMIT 1) AS batch
    FROM attempts a JOIN users u ON u.id = a.student_id WHERE a.test_id = ?`, testId);
  const results: StudentResult[] = [];
  const unmarked: TestReport["unmarked"] = [];
  for (const r of rows) {
    const ev = json<SheetEvaluation | null>(r.evaluation, null);
    if (r.score == null || !ev || !questions.length) { unmarked.push({ name: r.name, roll: r.roll_no, batch: r.batch, status: r.status }); continue; }
    const a = analyse(ev, questions);
    results.push({ attemptId: r.id, studentId: r.student_id, name: r.name, roll: r.roll_no, batch: r.batch, score: round1(r.score), max: r.max_score || t.total_marks,
      pct: pctOf(r.score, r.max_score || t.total_marks), rank: 0, questions: a.rows, topics: a.topics, lost: a.lost, ev, reviewed: Boolean(r.reviewed) });
  }
  results.sort((x, y) => y.score - x.score || String(x.name).localeCompare(y.name));
  results.forEach((r, i) => { r.rank = i > 0 && results[i - 1].score === r.score ? results[i - 1].rank : i + 1; });
  const topicAvg = new Map<string, number>();
  for (const topic of new Set(results.flatMap((r) => r.topics.map((x) => x.topic)))) {
    const ps = results.map((r) => r.topics.find((x) => x.topic === topic)?.pct).filter((x): x is number => x != null);
    topicAvg.set(topic, ps.length ? Math.round(ps.reduce((s, x) => s + x, 0) / ps.length) : 0);
  }
  const byRoll = (x: { roll: string | null; name: string }, y: { roll: string | null; name: string }) => (Number(x.roll) || 1e9) - (Number(y.roll) || 1e9) || x.name.localeCompare(y.name);
  unmarked.sort(byRoll);
  return {
    org: t.org_name, totalMarks: t.total_marks ?? 0,
    test: { id: t.id, title: t.title, subject: t.subject || null, date: t.scheduled_at || t.created_at, mode: t.mode, batches: t.batch_names ?? "", published: Boolean(t.results_published) },
    questions, sections, results, unmarked, brief: json<ReteachBrief | null>(t.brief, null),
    classAvg: results.length ? Math.round(results.reduce((s, r) => s + r.pct, 0) / results.length) : 0, topicAvg,
  };
}

// ---------------------------------------------------------------- drawing helpers

type Doc = PDFKit.PDFDocument;
const L = 42, W = 595.28 - 84, BOTTOM = 841.89 - 56;
// PDFs can't draw LaTeX: the AI's "$a_n = a + (n-1)d$" becomes "aₙ = a + (n−1)d".
const clean = (s: unknown, max = 2000) => {
  const t = mathToText(String(s ?? "")).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\s+\n/g, "\n")
    .replace(/^[ \t]*[-*][ \t]+/gm, "   • ").replace(/\*\*([^*]+)\*\*/g, "$1").trim(); // markdown bullets and bold → plain
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
};
const fmtDate = (s: string | null) => {
  if (!s) return "";
  const d = new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z");
  return isNaN(+d) ? "" : d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
};
const statusOf = (p: number) => (p >= STRONG ? { label: "Strong", color: C.green, bg: C.greenSoft } : p >= WEAK ? { label: "Needs practice", color: C.amber, bg: C.amberSoft } : { label: "Weak", color: C.red, bg: C.redSoft });

function newDoc(title: string): Doc {
  const doc = new PDFDocument({ size: "A4", margins: { top: 48, bottom: 56, left: L, right: L }, bufferPages: true, info: { Title: title, Author: "Veda Vidya" } });
  doc.registerFont("R", path.join(FONTS, "DejaVuSans.ttf"));
  doc.registerFont("B", path.join(FONTS, "DejaVuSans-Bold.ttf"));
  doc.registerFont("H", KALAM);
  doc.font("R").fontSize(9.5).fillColor(C.ink);
  return doc;
}
/** Starts a new page if fewer than h points are left. */
const need = (doc: Doc, h: number) => { if (doc.y + h > BOTTOM) doc.addPage(); };
const txt = (doc: Doc, s: string, o: { font?: "R" | "B"; size?: number; color?: string; x?: number; y?: number; width?: number; align?: "left" | "right" | "center"; lineGap?: number } = {}) => {
  doc.font(o.font ?? "R").fontSize(o.size ?? 9.5).fillColor(o.color ?? C.ink);
  doc.text(s, o.x ?? L, o.y ?? doc.y, { width: o.width ?? W, align: o.align, lineGap: o.lineGap ?? 1.5 });
};
const hOf = (doc: Doc, s: string, width: number, size = 9.5, font: "R" | "B" = "R") => { doc.font(font).fontSize(size); return doc.heightOfString(s || " ", { width, lineGap: 1.5 }); };

function heading(doc: Doc, title: string, sub?: string) {
  need(doc, 70);
  doc.moveDown(0.9);
  const y = doc.y;
  doc.rect(L, y + 2, 3.5, 13).fill(C.coral);
  txt(doc, title, { font: "B", size: 13, x: L + 11, y });
  if (sub) txt(doc, sub, { size: 8.5, color: C.muted, x: L + 11 });
  doc.y += 6;
}
function bar(doc: Doc, x: number, y: number, w: number, pct: number, color: string, h = 6) {
  doc.roundedRect(x, y, w, h, h / 2).fill(C.soft);
  if (pct > 0) doc.roundedRect(x, y, Math.max(h, (w * Math.min(100, pct)) / 100), h, h / 2).fill(color);
}
function pill(doc: Doc, x: number, y: number, label: string, color: string, bg: string) {
  doc.font("B").fontSize(7.5);
  const w = doc.widthOfString(label) + 12;
  doc.roundedRect(x, y, w, 13, 6.5).fill(bg);
  doc.fillColor(color).text(label, x + 6, y + 2.6, { lineBreak: false });
  return w;
}
function banner(doc: Doc, org: string, kind: string, title: string, meta: string) {
  doc.rect(0, 0, doc.page.width, 92).fill(C.coral);
  txt(doc, org || "Veda Vidya", { font: "B", size: 15, color: "#fff", x: L, y: 24, width: W * 0.6 });
  txt(doc, kind.toUpperCase(), { font: "B", size: 8.5, color: "#fff", x: L, y: 28, align: "right" });
  txt(doc, clean(title, 140), { font: "B", size: 11, color: "#fff", x: L, y: 50, width: W });
  txt(doc, meta, { size: 8.5, color: "#ffe3dc", x: L, y: 67, width: W });
  doc.y = 112;
}
function tiles(doc: Doc, items: [string, string, string?][]) {
  need(doc, 62);
  const gap = 8, w = (W - gap * (items.length - 1)) / items.length, y = doc.y;
  items.forEach(([label, value, sub], i) => {
    const x = L + i * (w + gap);
    doc.roundedRect(x, y, w, 54, 8).fill(C.soft);
    txt(doc, label, { size: 7.5, color: C.muted, x: x + 10, y: y + 8, width: w - 20 });
    txt(doc, value, { font: "B", size: 16, x: x + 10, y: y + 20, width: w - 20 });
    if (sub) txt(doc, sub, { size: 7, color: C.ink2, x: x + 10, y: y + 40, width: w - 20 });
  });
  doc.y = y + 64;
}
interface Col { label: string; width: number; align?: "left" | "right" | "center" }
type Cell = string | { text: string; color?: string; font?: "R" | "B"; bar?: { pct: number; color: string }; pill?: { color: string; bg: string } };
function table(doc: Doc, cols: Col[], rows: Cell[][], opts: { zebra?: boolean; size?: number } = {}) {
  const size = opts.size ?? 8.5, pad = 5;
  const head = () => {
    need(doc, 40);
    const y = doc.y;
    doc.rect(L, y, W, 18).fill(C.ink);
    let x = L;
    for (const c of cols) { txt(doc, c.label, { font: "B", size: 7.5, color: "#fff", x: x + pad, y: y + 5, width: c.width - pad * 2, align: c.align }); x += c.width; }
    doc.y = y + 18;
  };
  head();
  rows.forEach((row, ri) => {
    const cell = (c: Cell) => (typeof c === "string" ? { text: c } : c);
    const h = Math.max(18, ...row.map((c, i) => (cell(c).bar || cell(c).pill ? 18 : hOf(doc, cell(c).text, cols[i].width - pad * 2, size, cell(c).font ?? "R") + 9)));
    if (doc.y + h > BOTTOM) { doc.addPage(); head(); }
    const y = doc.y;
    if (opts.zebra !== false && ri % 2 === 1) doc.rect(L, y, W, h).fill("#fafafc");
    let x = L;
    row.forEach((c0, i) => {
      const c = cell(c0), cw = cols[i].width;
      if (c.bar) { bar(doc, x + pad, y + h / 2 - 3, cw - pad * 2 - 28, c.bar.pct, c.bar.color); txt(doc, c.text, { size: 7.5, x: x + cw - pad - 26, y: y + h / 2 - 4.5, width: 26, align: "right", color: C.ink2 }); }
      else if (c.pill) pill(doc, x + pad, y + h / 2 - 6.5, c.text, c.pill.color, c.pill.bg);
      else txt(doc, c.text, { size, x: x + pad, y: y + 4.5, width: cw - pad * 2, align: cols[i].align, color: c.color, font: c.font });
      x += cw;
    });
    doc.moveTo(L, y + h).lineTo(L + W, y + h).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.y = y + h;
  });
  doc.y += 6;
}
function callout(doc: Doc, s: string, bg: string, color = C.ink) {
  const h = hOf(doc, s, W - 20, 8.5) + 14;
  need(doc, h + 6);
  const y = doc.y + 2;
  doc.roundedRect(L, y, W, h, 6).fill(bg);
  txt(doc, s, { size: 8.5, x: L + 10, y: y + 7, width: W - 20, color });
  doc.y = y + h + 6;
}
function bullets(doc: Doc, items: string[], color = C.ink, x = L, width = W, dot = true) {
  for (const it of items) {
    const h = hOf(doc, it, width - 12, 8.5);
    need(doc, h + 3);
    const y = doc.y;
    if (dot) doc.circle(x + 3, y + 5, 1.6).fill(color);
    txt(doc, it, { size: 8.5, x: dot ? x + 11 : x, y, width: width - 12 });
    doc.y = Math.max(doc.y, y + h) + 2;
  }
}
function footers(doc: Doc, left: string) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.moveTo(L, 841.89 - 38).lineTo(L + W, 841.89 - 38).lineWidth(0.5).strokeColor(C.line).stroke();
    txt(doc, clean(left, 110), { size: 7, color: C.muted, x: L, y: 841.89 - 31, width: W - 80 });
    txt(doc, `Page ${i + 1} of ${range.count}`, { size: 7, color: C.muted, x: L, y: 841.89 - 31, align: "right" });
    doc.page.margins.bottom = bottom;
  }
}
const metaLine = (r: TestReport) => [r.test.subject, r.test.batches, fmtDate(r.test.date), `${r.totalMarks} marks`].filter(Boolean).join("  ·  ");

// ---------------------------------------------------------------- student report (simple)

/** Short list of topics with a percentage, e.g. "Trigonometry 56%". */
const topicLine = (ts: TopicScore[]) => ts.map((t) => `${t.sub || t.chapter} (${t.pct}%)`).join(",  ");
const mainReasons = (lost: Record<string, number>) => {
  const total = Object.values(lost).reduce((a, b) => a + b, 0);
  return Object.entries(lost).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([k, v]) => `${(MISTAKES[k] ?? MISTAKES.unclassified).label} (${Math.round((v / total) * 100)}%)`);
};

/** What to practise for a weak topic, from the main reason marks were lost on it. */
const PRACTISE: Record<string, string> = {
  concept: "read this part of the chapter again, then solve 5 questions on it.",
  careless: "solve 5 questions slowly, checking units, signs and calculation at the end of each.",
  incomplete: "solve 5 questions writing every step, from the formula to the final answer.",
  presentation: "write out 3 full answers with formula, labelled diagram and a clear last line.",
  not_attempted: "learn the basics of this topic first, then try 5 easy questions without notes.",
  unclassified: "solve 5 questions on it and check them against the solutions.",
};

/** Page 1 of a student's report, always exactly one page: marks, weak topics and what to practise. Question-by-question
 *  feedback isn't repeated here: the corrected answer sheet that follows shows it where it happened. */
function drawStudent(doc: Doc, r: TestReport, s: StudentResult) {
  banner(doc, r.org, "Veda Vidya Report Card", r.test.title, metaLine(r));
  txt(doc, clean(s.name, 60), { font: "B", size: 17 });
  txt(doc, [s.roll ? `Roll no. ${s.roll}` : null, s.batch].filter(Boolean).join("  ·  "), { size: 9, color: C.ink2 });
  doc.y += 8;
  tiles(doc, [["Marks scored", `${s.score} / ${s.max}`], ["Percentage", `${s.pct}%`], ["Class average", `${r.classAvg}%`], ["Rank", `${s.rank} of ${r.results.length}`]]);
  const answered = s.questions.filter((q) => q.attempted).length, left = s.questions.filter((q) => !q.attempted).reduce((t, q) => t + q.max, 0);
  txt(doc, `Answered ${answered} of ${s.questions.length} questions${left ? `  ·  ${round1(left)} marks not attempted` : ""}`, { size: 9, color: C.ink2 });

  const sorted = [...s.topics].sort((a, b) => a.pct - b.pct || b.max - a.max);
  const weak = sorted.filter((t) => t.pct < STRONG);
  const strong = [...sorted].reverse().filter((t) => t.pct >= STRONG);
  const short = (t: TopicScore) => ({ ...t, chapter: clean(t.chapter, 40), sub: clean(t.sub, 60) });
  const TOPICS = 6; // with 4 things to practise, this always fits one page
  heading(doc, "Weak topics", "Weakest first");
  if (weak.length) {
    table(doc, [{ label: "Chapter", width: 110 }, { label: "Topic", width: 165 }, { label: "Marks", width: 50, align: "right" }, { label: "Score", width: 130 }, { label: "Class", width: W - 455, align: "right" }],
      weak.slice(0, TOPICS).map(short).map((t) => [{ text: t.chapter, color: C.ink2 }, { text: t.sub || "-", font: "B", color: t.pct < WEAK ? C.red : C.ink }, `${t.got} / ${t.max}`, { text: `${t.pct}%`, bar: { pct: t.pct, color: statusOf(t.pct).color } }, `${r.topicAvg.get(t.topic) ?? 0}%`]));
    if (weak.length > TOPICS) txt(doc, `and ${weak.length - TOPICS} more topic${weak.length - TOPICS > 1 ? "s" : ""} below ${STRONG}%`, { size: 8.5, color: C.muted });
  } else txt(doc, "No weak topics in this test. Well done!", { color: C.green });
  if (strong.length) { doc.y += 2; txt(doc, `Good at:  ${topicLine(strong.slice(0, 4).map(short))}`, { size: 9, color: C.green }); }

  heading(doc, "What to practise to improve");
  const mainReason = (topic: string) => {
    const by: Record<string, number> = {};
    for (const q of s.questions) if (q.topic === topic && q.got < q.max) by[q.mistake] = (by[q.mistake] ?? 0) + q.max - Math.max(0, q.got);
    return Object.entries(by).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unclassified";
  };
  const plan = weak.slice(0, 4).map((t) => `${clean(t.sub || t.chapter, 60)}: ${PRACTISE[mainReason(t.topic)] ?? PRACTISE.unclassified}`);
  const top = Object.entries(s.lost).sort((a, b) => b[1] - a[1])[0];
  if (top && MISTAKES[top[0]]?.tip) plan.push(`In the next test: ${MISTAKES[top[0]].tip.charAt(0).toLowerCase()}${MISTAKES[top[0]].tip.slice(1)}`);
  if (!plan.length) plan.push("Keep it up: try harder questions from the same chapters.");
  bullets(doc, plan.map((p, i) => `${i + 1}.  ${p}`), C.coral, L, W, false);
  if ((s.ev as { meta?: { mode?: string } }).meta?.mode === "budget_5") txt(doc, "AI helped to mark this sheet. A teacher can check and change any mark.", { size: 8.5, color: C.muted });
}

// ---------------------------------------------------------------- the corrected answer sheet

/** One answer-sheet page, ready to place in the PDF. */
export interface SheetPage { jpg: Buffer; w: number; h: number }
const SHEET_EDGE = 1500; // px: sharp enough to read, small enough to email
const SHEET_KEEP_BYTES = 900 * 1024; // photos up to this size go into the PDF unchanged

/** The student's answer-sheet photos (PDF uploads can't be drawn on, so they are left out as null). */
export async function loadSheetPages(attemptId: string): Promise<(SheetPage | null)[]> {
  const files = json<string[]>(one<{ files: string | null }>("SELECT files FROM attempts WHERE id = ?", attemptId)?.files ?? null, []);
  return Promise.all(files.map(async (f) => {
    if (/\.pdf$/i.test(f)) return null;
    try {
      const buf = await storage.read(f);
      // Uploaded photos are already stored as upright JPEGs: use them as they are unless they are big (fast, and
      // no quality lost). Big ones are shrunk with plain (fast) JPEG settings.
      const meta = await sharp(buf).metadata();
      if (meta.format === "jpeg" && (meta.orientation ?? 1) === 1 && buf.length <= SHEET_KEEP_BYTES && meta.width && meta.height)
        return { jpg: buf, w: meta.width, h: meta.height };
      const { data, info } = await sharp(buf, { failOn: "none", limitInputPixels: 80_000_000 }).rotate()
        .resize({ width: SHEET_EDGE, height: SHEET_EDGE, fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" })
        .jpeg({ quality: 75 }).toBuffer({ resolveWithObject: true });
      return { jpg: data, w: info.width, h: info.height };
    } catch { return null; }
  }));
}

const PEN = "#e0302a";
const kalam = fontkit.openSync(KALAM) as unknown as { hasGlyphForCodePoint(c: number): boolean };
/** Handwriting runs: Kalam where it has the letter, the plain font for the rest (Greek letters like θ). */
const handRuns = (s: string) => {
  const runs: { font: "H" | "R"; text: string }[] = [];
  for (const ch of s) {
    const font = /\s/.test(ch) || kalam.hasGlyphForCodePoint(ch.codePointAt(0)!) ? "H" : "R";
    const last = runs[runs.length - 1];
    if (last?.font === font) last.text += ch; else runs.push({ font, text: ch });
  }
  return runs;
};
function handText(doc: Doc, s: string, x: number, y: number, size: number, o: { width?: number; align?: "center"; color?: string; halo?: boolean } = {}) {
  const runs = handRuns(s);
  // Every run sits on the same alphabetic baseline, so a θ in the plain font lines up with the handwriting.
  const opts = (last: boolean) => ({ width: o.width, align: o.align, lineGap: -size * 0.2, continued: !last, lineBreak: o.width != null, baseline: "alphabetic" as const });
  y += size * 1.02;
  const write = (mode: "halo" | "ink") => {
    doc.save();
    if (mode === "halo") doc.lineWidth(size * 0.3).strokeColor("#ffffff").strokeOpacity(0.8).lineJoin("round");
    else doc.fillColor(o.color ?? PEN);
    runs.forEach((r, i) => {
      doc.font(r.font).fontSize(r.font === "H" ? size : size * 0.82);
      const extra = mode === "halo" ? { stroke: true, fill: false } : {};
      if (i === 0) doc.text(r.text, x, y, { ...opts(i === runs.length - 1), ...extra }); else doc.text(r.text, { ...opts(i === runs.length - 1), ...extra });
    });
    doc.restore();
  };
  if (o.halo) write("halo");
  write("ink");
}
/** Strokes an SVG path given in its own units, scaled to (sx, sy) and moved to (ox, oy), with a pen of `width` points. */
function pen(doc: Doc, d: string, sx: number, sy: number, ox: number, oy: number, width: number, opts: { dash?: number; opacity?: number } = {}) {
  doc.save().translate(ox, oy).scale(sx, sy);
  doc.path(d).lineWidth(width / Math.max(sx, sy)).lineCap("round").lineJoin("round").strokeColor(PEN).strokeOpacity(opts.opacity ?? 1);
  if (opts.dash) doc.dash(opts.dash / Math.max(sx, sy), { space: (opts.dash * 0.7) / Math.max(sx, sy) });
  doc.stroke().undash().restore();
}

/** The student's own pages with the teacher-style corrections: ticks, crosses, circled marks, red comments and
 *  the circled total (same layout as the on-screen sheet). One A4 page per answer-sheet page. */
function drawSheet(doc: Doc, r: TestReport, s: StudentResult, pages: (SheetPage | null)[]) {
  const layout = layoutMarks(s.ev, pages.length, r.sections);
  const shown = pages.map((p, i) => [p, i] as const).filter(([p]) => p);
  let first = true;
  for (const [n, [p, i]] of shown.entries()) {
    doc.addPage();
    txt(doc, `Corrected answer sheet${shown.length > 1 ? `  ·  page ${n + 1} of ${shown.length}` : ""}`, { font: "B", size: 11 });
    txt(doc, `${s.name}  ·  ${r.test.title}`, { size: 8.5, color: C.muted });
    doc.y += 6;
    const top = doc.y, maxH = BOTTOM - top - 4;
    const k = Math.min(W / p!.w, maxH / p!.h);
    const dw = p!.w * k, dh = p!.h * k, x0 = L + (W - dw) / 2, y0 = top;
    doc.image(p!.jpg, x0, y0, { width: dw, height: dh });
    doc.rect(x0, y0, dw, dh).lineWidth(0.5).strokeColor(C.line).stroke();
    const X = (f: number) => x0 + f * dw, Y = (f: number) => y0 + f * dh, u = dw / 600;
    const pm = layout[i];
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // marks near the foot of the page must not start a new page
    for (const [kk, nt] of pm.notes.entries()) {
      pen(doc, wavyLine(nt.x * 1000, (nt.x + nt.w) * 1000, (nt.y + nt.h) * 1000 + 2, 3, seedOf(nt.qid) + kk), dw / 1000, dh / 1000, x0, y0, 2.2 * u,
        { dash: nt.kind === "partial" ? 7 * u : 0, opacity: nt.kind === "note" ? 0.5 : 0.85 });
      const size = NOTE_SIZE * dw;
      doc.save().rotate((((seedOf(nt.qid) + kk) % 2) - 1.8), { origin: [X(nt.tx), Y(nt.ty)] });
      handText(doc, nt.text, X(nt.tx), Y(nt.ty) - size * 0.12, size, { width: nt.tw * dw + 2, halo: true });
      doc.restore();
    }
    for (const m of pm.marks) {
      if (m.kind === "cross") { const sc = (0.03 * dw) / 18; pen(doc, "M0 0 L18 18 M18 0 L0 18", sc, sc, X(m.x) - 4.5 * sc, Y(m.y) - 9 * sc, 2.6 * u); }
      else { const sc = ((m.kind === "half" ? 0.034 : 0.042) * dw) / 28; pen(doc, "M0 11 L8 20 L26 0", sc, sc, X(m.x) - 7 * sc, Y(m.y) - 15.6 * sc, 2.6 * u); }
    }
    for (const c of pm.circles) {
      const w = 0.056 * dw, h = 0.058 * dw;
      pen(doc, penCircle(50, 50, 44, 46, seedOf(c.qid)), w / 100, h / 100, X(c.x) - w / 2, Y(c.y) - h / 2, 1.9 * u);
      const size = (c.text.length > 2 ? 0.027 : 0.036) * dw;
      handText(doc, c.text, X(c.x) - w, Y(c.y) - size * 0.72, size, { width: w * 2, align: "center" });
    }
    if (first) {
      const d = 0.11 * dw, cx = X(0.86), cy = Y(0.075), fs = 0.048 * dw;
      doc.save().rotate(-4, { origin: [cx, cy] });
      pen(doc, penCircle(50, 50, 46, 47, 3.7), d / 100, d / 100, cx - d / 2, cy - d / 2, 1.9 * u);
      handText(doc, fmtMarks(s.score), cx - d, cy - fs * 1.16, fs, { width: d * 2, align: "center" });
      doc.rect(cx - d * 0.36, cy + fs * 0.02, d * 0.72, 1.8 * u).fill(PEN);
      handText(doc, fmtMarks(s.max), cx - d, cy + fs * 0.08, fs * 0.78, { width: d * 2, align: "center" });
      doc.restore();
      first = false;
    }
    doc.page.margins.bottom = bottom;
  }
}

/** PDFs with answer-sheet photos are built a few at a time, so a rush of parents downloading reports can't use up
 *  the server's memory; the others wait a moment. */
export const pdfBuilds = new Semaphore(Math.max(1, Number(process.env.PDF_CONCURRENCY ?? 2)));

/** One student's report: the one-page summary, then their corrected answer sheet (photo uploads only; left out with
 *  `sheet: false`, for the browser, which adds the pages itself). The caller must
 *  finish with the document (send or end it) inside `use`, so the build slot is held until it is done. */
export function withStudentReport<T>(r: TestReport, attemptId: string, use: (doc: Doc) => Promise<T>, sheet = true): Promise<T> {
  return pdfBuilds.run(async () => use(studentReportPdf(r, [attemptId], sheet ? new Map([[attemptId, await loadSheetPages(attemptId)]]) : undefined)));
}

export function studentReportPdf(r: TestReport, attemptIds: string[], sheets?: Map<string, (SheetPage | null)[]>): Doc {
  const list = r.results.filter((s) => attemptIds.includes(s.attemptId)).sort((a, b) => (Number(a.roll) || 1e9) - (Number(b.roll) || 1e9) || a.name.localeCompare(b.name));
  const doc = newDoc(list.length === 1 ? `${list[0].name} - ${r.test.title}` : `${r.test.title} - student reports`);
  list.forEach((s, i) => {
    if (i) doc.addPage();
    drawStudent(doc, r, s);
    const pages = sheets?.get(s.attemptId);
    if (pages?.some(Boolean)) drawSheet(doc, r, s, pages);
  });
  footers(doc, `${r.org} · ${r.test.title} · Veda Vidya Report Card`);
  return doc;
}

// ---------------------------------------------------------------- class report (simple)

export function classReportPdf(r: TestReport): Doc {
  const doc = newDoc(`${r.test.title} - class report`);
  banner(doc, r.org, "Class report", r.test.title, metaLine(r));
  const res = r.results, n = res.length;
  const pcts = res.map((s) => s.pct).sort((a, b) => a - b);
  tiles(doc, [
    ["Class average", `${r.classAvg}%`],
    ["Highest", n ? `${pcts[n - 1]}%` : "-"],
    ["Lowest", n ? `${pcts[0]}%` : "-"],
    ["Students marked", `${n} of ${n + r.unmarked.length}`],
  ]);
  if (!n) { txt(doc, "No answer sheets have been marked for this test yet.", { color: C.muted }); footers(doc, `${r.org} · ${r.test.title} · Class report`); return doc; }

  // Topics
  const topics = [...r.topicAvg.keys()].map((topic) => {
    const scored = res.map((s) => ({ s, t: s.topics.find((x) => x.topic === topic) })).filter((x) => x.t);
    const weak = scored.filter((x) => x.t!.pct < WEAK).map((x) => x.s);
    const { chapter, sub } = scored[0]?.t ?? { chapter: topic, sub: "" };
    return { topic, chapter, sub, label: topicLabel({ chapter, sub }), avg: r.topicAvg.get(topic) ?? 0, weak, share: scored.length ? Math.round((weak.length / scored.length) * 100) : 0 };
  }).sort((a, b) => b.share - a.share || a.avg - b.avg);
  const action = (share: number) => share >= 50 ? { label: "Re-teach class", color: C.red, bg: C.redSoft }
    : share >= 25 ? { label: "Small group", color: C.amber, bg: C.amberSoft } : { label: "Fine", color: C.green, bg: C.greenSoft };
  heading(doc, "Sub-topics the class is weak in", `A student is weak in a sub-topic below ${WEAK}%. Weakest first - re-teach these exact sub-topics.`);
  table(doc, [{ label: "Chapter", width: 100 }, { label: "Exact sub-topic", width: 150 }, { label: "Class average", width: 105 }, { label: "Weak", width: 58, align: "right" }, { label: "What to do", width: W - 413 }],
    topics.map((t) => { const a = action(t.share); return [{ text: t.chapter, color: C.ink2 }, { text: t.sub || "-", font: "B" }, { text: `${t.avg}%`, bar: { pct: t.avg, color: statusOf(t.avg).color } }, `${t.weak.length} of ${n}`, { text: a.label, pill: { color: a.color, bg: a.bg } }]; }));
  const most = topics.filter((t) => t.share >= 50);
  callout(doc, most.length
    ? `Most of the class is weak in: ${most.map((t) => `${t.label} - ${t.share}% of students`).join("; ")}. Re-teach ${most.length > 1 ? "these sub-topics" : "this sub-topic"} before moving on.`
    : `No sub-topic is weak for most of the class. ${topics[0]?.weak.length ? `${topics[0].label} needs the most attention (${topics[0].weak.length} students).` : "The class is on track."}`,
    most.length ? C.redSoft : C.greenSoft);
  const reasons = (() => { const lost: Record<string, number> = {}; for (const s of res) for (const [k, v] of Object.entries(s.lost)) lost[k] = (lost[k] ?? 0) + v; return mainReasons(lost); })();
  if (reasons.length) txt(doc, `Main reasons the class lost marks:  ${reasons.join(",  ")}`, { size: 9, color: C.ink2 });

  heading(doc, "Who needs help in each sub-topic");
  for (const t of topics.filter((t) => t.weak.length)) {
    const names = t.weak.sort((a, b) => (Number(a.roll) || 1e9) - (Number(b.roll) || 1e9)).map((s) => `${s.roll ? `${s.roll}. ` : ""}${s.name}`).join(",  ");
    need(doc, hOf(doc, names, W - 10, 8.5) + 20);
    txt(doc, `${t.label}  -  ${t.weak.length} student${t.weak.length === 1 ? "" : "s"}`, { font: "B", size: 9 });
    txt(doc, names, { size: 8.5, color: C.ink2, x: L + 10, width: W - 10 });
    doc.y += 4;
  }

  // Students
  need(doc, 120);
  heading(doc, "Each student's focus sub-topics", `Sub-topics below ${STRONG}% for each student, weakest first. Names in red scored below 40% overall.`);
  const byRoll = [...res].sort((a, b) => (Number(a.roll) || 1e9) - (Number(b.roll) || 1e9) || a.name.localeCompare(b.name));
  table(doc, [{ label: "Roll", width: 36 }, { label: "Student", width: 120 }, { label: "Score", width: 55, align: "right" }, { label: "%", width: 38, align: "right" }, { label: "Focus on", width: W - 249 }],
    byRoll.map((s) => [s.roll ?? "-", { text: s.name, font: "B", color: s.pct < 40 ? C.red : C.ink }, `${s.score}/${s.max}`, { text: `${s.pct}%`, font: "B", color: statusOf(s.pct).color },
      s.topics.filter((t) => t.pct < STRONG).sort((a, b) => a.pct - b.pct).map((t) => `${t.sub || t.chapter} (${t.pct}%)`).join(", ") || "-"]), { size: 8 });
  if (r.unmarked.length) { doc.y += 2; txt(doc, `Not marked / absent: ${r.unmarked.map((u) => `${u.roll ? `${u.roll}. ` : ""}${u.name}`).join(", ")}`, { size: 8.5, color: C.muted }); }
  footers(doc, `${r.org} · ${r.test.title} · Class report`);
  return doc;
}

export const pdfName = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("_").replace(/[^\w-]+/g, "_").replace(/_+/g, "_").slice(0, 120) + ".pdf";
