// The student report's first page: always exactly one page, whatever the topics are called and however many there are.
// Usage: cd server && npx tsx ../scripts/unit-report.mts [out.pdf]   (uses a throwaway database)
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vv-report-"));
const { studentReportPdf } = await import("../server/src/reports.js");
let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const long = "Characteristics and applications of sound waves in solids, liquids and gases at different temperatures";
function report(topics: number, name: string, got: number, mistake: string) {
  const questions = Array.from({ length: topics * 2 }, (_, i) => ({ no: i + 1, id: `q${i}`, topic: `${name} › ${name} ${Math.floor(i / 2)}`, chapter: name, sub: `${name} ${Math.floor(i / 2)}`, text: "", type: "short", max: 5, got, attempted: got > 0, mistake,
    mistake_note: "SECRET-DETAIL", feedback: "SECRET-DETAIL", transcription: "", confidence: "high", steps: [] }));
  const ts = Array.from({ length: topics }, (_, i) => ({ topic: `${name} › ${name} ${i}`, chapter: name, sub: `${name} ${i}`, got: got * 2, max: 10, pct: got * 20 }));
  const st = { attemptId: "a", studentId: "s", name: "Prerana", roll: "12", batch: "9th CBSE", score: got * topics * 2, max: topics * 10, pct: got * 20, rank: 1, questions, topics: ts, lost: got < 5 ? { [mistake]: 5 } : {}, reviewed: false,
    ev: { questions: [], overall_feedback: "SECRET-DETAIL", strengths: [], gaps: [], student_name_on_sheet: null } };
  return { org: "Veda Vidya", test: { id: "t", title: "Physics test", subject: "Physics", date: "2026-12-22", mode: "offline", batches: "9th CBSE", published: true }, questions: [], sections: [], results: [st], unmarked: [], classAvg: 50,
    topicAvg: new Map(ts.map((t) => [t.topic, 50])), brief: null, totalMarks: topics * 10 } as any;
}
const build = (r: any) => new Promise<Buffer>((res) => { const d = studentReportPdf(r, ["a"]); const b: Buffer[] = []; d.on("data", (c: Buffer) => b.push(c)); d.on("end", () => res(Buffer.concat(b))); d.end(); });
const pages = (b: Buffer) => (b.toString("latin1").match(/\/Type \/Page\b(?!s)/g) ?? []).length;
for (const [what, r] of [["one topic", report(1, "Sound", 2, "concept")], ["8 topics", report(8, "Sound", 1, "careless")], ["40 topics with very long names", report(40, long, 2, "incomplete")],
  ["nothing attempted", report(12, long, 0, "not_attempted")], ["full marks", report(6, "Sound", 5, "none")]] as const) {
  const b = await build(r);
  ok(pages(b) === 1, `${what}: one page (${pages(b)})`);
  if (process.argv[2] && what.startsWith("40")) fs.writeFileSync(process.argv[2], b);
}
console.log(fail ? `✗ ${fail} report checks failed` : `✓ ${pass} report checks passed`);
process.exit(fail ? 1 : 0);
