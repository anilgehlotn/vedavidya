import { useParams } from "react-router-dom";
import { ErrorBox, Loading, Logo, useApi } from "../../components/ui";
import type { Section, SheetEvaluation } from "../../lib/types";
import { lazy, Suspense } from "react";
import { MathText } from "../../components/MathText";
const SheetView = lazy(() => import("../app/SheetView").then((m) => ({ default: m.SheetView })));

interface Report { org_name: string; student_name: string; test_title: string; subject: string | null; score: number; max_score: number; rank: number; evaluation: SheetEvaluation | null; sections: Section[];
  files: number; page_types: string[]; answers_hidden: boolean; class_avg: number | null; students: number | null;
  topics?: { chapter: string; sub: string; got: number; max: number; pct: number; class_pct: number | null }[] }

const STRONG = 75, WEAK = 50; // same bands as the PDF report card
const band = (p: number) => (p >= STRONG ? { label: "Strong", cls: "green", color: "var(--green)" } : p >= WEAK ? { label: "Needs practice", cls: "amber", color: "var(--amber)" } : { label: "Weak", cls: "red", color: "var(--red)" });

/** Topic by topic: how the student did, against the class, weakest first. */
function Topics({ topics }: { topics: NonNullable<Report["topics"]> }) {
  if (!topics.length) return null;
  return (
    <div className="card card-pad" style={{ marginBottom: 16 }}>
      <div className="row between wrap" style={{ marginBottom: 10 }}><b>Topic-wise performance</b><span className="small muted">Weakest first · class average for comparison</span></div>
      <div className="topic-list">{topics.map((t) => {
        const b = band(t.pct);
        return (
          <div key={`${t.chapter}|${t.sub}`} className="topic-row">
            <div className="topic-name"><b className="small">{t.sub || t.chapter}</b>{t.sub && <div className="small muted">{t.chapter}</div>}</div>
            <div className="topic-score">
              <div className="row" style={{ gap: 8 }}><div className="topic-bar"><i style={{ width: `${Math.max(2, t.pct)}%`, background: b.color }} /></div><b className="small">{t.pct}%</b></div>
              <div className="small muted">{t.got}/{t.max} marks{t.class_pct != null && <> · class {t.class_pct}%</>}</div>
            </div>
            <span className={`badge ${b.cls}`}>{b.label}</span>
          </div>
        );
      })}</div>
    </div>
  );
}

// Parent-facing report reached by a share link - no login required.
export default function PublicReport() {
  const { token } = useParams();
  const r = useApi<Report>(`/public/report/${token}`);
  if (r.loading) return <Loading />;
  if (!r.data) return <div className="site-wrap" style={{ padding: 40 }}><ErrorBox error={r.error} /></div>;
  const d = r.data;
  const qs = new Map(d.sections.flatMap((s) => s.questions).map((q) => [q.id, q]));
  const p = Math.round((d.score / d.max_score) * 100);
  return (
    <main className="site-wrap" style={{ maxWidth: d.files && d.evaluation ? 1320 : 820, padding: "32px 20px 60px" }}>
      <div className="row between wrap" style={{ marginBottom: 24 }}>
        <span className="row" style={{ gap: 14 }}><Logo /><span aria-hidden style={{ width: 1, height: 34, background: "var(--line-2)" }} />
          <span><b style={{ fontSize: 20, display: "block", lineHeight: 1.1 }}>Report Card</b><span className="small muted">Marks, topics and the corrected answer sheet</span></span></span>
        <span className="row"><span className="small muted hide-phone">Report shared by {d.org_name}</span><a className="btn btn-primary btn-sm" href={`/api/public/report/${token}/pdf`}>⤓ Download PDF</a></span></div>
      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="row between wrap">
          <div><div className="eyebrow">{d.test_title} · {d.subject}</div><h1 style={{ fontSize: 30, marginTop: 6 }}>{d.student_name}</h1></div>
          <div className="row" style={{ gap: 24 }}>
            <div><div className="small muted">Score</div><b style={{ fontSize: 28 }}>{d.score}</b><span className="muted">/{d.max_score}</span></div>
            <div><div className="small muted">Percent</div><b style={{ fontSize: 28 }}>{p}%</b></div>
            <div style={{ whiteSpace: "nowrap" }}><div className="small muted">Rank</div><b style={{ fontSize: 28 }}>#{d.rank}</b>{d.students ? <span className="muted"> of {d.students}</span> : null}</div>
            {d.class_avg != null && <div><div className="small muted">Class average</div><b style={{ fontSize: 28 }}>{d.class_avg}%</b></div>}
          </div>
        </div>
        {d.evaluation?.overall_feedback && <div style={{ marginTop: 14, color: "var(--ink-2)" }}><MathText text={d.evaluation.overall_feedback} /></div>}
        {!!d.evaluation?.gaps.length && <div className="row wrap" style={{ marginTop: 12 }}><span className="small muted">Focus areas:</span>{d.evaluation.gaps.map((g) => <span key={g} className="badge red">{g}</span>)}</div>}
      </div>
      {(d.evaluation as { meta?: { mode?: string } } | null)?.meta?.mode === "budget_5" && <p className="small muted">AI helped to mark this sheet. A teacher can check and change any mark.</p>}
      {d.topics && <Topics topics={d.topics} />}
      {d.files > 0 && d.evaluation && <div className="row between wrap" style={{ margin: "6px 4px 10px" }}><b>Corrected answer sheet</b><span className="small muted">Tap a circled mark or ✦ to see where marks were lost</span></div>}
      {d.files > 0 && d.evaluation ? (
        <Suspense fallback={<Loading />}><SheetView pages={d.files} pageTypes={d.page_types} ev={d.evaluation} questions={d.sections.flatMap((s) => s.questions)} sections={d.sections} score={d.score} max={d.max_score}
          title={`${d.test_title} - ${d.student_name}`} answersHidden={d.answers_hidden}
          loadPage={async (n) => `/api/public/report/${token}/files/${n}`}
          loadSummary={async () => { const r = await fetch(`/api/public/report/${token}/pdf?sheet=0`); if (!r.ok) throw new Error("Report unavailable"); return r.blob(); }}
          loadBlob={async (n) => { const r = await fetch(`/api/public/report/${token}/files/${n}`); if (!r.ok) throw new Error("Page unavailable"); return r.blob(); }} /></Suspense>
      ) : <div className="card">
        <div className="table-wrap"><table className="t">
          <thead><tr><th>#</th><th>Topic</th><th>Marks</th><th>Feedback</th></tr></thead>
          <tbody>{d.evaluation?.questions.map((qe, i) => (
            <tr key={qe.question_id}><td>Q{i + 1}</td><td className="small">{qs.get(qe.question_id)?.topic}</td>
              <td><span className={`badge ${qe.marks_awarded >= qe.max_marks ? "green" : qe.marks_awarded > 0 ? "amber" : "red"}`}>{qe.marks_awarded}/{qe.max_marks}</span></td>
              <td className="small"><MathText text={qe.feedback} className="inline" /></td></tr>))}
          </tbody>
        </table></div>
      </div>}
    </main>
  );
}
