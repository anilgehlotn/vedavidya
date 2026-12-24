// Student profile: each topic's level, the questions that lost marks, and practice on them. No AI is used here.
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import { Empty, ErrorBox, ErrorState, Loading, PageTitle, useApi } from "../../components/ui";
import { MathText } from "../../components/MathText";
import { MISTAKES } from "./Insights";

type Level = "weak" | "improving" | "strong" | "unknown";
interface Topic { key: string; topic: string; subject: string; got: number; max: number; pct: number; questions: number; level: Level; mistake: string | null; note: string;
  lost: { id: string; test_title: string; text: string; got: number; max: number; practised: boolean | null }[]; lost_count: number;
  practice: { available: number; tried: number; right: number; self_checked: number } }
export interface Profile { topics: Topic[]; unpublished_tests: number }

const LEVEL: Record<Level, { label: string; badge: string; color: string }> = {
  weak: { label: "Needs practice", badge: "red", color: "var(--red)" }, improving: { label: "Improving", badge: "amber", color: "var(--amber)" },
  strong: { label: "Strong", badge: "green", color: "var(--green)" }, unknown: { label: "Not enough data yet", badge: "", color: "var(--muted)" } };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const FIRST = 6;

export function TopicProfile({ profile, self }: { profile: Profile; self?: boolean }) {
  const [all, setAll] = useState(false);
  const { topics } = profile;
  if (!topics.length) return null;
  const subjects = new Set(topics.map((t) => t.subject)).size > 1, weak = topics.filter((t) => t.level === "weak").length;
  return (
    <div className="card card-pad" style={{ marginBottom: 16 }}>
      <b style={{ fontSize: 18 }}>What to practise</b>
      <p className="small muted" style={{ margin: "4px 0 14px" }}>{weak ? `${plural(weak, "topic")} ${weak === 1 ? "needs" : "need"} practice. ` : ""}Weakest first, from the marks in {self ? "your" : "this student's"} tests.
        {!self && profile.unpublished_tests > 0 && ` ${plural(profile.unpublished_tests, "test")} ${profile.unpublished_tests === 1 ? "isn't" : "aren't"} published yet, so the student can't see or practise ${profile.unpublished_tests === 1 ? "it" : "them"}.`}</p>
      <div className="stack" style={{ gap: 12 }}>
        {(all ? topics : topics.slice(0, FIRST)).map((t) => {
          const l = LEVEL[t.level], p = t.practice;
          return (
            <div key={t.key} className="q-card" style={{ margin: 0 }} data-topic={t.topic}>
              <div className="row between wrap" style={{ gap: 12 }}>
                <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                  <div className="row wrap" style={{ gap: 8 }}><b>{t.topic}</b><span className={`badge ${l.badge}`}>{l.label}</span>{subjects && <span className="small muted">{t.subject}</span>}</div>
                  <div className="bar" style={{ margin: "10px 0 6px" }}><i style={{ width: `${Math.max(2, t.pct)}%`, background: l.color }} /></div>
                  <div className="small muted">{t.pct}% · {t.got}/{t.max} marks in {plural(t.questions, "question")}</div>
                  {t.mistake && <div className="small" style={{ marginTop: 6 }}>Main mistake: <b>{MISTAKES[t.mistake]?.label ?? t.mistake}</b>{t.note && <span className="muted"> · <MathText text={t.note} className="inline" /></span>}</div>}
                  {p.tried > 0 && <div className="small" style={{ marginTop: 6 }}>Practised {p.tried} of {p.available} · <b>{p.right} right</b>{!self && p.self_checked > 0 && <span className="muted"> ({p.self_checked} checked by the student)</span>}</div>}
                </div>
                {self && p.available > 0 && <Link className={`btn btn-sm no-print ${t.level === "strong" ? "btn-ghost" : "btn-primary"}`} to={`/app/my/report/practise?topic=${encodeURIComponent(t.key)}`} aria-label={`Practise ${t.topic}`}>Practise {plural(Math.min(5, p.available), "question")}</Link>}
              </div>
              {t.lost.length > 0 && <details style={{ marginTop: 10 }}>
                <summary className="small" style={{ cursor: "pointer" }}>{self ? "Questions where you lost marks" : "Questions to practise"} ({t.lost_count})</summary>
                <div className="stack" style={{ gap: 10, marginTop: 10 }}>
                  {t.lost.map((q) => (
                    <div key={q.id} className="small" style={{ borderLeft: "3px solid var(--line)", paddingLeft: 12 }}>
                      <MathText text={q.text} />
                      <div className="muted" style={{ marginTop: 4 }}>{q.test_title} · {q.got}/{q.max} marks{q.practised !== null && <span className={`badge ${q.practised ? "green" : "amber"}`} style={{ marginLeft: 8 }}>{q.practised ? "Right in practice" : "Practised, not right yet"}</span>}</div>
                    </div>
                  ))}
                  {t.lost_count > t.lost.length && <div className="small muted">And {t.lost_count - t.lost.length} more.</div>}
                </div>
              </details>}
            </div>
          );
        })}
      </div>
      {topics.length > FIRST && <button className="btn btn-ghost btn-sm no-print" style={{ marginTop: 12 }} onClick={() => setAll(!all)}>{all ? "Show fewer topics" : `Show all ${topics.length} topics`}</button>}
    </div>
  );
}

interface PQ { id: string; type: "mcq" | "numeric" | "written"; text: string; options: string[]; marks: number; test_title: string; got: number; max: number; figure: boolean }
interface Solution { solution: string; steps: { step: string; marks: number }[] }
interface Checked extends Solution { correct: boolean; answer: number | null }

export function TopicPractice() {
  const topic = useSearchParams()[0].get("topic") ?? "";
  const set = useApi<{ topic: string; subject: string; total: number; questions: PQ[] }>(`/my/topics/practice?topic=${encodeURIComponent(topic)}`);
  const [idx, setIdx] = useState(0);
  const [value, setValue] = useState("");
  const [solution, setSolution] = useState<Solution | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [results, setResults] = useState<boolean[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const crumbs = [{ label: "My profile", to: "/app/my/report" }];
  const clear = () => { setValue(""); setSolution(null); setChecked(null); setErr(null); };
  if (set.loading) return <Loading lines={5} label="Getting your questions…" />;
  if (!set.data) return <><PageTitle title="Practice" crumbs={crumbs} /><div className="card">{set.error ? <ErrorState error={set.error} onRetry={() => set.reload()} /> : <Empty title="Nothing to practise yet" />}</div></>;
  const { questions, total } = set.data, q = questions[idx];

  const send = async (body: { answer?: number; got_it?: boolean }) => {
    setBusy(true); setErr(null);
    try { const r = await api<Checked>("/my/topics/answer", { body: { id: q.id, ...body } }); setChecked(r); setResults([...results, r.correct]); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  const showSolution = async () => {
    setBusy(true); setErr(null);
    try { setSolution(await api<Solution>(`/my/topics/solution?id=${encodeURIComponent(q.id)}`)); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  if (!q) {
    const right = results.filter(Boolean).length;
    return (
      <>
        <PageTitle crumbs={crumbs} title="Practice complete" sub={`${set.data.topic} · ${set.data.subject}`} />
        <div className="card card-pad stack" style={{ maxWidth: 560 }}>
          <div className="value" style={{ fontSize: 44 }}>{right}/{results.length}</div>
          <p>{right === results.length ? "All right. Well done!" : "Read the solutions again for the ones you missed. They come first next time."}</p>
          <div className="row wrap">
            <Link to="/app/my/report" className="btn btn-primary">Back to my profile</Link>
            <button className="btn btn-ghost" onClick={() => { clear(); setIdx(0); setResults([]); void set.reload(); }}>{total > questions.length ? "Practise more" : "Practise again"}</button>
          </div>
        </div>
      </>
    );
  }

  const shown = checked ?? solution, num = Number(value.trim().replace(/,/g, ""));
  const ready = q.type === "mcq" ? value !== "" : value.trim() !== "" && Number.isFinite(num);
  return (
    <>
      <PageTitle crumbs={crumbs} title={`Practise: ${set.data.topic}`} sub={set.data.subject}><span className="badge violet">{idx + 1} of {questions.length}</span></PageTitle>
      <div className="card card-pad stack" style={{ maxWidth: 720 }}>
        <div className="bar"><i style={{ width: `${(idx / questions.length) * 100}%` }} /></div>
        <div className="row wrap small"><span className="badge">{plural(q.marks, "mark")}</span><span className="muted">From {q.test_title} · you got {q.got}/{q.max}</span></div>
        <div className="q-text" style={{ fontSize: 17 }}><MathText text={q.text} /></div>
        {q.figure && <div className="tip-box small">This question may use a figure. Look at it in your question paper.</div>}
        {q.type === "mcq" && <div className="stack" style={{ gap: 8 }}>
          {q.options.map((o, i) => {
            const right = checked && i === checked.answer, wrong = checked && !right && String(i) === value;
            return <button key={i} disabled={!!checked} aria-pressed={String(i) === value} onClick={() => setValue(String(i))} className={`cbt-opt ${!checked && String(i) === value ? "sel" : ""}`}
              style={right ? { borderColor: "var(--green)", background: "var(--green-soft)" } : wrong ? { borderColor: "var(--red)", background: "var(--red-soft)" } : undefined}>
              <span className="k">{String.fromCharCode(65 + i)}</span><MathText text={o} className="inline" /></button>;
          })}</div>}
        {q.type === "numeric" && <label className="field" style={{ maxWidth: 260 }}><span>Your answer (a number)</span>
          <input className="input" inputMode="text" autoComplete="off" disabled={!!checked} value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && ready && !busy && !checked) void send({ answer: num }); }} /></label>}
        {q.type === "written" && !shown && <p className="small muted">Solve it on paper first. Then open the solution and compare.</p>}
        {checked && <div role="status" className={checked.correct ? "ok-box" : "error-box"}><b>{q.type === "written" ? (checked.correct ? "Good. Marked as right." : "Marked to practise again.")
          : checked.correct ? "Correct!" : `Not quite. The answer is ${q.type === "mcq" ? String.fromCharCode(65 + (checked.answer ?? 0)) : checked.answer}.`}</b></div>}
        {shown && (shown.solution || shown.steps.length > 0) && <div className="stack" style={{ gap: 8 }}><b>Solution</b>
          {shown.solution ? <MathText text={shown.solution} /> : null}
          {q.type === "written" && shown.steps.length > 0 && <div className="small"><b>Marks are given for</b><ul style={{ margin: "6px 0 0 18px" }}>{shown.steps.map((s, i) => <li key={i}><MathText text={s.step} className="inline" /> <span className="muted">({s.marks})</span></li>)}</ul></div>}</div>}
        <ErrorBox error={err} />
        <div className="row wrap" style={{ justifyContent: "flex-end" }}>
          {checked ? <button className="btn btn-primary" onClick={() => { clear(); setIdx(idx + 1); }}>{idx + 1 < questions.length ? "Next question →" : "See my result"}</button>
            : q.type !== "written" ? <button className="btn btn-primary" disabled={busy || !ready} onClick={() => void send({ answer: q.type === "mcq" ? Number(value) : num })}>{busy ? "Checking…" : "Check answer"}</button>
              : !solution ? <button className="btn btn-primary" disabled={busy} onClick={() => void showSolution()}>{busy ? "Opening…" : "Show solution"}</button>
                : <><span className="small">Did you get it right?</span><button className="btn btn-ghost" disabled={busy} onClick={() => void send({ got_it: false })}>Not yet</button><button className="btn btn-primary" disabled={busy} onClick={() => void send({ got_it: true })}>I got it right</button></>}
        </div>
      </div>
    </>
  );
}
