// Platform owner (super-admin) page: every institute's credits, free monthly credits, prices and backups.
import { useEffect, useState } from "react";
import { api, fmtDate } from "../../lib/api";
import { Empty, ErrorState, Loading, PageTitle, SkeletonTable, useApi } from "../../components/ui";
import { useToast } from "../../components/toast";

interface OrgRow { id: string; name: string; city: string | null; created_at: string; is_demo: number; own_key: boolean; students: number; used_this_month: number; monthly_free_credits: number | null;
  balance: { free: number; paid: number; total: number; monthly_free: number } | null }
type Mode = "mixed" | "budget" | "sonnet" | "opus";
interface PlatformSettings { prices: Record<string, number>; default_prices: Record<string, number>; monthly_free: number; platform_key: boolean;
  mode_multipliers: Record<Mode, number>; default_mode_multipliers: Record<Mode, number> }
const MODE_LABEL: Record<Mode, string> = { mixed: "Mixed", budget: "Budget", sonnet: "Sonnet for everything", opus: "Opus for everything" };
interface Backup { file: string; size: number; created_at: string }

const LABEL: Record<string, string> = { paper_import: "Read a question paper", paper_generate: "Generate a paper", mark_sheet: "Mark one answer sheet", practice_set: "Fix-it practice (per student)", reteach_brief: "Re-teach brief", question_assist: "AI help on one question" };
const fmt = (n: number) => (Math.round(n * 100) / 100).toLocaleString("en-IN");

interface Status { uptime_min: number; memory_mb: number; disk: { free_gb: number; total_gb: number } | null; oldest_queued: string | null; platform_key: boolean;
  sheets: { waiting: number; marked_today: number; failed_today: number }; queue: { type: string; status: string; n: number }[];
  failed: { type: string; last_error: string | null; n: number }[]; ai: { key: string; running: number; waiting: number; limit: number; paused: boolean }[];
  running: { id: string; type: string; org: string | null; stage: string | null; started_at: string; attempts: number }[]; errors_24h: number; storage_persistent: boolean; cloud: { last_saved: string | null; error: string | null } | null }
const JOB: Record<string, string> = { mark_attempt: "Marking sheets", process_document: "Reading uploads", import_paper: "Reading papers", generate_paper: "Writing papers",
  identify_pages: "Matching pages to students", build_practice: "Fix-it practice", reteach_brief: "Re-teach briefs", tag_subtopics: "Tagging topics", question_assist: "Question help", send_report: "Report emails" };
const minutesAgo = (s: string) => Math.max(0, Math.round((Date.now() - Date.parse(s.replace(" ", "T") + "Z")) / 60000));

/** Live system status (refreshes every 15 s): what's queued, what's running, memory and disk. */
function SystemStatus() {
  const st = useApi<Status>("/admin/status");
  useEffect(() => { const t = setInterval(() => st.reload(true), 15000); return () => clearInterval(t); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (st.loading) return <div className="card card-pad" style={{ marginBottom: 16 }}><Loading lines={3} /></div>;
  if (!st.data) return <div className="card" style={{ marginBottom: 16 }}><ErrorState error={st.error} onRetry={() => st.reload()} /></div>;
  const d = st.data;
  const busy = d.queue.filter((q) => q.status === "queued" || q.status === "processing");
  const lowDisk = d.disk && d.disk.free_gb < Math.max(1, d.disk.total_gb * 0.15);
  return (
    <div className="card card-pad stack" style={{ marginBottom: 16 }}>
      <div className="row between wrap"><b>System status</b><span className="small muted">Live · up {d.uptime_min < 120 ? `${d.uptime_min} min` : `${Math.round(d.uptime_min / 60)} h`}</span></div>
      <div className="grid g4">
        <div><div className="small muted">Sheets waiting to be marked</div><b style={{ fontSize: 22 }}>{d.sheets.waiting}</b>{d.oldest_queued && d.sheets.waiting > 0 && <div className="small muted">oldest {minutesAgo(d.oldest_queued)} min ago</div>}</div>
        <div><div className="small muted">Marked in the last 24 h</div><b style={{ fontSize: 22 }}>{d.sheets.marked_today}</b>{d.sheets.failed_today > 0 && <div className="small" style={{ color: "var(--red)" }}>{d.sheets.failed_today} failed</div>}</div>
        <div><div className="small muted">Server memory</div><b style={{ fontSize: 22 }}>{d.memory_mb} MB</b></div>
        <div><div className="small muted">Disk free</div><b style={{ fontSize: 22, color: lowDisk ? "var(--red)" : undefined }}>{d.disk ? `${d.disk.free_gb} GB` : "–"}</b>{d.disk && <div className="small muted">of {d.disk.total_gb} GB</div>}</div>
      </div>
      {d.cloud && (d.cloud.error ? <div className="error-box"><b>Saving to cloud storage is failing.</b> New data will be lost if the server restarts. {d.cloud.error}</div>
        : <div className="small muted">Data is kept in cloud storage{d.cloud.last_saved ? `, last saved ${new Date(d.cloud.last_saved).toLocaleTimeString("en-IN")}` : ""}.</div>)}
      {!d.storage_persistent && <div className="error-box"><b>Data is not on a persistent disk.</b> Every update or restart of the server erases all institutes, students, tests and uploads.
        In Render: your service → Disks → Add disk, mount path <b>/data</b>. Do this before any school uses the app.</div>}
      {lowDisk && <div className="error-box">Disk space is running low. Increase the disk size in Render (Disks) before uploads start failing.</div>}
      <div className="small">
        {busy.length ? busy.map((q) => <span key={q.type + q.status} className="badge" style={{ marginRight: 6 }}>{JOB[q.type] ?? q.type}: {q.n} {q.status === "processing" ? "running" : "waiting"}</span>) : <span className="muted">Nothing in the queue.</span>}
        {d.ai.map((a) => <span key={a.key} className={`badge ${a.paused ? "amber" : ""}`} style={{ marginRight: 6 }}>Claude ({a.key}): {a.running}/{a.limit} at once{a.waiting ? `, ${a.waiting} waiting` : ""}{a.paused ? ", paused: Claude said busy" : ""}</span>)}
      </div>
      {d.running.length > 0 && (
        <details className="small"><summary>What's running now ({d.running.length})</summary>
          {d.running.map((r) => <div key={r.id} className="muted">{JOB[r.type] ?? r.type} · {r.org ?? "—"} · {r.stage ?? "starting"} · {minutesAgo(r.started_at)} min{r.attempts > 1 ? ` · try ${r.attempts}` : ""}</div>)}
        </details>)}
      {d.failed.length > 0 && <div className="small"><b>Failed in the last 24 h:</b>{d.failed.map((f, i) => <div key={i} className="muted">{f.n} × {JOB[f.type] ?? f.type}: {f.last_error ?? "unknown error"}</div>)}</div>}
      <div className="small muted">{d.errors_24h ? `${d.errors_24h} error${d.errors_24h > 1 ? "s" : ""} recorded in the last 24 h (see Recent errors below).` : "No errors recorded in the last 24 h."}</div>
    </div>
  );
}

interface ErrRow { id: string; at: string; source: string; code: string | null; message: string; route: string | null; ref: string | null; request_id: string | null; job_id: string | null; org: string | null; user: string | null }
const SOURCE: Record<string, string> = { http: "Server", job: "AI / background job", process: "Server crash", client: "Browser" };
/** Every recorded error, searchable by the error ID people quote ("ref E-7F3K2Q"); click one for the full detail. */
function ErrorLog() {
  const [q, setQ] = useState("");
  const [source, setSource] = useState("");
  const [search, setSearch] = useState("");
  const list = useApi<{ errors: ErrRow[]; by_code: { code: string | null; n: number }[]; codes: Record<string, string> }>(
    `/admin/errors?limit=50${source ? `&source=${source}` : ""}${search ? `&q=${encodeURIComponent(search)}` : ""}`);
  const [open, setOpen] = useState<string | null>(null);
  const detail = useApi<ErrRow & { detail: string | null; explanation: string | null }>(open ? `/admin/errors/${open}` : null);
  return (
    <div className="card card-pad stack" style={{ marginBottom: 16 }}>
      <div className="row between wrap"><b>Recent errors</b><span className="small muted">Kept 30 days. Search the reference people send you (e.g. E-7F3K2Q).</span></div>
      <form className="row wrap" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
        <input className="input" style={{ maxWidth: 260 }} aria-label="Search errors" placeholder="Error ID, request ID or words" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" style={{ maxWidth: 200 }} aria-label="Where" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">Everywhere</option>{Object.entries(SOURCE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button className="btn btn-ghost btn-sm">Search</button>
      </form>
      {list.data?.by_code.length ? <div className="small">{list.data.by_code.map((c) => <span key={c.code ?? "-"} className="badge" style={{ marginRight: 6 }} title={c.code ? list.data!.codes[c.code] : undefined}>{c.code ?? "—"}: {c.n} today</span>)}</div> : null}
      {list.loading ? <Loading lines={3} /> : list.error && !list.data ? <ErrorState error={list.error} onRetry={() => list.reload()} />
        : !list.data?.errors.length ? <p className="small muted" style={{ margin: 0 }}>{search ? "No error matches that search." : "No errors recorded. 🎉"}</p> : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>When</th><th>Reference</th><th>Where</th><th>What happened</th><th>Institute</th></tr></thead>
          <tbody>{list.data.errors.map((e) => (
            <tr key={e.id} style={{ cursor: "pointer" }} onClick={() => setOpen(open === e.id ? null : e.id)}>
              <td className="small">{new Date(e.at).toLocaleString("en-IN", { dateStyle: "short", timeStyle: "short" })}</td>
              <td className="small"><b>{e.id}</b>{e.code && <div className="muted">{e.code}</div>}</td>
              <td className="small">{SOURCE[e.source] ?? e.source}{e.route && <div className="muted">{e.route}</div>}</td>
              <td className="small">{e.message.slice(0, 160)}{e.ref && <div className="muted">{e.ref}</div>}</td>
              <td className="small">{e.org ?? "—"}{e.user && <div className="muted">{e.user}</div>}</td>
            </tr>))}
          </tbody>
        </table></div>
      )}
      {open && (detail.loading ? <Loading lines={4} /> : detail.data && (
        <div className="panel-card small" role="region" aria-label={`Error ${detail.data.id}`}>
          <div className="row between"><b>{detail.data.id}{detail.data.code ? ` · ${detail.data.code}` : ""}</b><button className="btn btn-ghost btn-sm" onClick={() => setOpen(null)}>Close</button></div>
          {detail.data.explanation && <div><b>What it means:</b> {detail.data.explanation}</div>}
          <div><b>Message:</b> {detail.data.message}</div>
          {detail.data.ref && <div><b>About:</b> {detail.data.ref}</div>}
          <div className="muted">{[detail.data.request_id && `request ${detail.data.request_id}`, detail.data.job_id && `job ${detail.data.job_id}`].filter(Boolean).join(" · ")}</div>
          {detail.data.detail && <pre style={{ whiteSpace: "pre-wrap", fontSize: 11, maxHeight: 260, overflow: "auto", background: "var(--bg-2)", padding: 10, borderRadius: 8, margin: 0 }}>{detail.data.detail}</pre>}
        </div>))}
    </div>
  );
}

export default function Platform() {
  const orgs = useApi<OrgRow[]>("/admin/orgs");
  const settings = useApi<PlatformSettings>("/admin/settings");
  const backups = useApi<{ backups: Backup[] }>("/admin/backups");
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast.success(ok); orgs.reload(true); settings.reload(true); backups.reload(true); } catch (e) { toast.error((e as Error).message); }
    finally { setBusy(false); }
  };
  const addCredits = (o: OrgRow) => {
    const a = prompt(`Credits to add for ${o.name} (use a minus sign to remove):`, "500");
    if (!a || !Number(a)) return;
    const note = prompt("Note (shown to the institute):", "Credits added by Veda Vidya") ?? "";
    if (!note.trim()) return;
    void act(() => api(`/admin/orgs/${o.id}/credits`, { body: { amount: Number(a), note: note.trim() } }), `${Number(a) > 0 ? "Added" : "Removed"} ${Math.abs(Number(a))} credits for ${o.name}.`);
  };
  const setQuota = (o: OrgRow) => {
    const v = prompt(`Free credits per month for ${o.name}. Leave empty to use the platform default (${settings.data?.monthly_free ?? ""}).`, o.monthly_free_credits == null ? "" : String(o.monthly_free_credits));
    if (v === null) return;
    void act(() => api(`/admin/orgs/${o.id}/quota`, { method: "PUT", body: { monthly_free_credits: v.trim() === "" ? null : Number(v) } }), `Monthly free credits updated for ${o.name} (from next month).`);
  };

  return (
    <>
      <PageTitle title="Platform" sub="Institutes, credits and backups (only you can see this)">
        <button className="btn btn-ghost" disabled={busy} onClick={() => act(() => api("/admin/backup", { body: {} }), "Backup saved.")}>Back up now</button>
      </PageTitle>
      <SystemStatus />
      <ErrorLog />
      {settings.data && !settings.data.platform_key && <div className="error-box" style={{ marginBottom: 14 }}>The platform Claude key isn't set (PLATFORM_CLAUDE_KEY). Until it is, only institutes with their own key can use AI.</div>}

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-pad" style={{ paddingBottom: 0 }}><b>Institutes</b></div>
        {orgs.loading ? <div className="card-pad"><SkeletonTable rows={3} cols={5} /></div> : orgs.error && !orgs.data ? <ErrorState error={orgs.error} onRetry={() => orgs.reload()} /> : !orgs.data?.length ? <Empty title="No institutes yet" /> : (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Institute</th><th>Students</th><th>Credits left</th><th>Used this month</th><th>Free / month</th><th></th></tr></thead>
            <tbody>{orgs.data.map((o) => (
              <tr key={o.id}>
                <td><b>{o.name}</b><div className="small muted">{[o.city, `since ${fmtDate(o.created_at)}`].filter(Boolean).join(" · ")}</div></td>
                <td className="small">{o.students}</td>
                <td className="small">{o.is_demo ? "Demo" : o.own_key ? <span className="badge">Own key</span> : o.balance ? <><b style={{ color: o.balance.total <= 0 ? "var(--red)" : undefined }}>{fmt(o.balance.total)}</b><span className="muted"> ({fmt(o.balance.free)} free + {fmt(o.balance.paid)} added)</span></> : "—"}</td>
                <td className="small">{fmt(o.used_this_month)}</td>
                <td className="small">{o.monthly_free_credits ?? <span className="muted">{settings.data?.monthly_free} (default)</span>}</td>
                <td><div className="row" style={{ justifyContent: "flex-end" }}>{!o.is_demo && <>
                  <button className="btn btn-ghost btn-sm" onClick={() => addCredits(o)}>Add credits</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => setQuota(o)}>Free / month</button></>}</div></td>
              </tr>))}
            </tbody>
          </table></div>
        )}
      </div>

      <div className="grid g2">
        <div className="card card-pad stack">
          <b>Prices and free credits</b>
          {settings.loading ? <Loading lines={6} /> : !settings.data ? <ErrorState error={settings.error} onRetry={() => settings.reload()} /> : (
            <form className="stack" onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const prices = Object.fromEntries(Object.keys(settings.data!.prices).map((k) => [k, Number(f.get(k))]));
              const mode_multipliers = Object.fromEntries((Object.keys(MODE_LABEL) as Mode[]).map((m) => [m, Number(f.get(`mult_${m}`))]));
              void act(() => api("/admin/settings", { method: "PUT", body: { prices, monthly_free: Number(f.get("monthly_free")), mode_multipliers } }), "Prices saved.");
            }}>
              <label className="field"><span>Default free credits per institute per month</span><input className="input" name="monthly_free" type="number" min={0} defaultValue={settings.data.monthly_free} /></label>
              {Object.entries(settings.data.prices).map(([k, v]) => (
                <label key={k} className="field"><span>{LABEL[k] ?? k} <span className="muted">(default {settings.data!.default_prices[k]})</span></span><input className="input" name={k} type="number" min={0} step={0.5} defaultValue={v} /></label>
              ))}
              <div className="stack" style={{ gap: 8, borderTop: "1px solid var(--line)", paddingTop: 12 }}>
                <b className="small">Marking price × marking quality</b>
                <p className="small muted" style={{ margin: 0 }}>Stronger models cost more to run, so marking a sheet costs the price above times this number.</p>
                <div className="grid g3">
                  {(Object.keys(MODE_LABEL) as Mode[]).map((m) => (
                    <label key={m} className="field"><span>{MODE_LABEL[m]} <span className="muted">(default ×{settings.data!.default_mode_multipliers[m]})</span></span>
                      <input className="input" name={`mult_${m}`} type="number" min={0} max={100} step={0.5} defaultValue={settings.data!.mode_multipliers[m]} /></label>
                  ))}
                </div>
              </div>
              <button className="btn btn-primary">Save</button>
            </form>
          )}
        </div>
        <div className="card card-pad stack">
          <b>Backups</b>
          <p className="small muted" style={{ margin: 0 }}>A copy of the database is made every day; the newest 14 are kept.</p>
          {backups.loading ? <Loading /> : backups.error && !backups.data ? <ErrorState error={backups.error} onRetry={() => backups.reload()} /> : !backups.data?.backups.length ? <p className="small muted">No backups yet. The first daily copy is made shortly after the server starts.</p> : (
            <div className="table-wrap"><table className="t"><tbody>
              {backups.data.backups.map((b) => <tr key={b.file}><td className="small">{b.file}</td><td className="small" style={{ textAlign: "right" }}>{Math.round(b.size / 1024)} KB</td></tr>)}
            </tbody></table></div>
          )}
        </div>
      </div>
    </>
  );
}
