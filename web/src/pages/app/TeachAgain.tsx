// Teacher's report: which topics to teach again, most marks lost first, with the reason, the questions and the students.
import { Link, useSearchParams } from "react-router-dom";
import { Empty, ErrorState, PageSkeleton, PageTitle, SkeletonStats, useApi } from "../../components/ui";
import { MathText } from "../../components/MathText";
import { MISTAKES } from "./Insights";

type Action = "class" | "group" | "fine";
interface Topic { key: string; topic: string; subject: string; pct: number; lost: number; lost_share: number; students: number; action: Action; weak: { id: string; name: string; roll_no: string | null; pct: number }[];
  reasons: { type: string; lost: number; students: number }[]; notes: string[]; question_count: number;
  questions: { text: string; test_title: string; lost: number; max: number; students: number; students_lost: number; blank: number; solution: string; steps: { step: string; marks: number }[] }[] }
interface Report { batches: { id: string; name: string }[]; batch: string | null; tests: { id: string; title: string; date: string; subject: string }[]; used: string[]; test: string | null; subjects: string[]; subject: string | null;
  student_count: number; marked: number; lost: number; average: number | null; topics: Topic[] }

const ACTION: Record<Action, { label: string; badge: string; color: string }> = {
  class: { label: "Teach the whole class", badge: "red", color: "var(--red)" }, group: { label: "Help a small group", badge: "amber", color: "var(--amber)" }, fine: { label: "No need to teach again", badge: "green", color: "var(--green)" } };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function TeachAgain() {
  const [params, setParams] = useSearchParams();
  const r = useApi<Report>(`/analytics/teach-again?${params}`);
  const d = r.data;
  if (!d) return r.loading ? <PageSkeleton /> : <><PageTitle title="Teach again" /><div className="card"><ErrorState error={r.error} onRetry={() => r.reload()} /></div></>;
  if (!d.batches.length) return <><PageTitle title="Teach again" /><div className="card"><Empty title="No marked tests yet" icon="chart" action={<Link to="/app/tests" className="btn btn-primary btn-sm">Go to tests</Link>}>Mark a test, and this report shows which topics to teach again.</Empty></div></>;
  const several = d.used.length > 1, used = d.tests.filter((t) => d.used.includes(t.id)), title = several ? `Last ${d.used.length} tests` : used[0]?.title;
  const todo = d.topics.filter((t) => t.action !== "fine"), fine = d.topics.filter((t) => t.action === "fine"), whole = todo.filter((t) => t.action === "class");
  const most = [...d.topics].sort((a, b) => b.lost - a.lost)[0];
  const subjects = new Set(d.topics.map((t) => t.subject)).size > 1;
  return (
    <>
      <PageTitle title="Teach again" sub={[d.batches.find((b) => b.id === d.batch)?.name, title, d.subject].filter(Boolean).join(" · ")}>
        <select className="input no-print" style={{ width: 190 }} aria-label="Class" value={d.batch ?? ""} onChange={(e) => setParams({ batch: e.target.value })}>
          {!d.batches.some((b) => b.id === d.batch) && <option value={d.batch ?? ""}>Pick a class</option>}
          {d.batches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <select className="input no-print" style={{ width: 230 }} aria-label="Test" value={d.test ?? ""} onChange={(e) => setParams({ batch: d.batch!, test: e.target.value })}>
          {d.test !== "recent" && !d.tests.some((t) => t.id === d.test) && <option value={d.test ?? ""}>Pick a test</option>}
          {d.tests.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          {(d.tests.length > 1 || d.test === "recent") && <option value="recent">Last {Math.min(5, d.tests.length)} tests together</option>}
        </select>
        {d.test === "recent" && d.subjects.length > 1 && <select className="input no-print" style={{ width: 160 }} aria-label="Subject" value={d.subject ?? ""} onChange={(e) => setParams({ batch: d.batch!, test: "recent", ...(e.target.value ? { subject: e.target.value } : {}) })}>
          <option value="">All subjects</option>{d.subjects.map((x) => <option key={x} value={x}>{x}</option>)}
        </select>}
        {d.topics.length > 0 && <button className="btn btn-ghost no-print" onClick={() => window.print()}>Print</button>}
      </PageTitle>
      {r.loading ? <SkeletonStats /> : r.error ? <div className="card"><ErrorState error={r.error} onRetry={() => r.reload()} /></div>
        : !d.topics.length ? <div className="card"><Empty title="Nothing marked here yet" icon="chart">No sheet from this class has been marked for this test.</Empty></div> : (
        <>
          <div className="grid g4" style={{ marginBottom: 16 }}>
            <div className="card stat"><div className="label">Topics to teach the whole class</div><div className="value">{whole.length}</div></div>
            <div className="card stat"><div className="label">Most marks lost in</div><div className="value" style={{ fontSize: 18, marginTop: 10 }}>{most.lost > 0 ? most.topic : "None"}</div></div>
            <div className="card stat"><div className="label">Class average</div><div className="value">{d.average}%</div></div>
            <div className="card stat"><div className="label">Students marked</div><div className="value">{d.marked} <span className="small muted">of {d.student_count}</span></div></div>
          </div>
          {todo.length === 0 && <div className="ok-box" style={{ marginBottom: 16 }}>No topic needs teaching again. Fewer than a quarter of the students are below 50% in every topic.</div>}
          <div className="stack" style={{ gap: 14, marginBottom: 16 }}>{todo.map((t, i) => <TopicCard key={t.key} t={t} n={i + 1} subject={subjects} several={several} />)}</div>
          {fine.length > 0 && <div className="card card-pad"><b>No need to teach again</b><p className="small muted" style={{ margin: "4px 0 12px" }}>Fewer than a quarter of the students are below 50% in these.</p>
            <div className="stack" style={{ gap: 8 }}>{fine.map((t) => <div key={t.key} className="row between small wrap" data-topic={t.topic}><span><b>{t.topic}</b>{subjects && <span className="muted"> · {t.subject}</span>}
              {t.weak.length > 0 && <span className="muted"> · needs help: {t.weak.map((s) => s.name).join(", ")}</span>}</span><span className="muted">Class got {t.pct}%{t.lost > 0 && ` · ${plural(t.lost, "mark")} lost`}</span></div>)}</div></div>}
          <p className="small muted" style={{ marginTop: 14 }}>"Teach the whole class" means half or more of the students got below 50% in the topic. A quarter or more is a small group. Worked out from your marks, including results not published yet.</p>
        </>
      )}
    </>
  );
}

function TopicCard({ t, n, subject, several }: { t: Topic; n: number; subject: boolean; several: boolean }) {
  const a = ACTION[t.action];
  return (
    <section className="card card-pad" data-topic={t.topic}>
      <div className="row between wrap" style={{ gap: 10 }}>
        <div><b style={{ fontSize: 18 }}>{n}. {t.topic}</b>{subject && <span className="small muted"> · {t.subject}</span>}</div>
        <span className={`badge ${a.badge}`}>{a.label}</span>
      </div>
      <div className="bar" style={{ margin: "12px 0 6px" }}><i style={{ width: `${Math.max(2, t.pct)}%`, background: a.color }} /></div>
      <div className="small muted">Class got {t.pct}% · <b style={{ color: "var(--ink)" }}>{plural(t.lost, "mark")} lost</b> ({t.lost_share}% of all lost marks) · {t.weak.length} of {plural(t.students, "student")} below 50%</div>
      <div className="grid g2" style={{ marginTop: 16, gap: 18 }}>
        <div>
          <b className="small">Why marks were lost</b>
          <ul className="small" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {t.reasons.slice(0, 3).map((r) => <li key={r.type}>{MISTAKES[r.type]?.label ?? "Other"}: {plural(r.lost, "mark")}, {plural(r.students, "student")}</li>)}
          </ul>
          {t.notes.length > 0 && <><b className="small" style={{ display: "block", marginTop: 12 }}>What students got wrong</b>
            <ul className="small" style={{ margin: "6px 0 0", paddingLeft: 18 }}>{t.notes.map((x) => <li key={x}><MathText text={x} className="inline" /></li>)}</ul></>}
        </div>
        <div>
          <b className="small">Students who need help ({t.weak.length})</b>
          <div className="row wrap" style={{ gap: 6, marginTop: 8 }}>{t.weak.map((s) => <Link key={s.id} to={`/app/students/${s.id}`} className="badge" style={{ textDecoration: "none" }}>{s.name} · {s.pct}%</Link>)}</div>
        </div>
      </div>
      <b className="small" style={{ display: "block", marginTop: 16 }}>Questions to go through in class{t.question_count > t.questions.length && ` (top ${t.questions.length} of ${t.question_count})`}</b>
      <div className="stack" style={{ gap: 12, marginTop: 8 }}>
        {t.questions.map((q, i) => (
          <div key={i} className="small" style={{ borderLeft: "3px solid var(--line)", paddingLeft: 12, breakInside: "avoid" }}>
            <MathText text={q.text} />
            <div className="muted" style={{ marginTop: 4 }}>{q.students_lost} of {plural(q.students, "student")} lost marks · {q.lost} of {q.max} marks lost{q.blank > 0 && ` · ${q.blank} left it blank`}{several && ` · ${q.test_title}`}</div>
            {(q.solution || q.steps.length > 0) && <details className="no-print" style={{ marginTop: 6 }}><summary style={{ cursor: "pointer" }}>Show solution</summary>
              <div style={{ marginTop: 6 }}>{q.solution && <MathText text={q.solution} />}
                {q.steps.length > 0 && <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{q.steps.map((s, k) => <li key={k}><MathText text={s.step} className="inline" /> <span className="muted">({s.marks})</span></li>)}</ul>}</div></details>}
          </div>
        ))}
      </div>
    </section>
  );
}
