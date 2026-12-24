// Budget ₹5 screens: choosing it, the providers page (app owner), yes/no criteria, hiding the name, parents' permission,
// cost, and teacher review. None of this shows unless the app owner has switched Budget ₹5 on.
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { api, blobUrl, DEMO } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { MathText } from "../../components/MathText";
import { Empty, ErrorBox, ErrorState, Loading, Modal, PageSkeleton, PageTitle, useApi } from "../../components/ui";
import { useToast } from "../../components/toast";

export interface B5Info { visible: boolean; chosen?: boolean; missing?: string | null; name?: string; text?: string; cap?: number; credits?: number; testing?: boolean;
  /** Admins only. */ keys?: { claude: boolean; zai: { saved: boolean; last4: string | null; tested_at: string | null; test_error: string | null; shared: boolean } } | null }
export const useBudget5 = () => useApi<B5Info>(DEMO ? null : "/budget5");
/** Shows its content (the other modes' credit price) only while Budget ₹5 isn't the chosen mode. */
export function Budget5Off({ children }: { children: ReactNode }) { const b = useBudget5(); return b.data?.visible && b.data.chosen ? null : <>{children}</>; }
const rs = (n: number) => `₹${n.toFixed(2)}`;
const day = (s: string) => new Date(s.replace(" ", "T") + "Z").toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** A protected image, loaded with the login header. */
function Picture({ path, alt, style }: { path: string; alt: string; style?: React.CSSProperties }) {
  const [url, setUrl] = useState<string | null>(null), [bad, setBad] = useState(false);
  useEffect(() => { let u = "", gone = false; setUrl(null); setBad(false);
    blobUrl(path).then((f) => { u = f.url; if (gone) URL.revokeObjectURL(u); else setUrl(u); }).catch(() => !gone && setBad(true));
    return () => { gone = true; if (u) URL.revokeObjectURL(u); }; }, [path]);
  return bad ? <span className="small muted">This picture couldn't be loaded.</span> : url ? <img src={url} alt={alt} style={{ width: "100%", display: "block", ...style }} /> : <span className="spinner" />;
}

/** The extra choice in Settings → Marking quality, with the keys it needs. Picking it without them opens the key boxes. */
export function Budget5Option({ info, isAdmin, claudeHint, onChange, onClaude }: { info: B5Info; isAdmin: boolean; claudeHint: string | null; onChange: (b: B5Info) => void; onClaude: (status: unknown) => void }) {
  const toast = useToast(), [err, setErr] = useState<string | null>(null), [open, setOpen] = useState(false), [wanted, setWanted] = useState(false), [busy, setBusy] = useState(""), [claude, setClaude] = useState(""), [zai, setZai] = useState("");
  const k = info.keys, ready = (b: B5Info) => !b.missing && !b.keys?.zai.test_error;
  const choose = async () => { await api("/budget5/choose", { method: "PUT", body: { on: true } }); setWanted(false); onChange({ ...(await api<B5Info>("/budget5")) }); toast.success("Marking quality: Budget ₹5."); };
  /** After a key is saved: show the new state, and switch to Budget ₹5 if that is what was asked for and everything works. */
  const act = async (name: string, fn: () => Promise<B5Info>, done?: string) => { setErr(null); setBusy(name);
    try { const b = await fn(); onChange(b); if (wanted && ready(b)) await choose(); else if (done && !b.keys?.zai.test_error) toast.success(done); } catch (e) { setErr((e as Error).message); } finally { setBusy(""); } };
  const pick = () => { if (!ready(info)) { setWanted(true); setOpen(true); return; } setErr(null); choose().catch((e) => setErr((e as Error).message)); };
  const box = (name: string, label: string, hint: string, value: string, set: (v: string) => void, save: () => void) =>
    <form className="row wrap" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <input className="input grow" style={{ minWidth: 220 }} type="password" name={name} autoComplete="off" data-lpignore="true" data-1p-ignore="true" data-form-type="other" spellCheck={false} aria-label={label} placeholder={hint} value={value} onChange={(e) => set(e.target.value)} />
      <button className="btn btn-primary" disabled={!value.trim() || !!busy}>{busy === name ? "Checking…" : "Save key"}</button></form>;
  return (<div className="stack" style={{ gap: 8 }}>
    <label className={`mode-opt ${info.chosen ? "on" : ""}`}>
      <input type="radio" name="ai-mode" checked={Boolean(info.chosen)} disabled={!isAdmin || !!busy} onChange={pick} />
      <span className="grow"><b>{info.name}</b>{info.testing && <span className="badge amber" style={{ marginLeft: 6 }}>Testing: only you see this</span>}
        <span className="small muted" style={{ display: "block" }}>{info.text}. Two AIs mark every sheet separately. Slower: results can take up to 24 hours. When they don't agree, Sonnet decides while the ₹{info.cap} lasts, then Haiku takes a closer look. Diagrams and anything they can't settle go to a teacher.</span>
        {info.missing && <span className="small" style={{ display: "block", color: "var(--red)" }}>{info.missing}.</span>}</span>
      <span className="small" style={{ whiteSpace: "nowrap" }}>max ₹{info.cap} per sheet</span>
    </label>
    {isAdmin && k && !open && <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => setOpen(true)}>Budget ₹5 keys (Claude and Z.ai)</button>}
    {isAdmin && k && open && <section className="card card-pad stack" aria-label="Budget ₹5 keys">
      <div className="row between wrap"><b>Budget ₹5 keys</b><button type="button" className="btn btn-ghost btn-sm" onClick={() => { setOpen(false); setWanted(false); }}>Close</button></div>
      {wanted && <p className="small" style={{ margin: 0 }}>Budget ₹5 switches on as soon as both keys work.</p>}
      <div className="row between wrap"><b className="small">1. Claude key</b>{k.claude ? <span className="badge green">● {claudeHint ? `Saved ${claudeHint}` : "Included"}</span> : <span className="badge red">● No key</span>}</div>
      <p className="small muted" style={{ margin: 0 }}>From platform.claude.com → API keys. Used by every marking mode.</p>
      {box("b5-claude-key", "Claude key for Budget ₹5", k.claude ? "Paste a new key to replace this one" : "sk-ant-...", claude, setClaude, () => void act("b5-claude-key", async () => { onClaude(await api("/settings/ai", { method: "PUT", body: { key: claude } })); setClaude(""); return api<B5Info>("/budget5"); }, "Claude key saved."))}
      <div className="row between wrap"><b className="small">2. Z.ai (GLM) key</b>{k.zai.shared ? <span className="badge green">● Included</span> : !k.zai.saved ? <span className="badge red">● No key</span> : k.zai.test_error ? <span className="badge red">● Not working …{k.zai.last4}</span> : k.zai.tested_at ? <span className="badge green">● Working …{k.zai.last4}</span> : <span className="badge amber">● Not tested …{k.zai.last4}</span>}</div>
      <p className="small muted" style={{ margin: 0 }}>From z.ai → API keys. It is checked on a made-up page (a few paise, up to a minute), stored encrypted and never shown again. Your institute pays Z.ai directly.</p>
      {box("b5-zai-key", "Z.ai key for Budget ₹5", k.zai.saved ? "Paste a new key to replace this one" : "Paste the Z.ai API key", zai, setZai, () => void act("b5-zai-key", async () => { const b = await api<B5Info>("/budget5/key", { method: "PUT", body: { key: zai } }); setZai(""); return b; }, "Z.ai key saved and working."))}
      <ErrorBox error={k.zai.test_error} />
      {k.zai.saved && <div className="row wrap">
        <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => void act("test", () => api<B5Info>("/budget5/key/test", { body: {} }), "The Z.ai connection works.")}>{busy === "test" ? "Testing…" : "Test Z.ai"}</button>
        <button type="button" className="btn btn-danger btn-sm" disabled={!!busy} onClick={() => { if (confirm("Remove the Z.ai key? Budget ₹5 stops working until a new one is added.")) { setWanted(false); void act("remove", () => api<B5Info>("/budget5/key", { method: "DELETE" }), "Z.ai key removed."); } }}>Remove Z.ai key</button></div>}
    </section>}
    <ErrorBox error={err} /></div>);
}

// ---- Providers (app owner) ----
interface Provider { id: string; label: string; base_url: string | null; state: "ready" | "locked" | "unconfirmed"; note: string; saved: boolean; last4: string | null; enabled: boolean; readable: boolean; tested_at: string | null; test_error: string | null }
interface Providers { availability: "off" | "test" | "own" | "on"; usd_inr: number; default_usd_inr: number; cap: number; roles: { role: string; model: string | null }[]; providers: Provider[] }
const ROLE: Record<string, string> = { grader: "Main examiner", checker: "Second examiner", judge: "Disputed answers", close: "Closer look" };
export function AiProviders() {
  const { user } = useAuth(), p = useApi<Providers>(user?.is_super_admin ? "/admin/providers" : null), toast = useToast();
  const [keys, setKeys] = useState<Record<string, string>>({}), [busy, setBusy] = useState(""), [rate, setRate] = useState("");
  if (!user?.is_super_admin) return <><PageTitle title="AI Providers" /><div className="card"><Empty title="Only the app owner can open this page" icon="shield" /></div></>;
  if (p.loading) return <PageSkeleton />;
  if (!p.data) return <><PageTitle title="AI Providers" /><div className="card"><ErrorState error={p.error} onRetry={() => p.reload()} /></div></>;
  const d = p.data;
  const act = async (name: string, fn: () => Promise<Providers>, done: (r: Providers) => string | null) => { setBusy(name); try { const r = await fn(); p.setData(r); const m = done(r); if (m) toast.success(m); } catch (e) { toast.error((e as Error).message); } finally { setBusy(""); } };
  const save = (x: Provider) => act(x.id, () => api(`/admin/providers/${x.id}`, { method: "PUT", body: { key: keys[x.id] } }), () => { setKeys({ ...keys, [x.id]: "" }); return "Key saved. Test it now."; });
  return (<>
    <PageTitle title="AI Providers" sub="Keys for Budget ₹5. They are stored encrypted, used only on the server, and never shown again." />
    <section className="card card-pad stack" style={{ marginBottom: 16 }}>
      <b>Budget ₹5</b>
      <div className="row wrap" role="radiogroup" aria-label="Who can use Budget ₹5">{([["off", "Off"], ["test", "Testing: only me"], ["own", "On: each institute adds its own Z.ai key"], ["on", "On: institutes without a key use mine"]] as const).map(([v, label]) =>
        <label key={v} className="row small" style={{ gap: 6 }}><input type="radio" name="b5-on" checked={d.availability === v} disabled={!!busy} onChange={() => { if (v !== "on" || confirm("Let every institute use Budget ₹5 with your Z.ai key? You pay Z.ai for their marking. Do this only after you are happy with the accuracy test.")) void act("on", () => api("/admin/budget5", { method: "PUT", body: { availability: v } }), () => `Budget ₹5: ${label}.`); }} />{label}</label>)}</div>
      <div className="small muted">{d.roles.map((r) => `${ROLE[r.role] ?? r.role}: ${r.model ?? "teacher"}`).join(" · ")} · limit ₹{d.cap} per student</div>
      <form className="row wrap" onSubmit={(e) => { e.preventDefault(); void act("rate", () => api("/admin/budget5", { method: "PUT", body: { usd_inr: Number(rate) } }), (r) => { setRate(""); return `Rate saved: ₹${r.usd_inr} per dollar.`; }); }}>
        <label className="small">₹ per US dollar (now {d.usd_inr}) <input className="input input-sm" type="number" step="0.1" min={50} max={200} placeholder={String(d.default_usd_inr)} value={rate} onChange={(e) => setRate(e.target.value)} /></label>
        <button className="btn btn-ghost btn-sm" disabled={!rate || !!busy}>Save rate</button></form>
    </section>
    <div className="stack">
      <section className="card card-pad"><div className="row between wrap"><b>Claude</b><span className="badge">Uses the app's Claude key</span></div><p className="small muted" style={{ margin: "6px 0 0" }}>The same key as the other modes. Change it in Settings → AI engine.</p></section>
      {d.providers.map((x) => <section key={x.id} className="card card-pad stack" aria-label={x.label}>
        <div className="row between wrap"><b>{x.label}</b>{x.state !== "ready" ? <span className="badge">{x.state === "locked" ? "🔒 Locked" : "Off"}</span>
          : !x.saved ? <span className="badge red">● No key</span> : !x.readable ? <span className="badge red">● Can't be read: save it again</span> : !x.enabled ? <span className="badge">Switched off</span>
          : x.test_error ? <span className="badge red">● Test failed</span> : x.tested_at ? <span className="badge green">● Working</span> : <span className="badge amber">● Not tested</span>}</div>
        <p className="small muted" style={{ margin: 0 }}>{x.note}</p>
        {x.state === "ready" && <>
          <div className="small muted" style={{ overflowWrap: "anywhere" }}>Address: {x.base_url} (fixed, so a key can't be sent anywhere else){x.saved && <> · Key ends in <b>{x.last4}</b></>}{x.tested_at && <> · Tested {day(x.tested_at)}</>}</div>
          {x.test_error && <ErrorBox error={x.test_error} />}
          <form className="row wrap" onSubmit={(e) => { e.preventDefault(); void save(x); }}>
            <input className="input grow" type="password" name={`${x.id}-key`} autoComplete="off" data-lpignore="true" data-1p-ignore="true" spellCheck={false} aria-label={`${x.label} API key`} placeholder={x.saved ? "Paste a new key to replace this one" : "Paste the API key"} value={keys[x.id] ?? ""} onChange={(e) => setKeys({ ...keys, [x.id]: e.target.value })} />
            <button className="btn btn-primary" disabled={!keys[x.id]?.trim() || !!busy}>Save key</button></form>
          {x.saved && <div className="row wrap">
            <label className="small row" style={{ gap: 6 }}><input type="checkbox" checked={x.enabled} disabled={!!busy} onChange={(e) => void act(x.id, () => api(`/admin/providers/${x.id}`, { method: "PUT", body: { enabled: e.target.checked } }), () => null)} />Enabled</label>
            <button className="btn btn-ghost btn-sm" disabled={!!busy || !x.enabled} onClick={() => void act(x.id, () => api(`/admin/providers/${x.id}/test`, { body: {} }), (r) => (r.providers.find((y) => y.id === x.id)?.test_error ? null : "The connection works."))}>{busy === x.id ? "Working…" : "Test connection"}</button>
            <button className="btn btn-danger btn-sm" disabled={!!busy} onClick={() => { if (confirm(`Remove the ${x.label} key?`)) void act(x.id, () => api(`/admin/providers/${x.id}`, { method: "DELETE" }), () => "Key removed."); }}>Remove key</button></div>}
        </>}
      </section>)}
    </div>
  </>);
}

// ---- Yes/no criteria ----
interface CritQ { id: string; type: string; text: string; marks: number; diagram: boolean; unit: string | null; numeric_answer: number | null; choice: boolean; criteria: { id?: string; text: string; marks: 0.5 | 1 }[]; problems: string[] }
interface Crit { paper: { id: string; title: string }; state: "none" | "making" | "ready" | "failed"; error: string | null; cost_inr: number; approved_at: string | null; outdated: boolean; questions: CritQ[] }
export function Criteria() {
  const { id } = useParams(), c = useApi<Crit>(`/papers/${id}/criteria`), toast = useToast();
  const [qs, setQs] = useState<CritQ[] | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null);
  const making = c.data?.state === "making";
  useEffect(() => { if (!making) return; const t = setInterval(() => c.reload(true), 2500); return () => clearInterval(t); }, [making]); // eslint-disable-line react-hooks/exhaustive-deps
  if (c.loading) return <PageSkeleton />;
  if (!c.data) return <><PageTitle title="Yes/no criteria" /><div className="card"><ErrorState error={c.error} onRetry={() => c.reload()} /></div></>;
  const d = c.data, list = qs ?? d.questions, edit = (i: number, x: Partial<CritQ>) => setQs(list.map((q, k) => (k === i ? { ...q, ...x } : q)));
  const sum = (q: CritQ) => q.criteria.reduce((t, k) => t + k.marks, 0), wrong = list.filter((q) => sum(q) !== q.marks || q.criteria.some((k) => !k.text.trim())).length;
  const go = async (fn: () => Promise<Crit>, done: string) => { setBusy(true); setErr(null); try { c.setData(await fn()); setQs(null); toast.success(done); } catch (e) { setErr((e as Error).message); toast.error((e as Error).message); } finally { setBusy(false); } };
  const send = (approve: boolean) => go(() => api(`/papers/${id}/criteria`, { method: "PUT", body: { approve, questions: list.map((q) => ({ id: q.id, diagram: q.diagram, unit: q.unit || null, criteria: q.criteria.map(({ text, marks }) => ({ text, marks })) })) } }), approve ? "Approved. This paper is ready for Budget ₹5." : "Saved. Not approved yet.");
  const make = () => { if (d.state === "none" || confirm("Write the criteria again? Your changes here will be replaced.")) void go(() => api(`/papers/${id}/criteria`, { body: {} }), "Writing the criteria…"); };
  return (<>
    <PageTitle title="Yes/no criteria" sub={d.paper.title} crumbs={[{ label: "Question Papers", to: "/app/papers" }, { label: d.paper.title, to: `/app/papers/${id}` }]}>
      {d.approved_at && !d.outdated && !qs ? <span className="badge green">✓ Approved {day(d.approved_at)}</span> : d.state !== "none" && !making ? <span className="badge amber">Not approved</span> : null}</PageTitle>
    <ErrorBox error={err} />
    {making ? <div className="card card-pad"><div className="row"><span className="spinner" /><b>Writing the criteria…</b></div><p className="small muted">About a minute. You can leave this page.</p></div>
      : d.state === "none" || d.outdated ? <div className="card"><Empty title={d.outdated ? "The question paper has changed" : "No criteria yet"} icon="paper" action={<button className="btn btn-primary" disabled={busy} onClick={make}>Write criteria from the marking scheme</button>}>
          Budget ₹5 checks every answer against small yes/no points worth ½ or 1 mark. The AI (Claude Opus) suggests them once per paper (about ₹10 to ₹30, not counted in a student's ₹5), then you check and approve them.</Empty></div>
      : <>
        {d.error && <div className="error-box" style={{ marginBottom: 14 }}>{d.error}</div>}
        <p className="small muted" style={{ marginBottom: 12 }}>Read each point as a question: "Did the student show this?" Each is worth ½ or 1 mark. Questions ticked "Needs a diagram" always go to a teacher: untick one if the AI should mark it.</p>
        <div className="stack">{list.map((q, i) => { const s = sum(q); return (
          <section key={q.id} className="card card-pad stack" aria-label={`Question ${i + 1}`}>
            <div className="row between wrap" style={{ alignItems: "flex-start" }}><div className="grow"><b>Question {i + 1}</b><div className="small"><MathText text={q.text} /></div></div>
              <span className={`badge ${s === q.marks ? "green" : "red"}`}>{s} of {q.marks} marks</span></div>
            {q.choice && <div className="small" style={{ color: "var(--amber)" }}>This question has a choice (OR). Check that every point covers both choices, so a student can get full marks from either one.</div>}
            {q.criteria.map((k, n) => <div key={n} className="row" style={{ gap: 8 }}>
              <input className="input grow" style={{ minWidth: 0 }} aria-label={`Question ${i + 1}, point ${n + 1}`} value={k.text} maxLength={500} onChange={(e) => edit(i, { criteria: q.criteria.map((x, y) => (y === n ? { ...x, text: e.target.value } : x)) })} />
              <select className="input" style={{ width: 76, flex: "none" }} aria-label={`Marks for point ${n + 1}`} value={k.marks} onChange={(e) => edit(i, { criteria: q.criteria.map((x, y) => (y === n ? { ...x, marks: Number(e.target.value) as 0.5 | 1 } : x)) })}><option value={1}>1</option><option value={0.5}>½</option></select>
              <button type="button" className="btn btn-ghost btn-sm" aria-label={`Remove point ${n + 1}`} onClick={() => edit(i, { criteria: q.criteria.filter((_, y) => y !== n) })}>✕</button></div>)}
            <div className="row wrap"><button type="button" className="btn btn-ghost btn-sm" onClick={() => edit(i, { criteria: [...q.criteria, { text: "", marks: q.marks - s === 0.5 ? 0.5 : 1 }] })}>+ Add a point</button>
              <label className="small row" style={{ gap: 6 }}><input type="checkbox" checked={q.diagram} onChange={(e) => edit(i, { diagram: e.target.checked })} />Needs a diagram</label>
              {q.numeric_answer != null && <label className="small">Unit of the answer <input className="input input-sm" style={{ width: 90 }} value={q.unit ?? ""} placeholder="none" maxLength={30} onChange={(e) => edit(i, { unit: e.target.value })} /></label>}</div>
          </section>); })}</div>
        <div className="row wrap" style={{ marginTop: 16 }}>
          <button className="btn btn-primary" disabled={busy || wrong > 0 || (Boolean(d.approved_at) && !qs)} onClick={() => void send(true)}>✓ Approve criteria</button>
          {qs && <button className="btn btn-ghost" disabled={busy || list.some((q) => q.criteria.some((k) => !k.text.trim()))} onClick={() => void send(false)}>Save without approving</button>}
          <button className="btn btn-ghost" disabled={busy} onClick={make}>Write again</button>
          <span className="small muted">{wrong ? `${wrong} question${wrong > 1 ? "s don't" : " doesn't"} add up yet.` : ""}{d.cost_inr ? ` Cost so far: ${rs(d.cost_inr)} for this paper.` : ""}</span></div>
      </>}
  </>);
}

// ---- One test ----
interface Box { page: "first" | "all"; x: number; y: number; w: number; h: number }
interface Row { id: string; student_id: string; name: string; pages: number; consent: boolean; state: string | null; notes: string[]; error: string | null; cost_inr: number | null }
interface TestB5 { chosen: boolean; missing: string | null; paper_id: string | null; criteria: "none" | "making" | "waiting" | "outdated" | "approved"; boxes: Box[]; instant: boolean; cap: number; sheets: Row[]; review: { answers: number; to_teacher: number }; credits: number; cost: { marking_inr: number; paper_inr: number } }
const STATE: Record<string, [string, string]> = { queued: ["Queued", ""], grading: ["Grading", "amber"], checking: ["Checking", "amber"], needs_review: ["Needs review", "amber"], done: ["Done", "green"], failed: ["Failed", "red"] };
export function Budget5Panel({ testId, busy }: { testId: string; busy: boolean }) {
  const info = useBudget5();
  return info.data?.visible && (info.data.chosen || info.data.testing) ? <Panel testId={testId} busy={busy} /> : null;
}
function Panel({ testId, busy }: { testId: string; busy: boolean }) {
  const t = useApi<TestB5>(`/tests/${testId}/budget5`), toast = useToast(), [open, setOpen] = useState<"" | "box" | "permission">("");
  useEffect(() => { t.reload(true); if (!busy) return; const i = setInterval(() => t.reload(true), 5000); return () => clearInterval(i); }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  if (t.loading) return <Loading lines={2} />;
  if (!t.data) return <ErrorState error={t.error} onRetry={() => t.reload()} />;
  const d = t.data, used = d.sheets.filter((s) => s.cost_inr != null); if (!d.chosen && !used.length) return null;
  const withPages = d.sheets.filter((s) => s.pages > 0), noPermission = withPages.filter((s) => !s.consent).length, first = withPages[0];
  const line = (ok: boolean, text: ReactNode, action: ReactNode) => <div className="row wrap" style={{ gap: 8, padding: "6px 0" }}><span aria-hidden="true" style={{ color: ok ? "var(--green)" : "var(--amber)" }}>{ok ? "✓" : "○"}</span><span className="small grow">{text}</span>{action}</div>;
  return (
    <section className="card card-pad" style={{ marginBottom: 16 }} aria-label="Budget ₹5">
      <div className="row between wrap"><b>Budget ₹5</b><span className="small muted">{d.chosen ? `Used when you press the marking button · ${d.credits} credit${d.credits === 1 ? "" : "s"} per sheet` : "Not chosen in Settings now"}</span></div>
      {d.missing && <ErrorBox error={`${d.missing}.`} />}
      {d.chosen && <>
        {line(d.criteria === "approved", d.criteria === "approved" ? "Yes/no criteria approved" : d.criteria === "outdated" ? "The paper changed: check its yes/no criteria again" : "Approve the paper's yes/no criteria", d.paper_id && <Link className="btn btn-ghost btn-sm" to={`/app/papers/${d.paper_id}/criteria`}>{d.criteria === "approved" ? "View" : "Open criteria"}</Link>)}
        {line(d.boxes.length > 0, d.boxes.length ? "Name, roll number and school are hidden from the AI" : "Show where the name, roll number and school are written", <button className="btn btn-ghost btn-sm" disabled={!first} onClick={() => setOpen("box")}>{d.boxes.length ? "Check or change" : first ? "Mark the name box" : "Upload a sheet first"}</button>)}
        {line(noPermission === 0 && withPages.length > 0, noPermission ? `${noPermission} student${noPermission > 1 ? "s" : ""} without a parent's permission (won't be marked)` : "Parents' permission recorded", <button className="btn btn-ghost btn-sm" onClick={() => setOpen("permission")}>Permission</button>)}
        <label className="small row" style={{ gap: 6, padding: "6px 0" }}><input type="checkbox" checked={d.instant} onChange={async (e) => { try { await api(`/tests/${testId}/budget5`, { method: "PUT", body: { instant: e.target.checked } }); t.reload(true); } catch (x) { toast.error((x as Error).message); } }} />
          <span><b>Instant</b> <span className="muted">Results in minutes instead of up to 24 hours. The AI thinks less, so more answers may come to you. Still never above ₹{d.cap}.</span></span></label></>}
      {used.length > 0 && <>
        <div className="row wrap" style={{ gap: 24, margin: "12px 0" }}><div><div className="small muted">AI cost of this test</div><b style={{ fontSize: 20 }}>{rs(d.cost.marking_inr + d.cost.paper_inr)}</b>{d.cost.paper_inr > 0 && <div className="small muted">marking {rs(d.cost.marking_inr)} + criteria {rs(d.cost.paper_inr)}</div>}</div>
          <div><div className="small muted">Average per student</div><b style={{ fontSize: 20 }}>{rs(used.reduce((x, s) => x + s.cost_inr!, 0) / used.length)}</b></div>
          {d.review.answers > 0 && <div><div className="small muted">Answers sent to a teacher</div><b style={{ fontSize: 20 }}>{Math.round((d.review.to_teacher / d.review.answers) * 100)}%</b><div className="small muted">{d.review.to_teacher} of {d.review.answers}</div></div>}</div>
        <div className="table-wrap"><table className="t"><thead><tr><th>Student</th><th>Status</th><th>AI cost</th></tr></thead><tbody>{used.map((s) => <tr key={s.id}><td className="small"><Link to={`/app/attempts/${s.id}`}>{s.name}</Link></td>
          <td className="small"><span className={`badge ${STATE[s.state!]?.[1] ?? ""}`}>{STATE[s.state!]?.[0] ?? s.state}</span>{(s.error ?? s.notes[0]) && <div className="small muted">{s.error ?? s.notes[0]}</div>}</td><td className="small">{rs(s.cost_inr!)}</td></tr>)}</tbody></table></div></>}
      {open === "box" && first && <NameBox testId={testId} sheets={withPages} boxes={d.boxes} onClose={() => { setOpen(""); t.reload(true); }} />}
      {open === "permission" && <Permission rows={d.sheets} onClose={() => { setOpen(""); t.reload(true); }} />}
    </section>);
}
function NameBox({ testId, sheets, boxes, onClose }: { testId: string; sheets: Row[]; boxes: Box[]; onClose: () => void }) {
  const [list, setList] = useState<Box[]>(boxes), [draft, setDraft] = useState<Box | null>(null), [err, setErr] = useState<string | null>(null), [saved, setSaved] = useState(boxes.length ? 1 : 0), [busy, setBusy] = useState(false), area = useRef<HTMLDivElement>(null), from = useRef<{ x: number; y: number } | null>(null);
  const at = (e: PointerEvent) => { const r = area.current!.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
  const down = (e: PointerEvent) => { e.preventDefault(); area.current!.setPointerCapture(e.pointerId); from.current = at(e); };
  const move = (e: PointerEvent) => { const a = from.current; if (!a) return; const b = at(e); setDraft({ page: "first", x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }); };
  const up = () => { if (draft && draft.w >= 0.02 && draft.h >= 0.01 && list.length < 6) { setList([...list, draft]); setSaved(0); } setDraft(null); from.current = null; };
  const save = async () => { setBusy(true); setErr(null); try { await api(`/tests/${testId}/budget5`, { method: "PUT", body: { boxes: list } }); setSaved((n) => n + 1 || 1); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  return (<Modal title="Hide the student's details" onClose={onClose} wide>
    <p className="small" style={{ marginTop: 0 }}>Drag a box over the <b>name, roll number and school</b>. The same boxes are used on every student's sheet in this test. Make them generous.</p>
    <div className="b5-two">
      <div><div ref={area} className="b5-draw" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <Picture path={`/attempts/${sheets[0].id}/files/0`} alt={`First page of ${sheets[0].name}'s sheet`} />
        {[...list, ...(draft ? [draft] : [])].map((b, i) => <span key={i} className="b5-box" style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` }}>{i + 1}</span>)}</div></div>
      <div className="stack">
        {!list.length && <p className="small muted" style={{ margin: 0 }}>No box yet.</p>}
        {list.map((b, i) => <div key={i} className="row wrap" style={{ gap: 8 }}><b className="small">Box {i + 1}</b>
          <select className="input" style={{ width: "auto" }} aria-label={`Pages for box ${i + 1}`} value={b.page} onChange={(e) => { setList(list.map((x, k) => (k === i ? { ...x, page: e.target.value as Box["page"] } : x))); setSaved(0); }}><option value="first">First page only</option><option value="all">Every page</option></select>
          <button className="btn btn-ghost btn-sm" onClick={() => { setList(list.filter((_, k) => k !== i)); setSaved(0); }}>Remove</button></div>)}
        <button className="btn btn-ghost btn-sm" onClick={() => { setList([{ page: "first", x: 0, y: 0, w: 1, h: 0.14 }]); setSaved(0); }}>Use the whole top strip</button>
        <ErrorBox error={err} />
        <button className="btn btn-primary" disabled={!list.length || busy || saved > 0} onClick={() => void save()}>{saved ? "✓ Saved" : "Save and check"}</button>
      </div></div>
    {saved > 0 && <><h3 style={{ margin: "18px 0 4px", fontSize: 16 }}>What the AI will see</h3><p className="small muted" style={{ marginTop: 0 }}>Check every picture. If any name still shows, make the box bigger and save again.</p>
      <div className="b5-grid">{sheets.map((s) => <figure key={`${s.id}-${saved}`} style={{ margin: 0 }}><Picture path={`/attempts/${s.id}/budget5/hidden/1?v=${saved}`} alt={`${s.name}'s first page with details hidden`} style={{ border: "1px solid var(--line)" }} /><figcaption className="small muted">{s.name}</figcaption></figure>)}</div></>}
  </Modal>);
}
function Permission({ rows, onClose }: { rows: Row[]; onClose: () => void }) {
  const toast = useToast(), [list, setList] = useState(rows), [pick, setPick] = useState(new Set<string>()), [note, setNote] = useState(""), [busy, setBusy] = useState(false);
  const save = async (given: boolean) => { setBusy(true); try { await api("/budget5/permission", { method: "PUT", body: { student_ids: [...pick], given, note } }); setList(list.map((r) => (pick.has(r.student_id) ? { ...r, consent: given } : r))); setPick(new Set()); toast.success(given ? "Permission recorded." : "Permission withdrawn."); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); } };
  return (<Modal title="Parents' permission" onClose={onClose}>
    <p className="small" style={{ marginTop: 0 }}>Tick a student only if you have their parent's <b>written</b> permission for AI marking, including by Z.ai, a company that generally processes data in Singapore. Without it, their sheet isn't marked with Budget ₹5.</p>
    <label className="small row" style={{ gap: 6 }}><input type="checkbox" checked={pick.size === list.length && list.length > 0} onChange={(e) => setPick(new Set(e.target.checked ? list.map((r) => r.student_id) : []))} />Select all</label>
    <div style={{ maxHeight: 300, overflowY: "auto", margin: "8px 0" }}>{list.map((r) => <label key={r.student_id} className="row between" style={{ padding: "6px 0", borderTop: "1px solid var(--line)" }}><span className="row" style={{ gap: 8 }}><input type="checkbox" checked={pick.has(r.student_id)} onChange={(e) => { const n = new Set(pick); if (e.target.checked) n.add(r.student_id); else n.delete(r.student_id); setPick(n); }} />{r.name}</span>
      <span className={`badge ${r.consent ? "green" : ""}`}>{r.consent ? "✓ Given" : "Not given"}</span></label>)}</div>
    <label className="field"><span>Note (optional)</span><input className="input" placeholder="e.g. signed form, 20 December" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></label>
    <div className="row wrap" style={{ marginTop: 12 }}><button className="btn btn-primary" disabled={!pick.size || busy} onClick={() => void save(true)}>I have written permission</button><button className="btn btn-ghost" disabled={!pick.size || busy} onClick={() => void save(false)}>Withdraw</button></div>
  </Modal>);
}

// ---- Teacher review of one sheet ----
interface Exam { role: string; model: string; marks: number; status: string; quote: string; criteria_met: string[]; reason: string }
interface RevQ { question_id: string; max: number; final: number; marks: number; by: string; review: string | null; needs_review: boolean; where: unknown[]; examiners: Exam[]; criteria: { id: string; text: string; marks: number }[] }
interface Rev { marked: boolean; settling: boolean; settle_error: string | null; settleable: number; state: string; notes: string[]; cost_inr: number; cap: number; questions: RevQ[]; calls: { call_key: string; model: string; speed: string; state: string; cost_inr: number | null; reserved_inr: number; input_tokens: number | null; output_tokens: number | null; thinking_tokens: number | null }[];
  history: { question_id: string; old_marks: number; new_marks: number; note: string | null; at: string; teacher: string | null }[] }
export function Budget5Review({ attemptId, mode, onSaved }: { attemptId: string; mode?: string; onSaved: () => void }) {
  const { user } = useAuth();
  if (mode !== "budget_5") return null;
  // Everyone, students and parents included, is told how the marks were made.
  return <>{<p className="small muted" style={{ marginTop: 0 }}>AI helped to mark this sheet. A teacher can check and change any mark.</p>}{user!.role !== "student" && <Review attemptId={attemptId} onSaved={onSaved} />}</>;
}
function Review({ attemptId, onSaved }: { attemptId: string; onSaved: () => void }) {
  const r = useApi<Rev>(`/attempts/${attemptId}/budget5`), [all, setAll] = useState(false), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null), settling = Boolean(r.data?.settling);
  useEffect(() => { if (!settling) return; const t = setInterval(() => r.reload(true), 2500); return () => { clearInterval(t); onSaved(); }; }, [settling]); // eslint-disable-line react-hooks/exhaustive-deps
  const settle = async () => { setBusy(true); setErr(null); try { await api(`/attempts/${attemptId}/budget5/settle`, { body: {} }); r.reload(true); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  if (r.loading) return <Loading />;
  if (!r.data) return <ErrorState error={r.error} onRetry={() => r.reload()} />;
  if (!r.data.marked) return null;
  const d = r.data, num = new Map(d.questions.map((q, i) => [q.question_id, i + 1])), todo = d.questions.filter((q) => q.needs_review), list = all ? d.questions : todo;
  return (<section className="stack no-print" style={{ marginBottom: 16 }} aria-label="Budget ₹5 review">
    <div className="card card-pad"><div className="row between wrap"><b>{todo.length ? `${todo.length} answer${todo.length > 1 ? "s" : ""} for you to decide` : "✓ Nothing left to decide"}</b><span className="small">AI cost <b>{rs(d.cost_inr)}</b> of ₹{d.cap}</span></div>
      {d.notes.map((n) => <p key={n} className="small" style={{ color: "var(--amber)", margin: "6px 0 0" }}>{n}</p>)}
      {d.settling ? <div className="row small" style={{ gap: 8, margin: "10px 0" }}><span className="spinner" />The AI is taking another look. This takes about a minute.</div>
        : d.settleable > 0 && <div className="row wrap" style={{ gap: 10, margin: "10px 0" }}><button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void settle()}>Let the AI settle {d.settleable === 1 ? "1 answer" : `${d.settleable} answers`}</button>
          <span className="small muted">Uses only what is left of this sheet's ₹{d.cap} ({rs(Math.max(0, d.cap - d.cost_inr))} at most). Marks you have set stay.</span></div>}
      <ErrorBox error={err ?? (d.settling ? null : d.settle_error)} />
      <button className="btn-link small" onClick={() => setAll(!all)}>{all ? "Show only answers to decide" : "Show every question"}</button>
      <details className="small"><summary>Cost details</summary><div className="table-wrap"><table className="t"><thead><tr><th>Request</th><th>Model</th><th>Tokens in / out (thinking)</th><th>Cost</th></tr></thead><tbody>{d.calls.map((c) => <tr key={c.call_key}><td>{ROLE[c.call_key.split(":")[0]]}{c.state === "failed" ? " (failed)" : ""}</td><td>{c.model}{c.speed === "batch" ? " · batch" : ""}</td><td>{c.input_tokens == null ? "not known, counted at the maximum" : `${c.input_tokens} / ${c.output_tokens} (${c.thinking_tokens})`}</td><td>{rs(c.cost_inr ?? c.reserved_inr)}</td></tr>)}</tbody></table></div></details>
      {d.history.length > 0 && <details className="small"><summary>Changes by teachers ({d.history.length})</summary>{d.history.map((h, i) => <div key={i} className="muted" style={{ padding: "3px 0" }}>Question {num.get(h.question_id)}: {h.old_marks === h.new_marks ? `kept at ${h.new_marks}` : `${h.old_marks} → ${h.new_marks}`} by {h.teacher ?? "a removed teacher"}, {day(h.at)}{h.note ? ` · "${h.note}"` : ""}</div>)}</details>}</div>
    {list.map((q) => <ReviewQuestion key={q.question_id} n={num.get(q.question_id)!} q={q} attemptId={attemptId} onSaved={() => { r.reload(true); onSaved(); }} />)}
  </section>);
}
function ReviewQuestion({ q, n, attemptId, onSaved }: { q: RevQ; n: number; attemptId: string; onSaved: () => void }) {
  const [marks, setMarks] = useState(String(q.marks)), [note, setNote] = useState(""), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null), toast = useToast();
  const v = Number(marks), bad = marks.trim() === "" || !Number.isFinite(v) || v > q.max;
  const save = async () => { setBusy(true); setErr(null); try { const r = await api<{ score: number; left: number }>(`/attempts/${attemptId}/budget5/review`, { body: { question_id: q.question_id, marks: v, note: note.trim() || undefined } }); toast.success(`Question ${n} saved. Total ${r.score}.${r.left ? ` ${r.left} left to decide.` : ""}`); setNote(""); onSaved(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  return (<article className="card card-pad stack" aria-label={`Decide question ${n}`}>
    <div className="row between wrap"><b>Question {n}</b><span className={`badge ${q.needs_review ? "amber" : "green"}`}>{q.needs_review ? "Your decision" : `${q.marks} of ${q.max}`}</span></div>
    {q.needs_review && q.review && <div className="small" style={{ color: "var(--amber)" }}>{q.review}</div>}
    {q.where.length ? q.where.map((_, i) => <Picture key={i} path={`/attempts/${attemptId}/budget5/crop/${encodeURIComponent(q.question_id)}/${i}`} alt={`The student's answer to question ${n}${q.where.length > 1 ? `, part ${i + 1}` : ""}`} style={{ border: "1px solid var(--line)", borderRadius: 8 }} />) : <p className="small muted" style={{ margin: 0 }}>No answer was found on the pages. Please look at the full sheet below.</p>}
    <div className="b5-grid">{q.examiners.map((x) => <div key={x.role} className="b5-exam"><div className="row between"><b className="small">{ROLE[x.role]}</b><b>{x.marks} / {q.max}</b></div><div className="small muted">{x.model}</div><p className="small" style={{ margin: "6px 0" }}><MathText text={x.reason} /></p>
      <ul className="small" style={{ margin: 0, paddingLeft: 0, listStyle: "none" }}>{q.criteria.map((k) => <li key={k.id} style={{ display: "flex", gap: 6 }}><span>{x.criteria_met.includes(k.id) ? "✓" : "✗"}</span><MathText text={k.text} /></li>)}</ul></div>)}</div>
    <form className="row wrap" onSubmit={(e) => { e.preventDefault(); if (!bad) void save(); }}>
      <label className="small">Final mark <input className="input input-sm" style={{ width: 90 }} type="number" step={0.5} max={q.max} value={marks} onChange={(e) => setMarks(e.target.value)} aria-invalid={bad} /> of {q.max}</label>
      <input className="input grow" style={{ minWidth: 160 }} placeholder="Why? (optional)" aria-label={`Note for question ${n}`} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
      <button className="btn btn-primary" disabled={bad || busy}>{busy ? "Saving…" : "Save mark"}</button></form>
    <ErrorBox error={err} />
  </article>);
}
