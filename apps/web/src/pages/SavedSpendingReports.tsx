import { useState } from "react";
import type { SpendingFilters, WorkspacePayload } from "@budgetcents/domain";
import { api, downloadFile } from "../api.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { presetSpendingRange } from "../spending-filters.js";
import { ErrorNote, Field, useLoad } from "../ui.js";
import { type SavedWorkspace, useWorkspaces } from "./PlanningWorkspace.js";
import { googleSheetsFeedScript } from "../sheets-feed.js";

type Definition = Extract<WorkspacePayload, { kind: "spending-report" }>;
const periods: Array<[Definition["period"], string]> = [
  ["fixed", "Keep the applied dates"], ["month", "This month to date"], ["last-month", "Last month"], ["90-days", "Last 90 days"], ["year", "This year to date"], ["last-year", "Last year"],
];
const layouts: Record<NonNullable<Definition["layout"]>, string> = {
  transactions: "Transaction rows", categories: "Category totals", merchants: "Merchant totals", accounts: "Account totals",
  daily: "Daily totals", monthly: "Monthly totals",
};

export function SavedSpendingReports({ current, onApply }: { current: SpendingFilters; onApply: (filters: SpendingFilters) => void }) {
  const [open, setOpen] = useState(false);
  return <details className="card report-no-print" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Saved report filters</summary>
    {open && <SavedReports current={current} onApply={onApply} />}
  </details>;
}

function SavedReports({ current, onApply }: { current: SpendingFilters; onApply: (filters: SpendingFilters) => void }) {
  const s = useSession();
  const workspace = useWorkspaces();
  const [title, setTitle] = useState("");
  const [period, setPeriod] = useState<Definition["period"]>("fixed");
  const [layout, setLayout] = useState<NonNullable<Definition["layout"]>>("transactions");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sharing, setSharing] = useState("");
  const [preview, setPreview] = useState("");
  const records = workspace.list?.records.filter((record) => record.payload.kind === "spending-report") ?? [];

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api(workspace.url, { method: "POST", body: JSON.stringify({ title, payload: { kind: "spending-report", filters: current, period, layout } }) }, { queue: false });
      setTitle("");
      s.bump();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not save the report."); }
    finally { setBusy(false); }
  }

  async function remove(record: SavedWorkspace) {
    if (!window.confirm(`Delete saved report ${record.title}?`)) return;
    setBusy(true);
    setError("");
    try {
      await api(scoped(s.householdId, `/planning-workspaces/${record.id}?version=${record.version}`, s.spaceId), { method: "DELETE" }, { queue: false });
      s.bump();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not delete the report."); }
    finally { setBusy(false); }
  }

  return <>
    {workspace.state.error && <ErrorNote message={workspace.state.error} onRetry={s.bump} />}
    {error && <ErrorNote message={error} />}
    <form className="row" onSubmit={save}>
      <Field label="Save applied filters as"><input maxLength={150} required value={title} onChange={(event) => setTitle(event.target.value)} /></Field>
      <Field label="Date range on reopen"><select value={period} onChange={(event) => setPeriod(event.target.value as Definition["period"])}>{periods.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
      <Field label="Report output"><select value={layout} onChange={(event) => setLayout(event.target.value as NonNullable<Definition["layout"]>)}>{Object.entries(layouts).map(([key, title]) => <option key={key} value={key}>{title}</option>)}</select></Field>
      <button className="btn-secondary" disabled={!workspace.list || s.offline || busy || !title.trim()}>Save report</button>
    </form>
    {!!records.length && <ul className="workspace-list">{records.map((record) => {
      if (record.payload.kind !== "spending-report") return null;
      const { filters, period, layout } = record.payload;
      const dates = period === "fixed" ? {} : presetSpendingRange(period, todayISO());
      return <li key={record.id}><strong>{record.title}</strong><span>{period === "fixed" ? `${filters.from} through ${filters.to}` : periods.find(([key]) => key === period)?.[1]} · {layouts[layout ?? "transactions"]}</span>
        <button className="btn-secondary" type="button" onClick={() => onApply({ ...filters, ...dates })}>Open report</button>
        <button className="btn-secondary" type="button" disabled={s.offline || !!s.user?.privacyMode} onClick={() => setPreview(preview === record.id ? "" : record.id)}>{preview === record.id ? "Close output" : "Preview output"}</button>
        <button className="btn-secondary" type="button" disabled={s.offline || !!s.user?.privacyMode} onClick={() => setSharing(sharing === record.id ? "" : record.id)}>{sharing === record.id ? "Close report feeds" : "Manage report feeds"}</button>
        <button className="btn-quiet" type="button" disabled={busy || s.offline} onClick={() => remove(record)}>Delete saved report</button>
        {sharing === record.id && !s.user?.privacyMode && <ReportFeed key={record.id} recordId={record.id} />}
        {preview === record.id && !s.user?.privacyMode && <ReportOutput key={record.id} recordId={record.id} />}
      </li>;
    })}</ul>}
  </>;
}

type Feed = { id: string; label: string; expires_at: string; last_read_at: string | null };
type Issued = { token: string; expiresAt: string; path: string };

function ReportOutput({ recordId }: { recordId: string }) {
  const s = useSession();
  const url = scoped(s.householdId, `/planning-workspaces/${recordId}/report-output`, s.spaceId);
  const state = useLoad(() => api<{ from: string; to: string; columns: string[]; rowCount: number; rows: Array<Record<string, string | number>> }>(url, { cache: "no-store" }), [url, s.tick, s.incomingRevision]);
  const [error, setError] = useState("");
  const report = state.data;
  return <section className="card"><h3>Saved report output</h3>
    {state.error && <ErrorNote message={state.error} onRetry={s.bump} />}
    {error && <ErrorNote message={error} />}
    {report && <>
      <p>{report.from} through {report.to} · Showing {report.rows.length} of {report.rowCount} rows. Amount columns show minor currency units.</p>
      <div className="table-scroll"><table><thead><tr>{report.columns.map((column) => <th key={column}>{column}</th>)}</tr></thead><tbody>
        {report.rows.map((row, index) => <tr key={index}>{report.columns.map((column) => <td key={column}>{row[column]}</td>)}</tr>)}
      </tbody></table></div>
      <button className="btn-secondary" type="button" disabled={s.offline || !report.rowCount} onClick={async () => {
        setError("");
        try { await downloadFile(`${url}${url.includes("?") ? "&" : "?"}format=csv`, "saved-spending.csv"); }
        catch (caught) { setError(caught instanceof Error ? caught.message : "Could not download the report."); }
      }}>Export saved layout CSV</button>
    </>}
  </section>;
}

function ReportFeed({ recordId }: { recordId: string }) {
  const s = useSession();
  const url = scoped(s.householdId, `/planning-workspaces/${recordId}/read-tokens`, s.spaceId);
  const [tick, setTick] = useState(0);
  const feeds = useLoad(() => api<{ path: string; tokens: Feed[] }>(url, { cache: "no-store" }), [url, tick]);
  const [name, setName] = useState("Spreadsheet");
  const [days, setDays] = useState(30);
  const [issued, setIssued] = useState<Issued>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const endpoint = issued ? new URL(issued.path, window.location.origin).href : "";

  async function revoke(id: string) {
    if (!window.confirm("Revoke access for this report key?")) return;
    setBusy(true); setError("");
    try {
      await api(scoped(s.householdId, `/planning-workspaces/${recordId}/read-tokens/${id}`, s.spaceId), { method: "DELETE" }, { queue: false });
      setIssued(undefined); setTick((value) => value + 1);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not revoke report access."); }
    finally { setBusy(false); }
  }

  return <section className="card"><h3>Report feed access</h3>
    <p>Each key reads this saved report and expires automatically. Anyone with the key can read the rows it exports. Keep connected spreadsheets and keys private.</p>
    {feeds.error && <ErrorNote message={feeds.error} />}
    {error && <ErrorNote message={error} />}
    <form className="row" onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true); setError(""); setIssued(undefined);
      try {
        const received = await api<Issued>(url, { method: "POST", body: JSON.stringify({ label: name, validDays: days }) }, { queue: false });
        setIssued(received); setTick((value) => value + 1);
      } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not issue a report key."); }
      finally { setBusy(false); }
    }}>
      <Field label="Key label"><input required value={name} maxLength={150} onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="Valid for days"><input required type="number" min={1} max={90} value={days} onChange={(event) => setDays(Number(event.target.value))} /></Field>
      <button className="btn-secondary" disabled={busy || s.offline || !name.trim()}>Create read-only key</button>
    </form>
    {issued && <>
      <p>Copy this key now. It appears once and expires {new Date(issued.expiresAt).toLocaleString()}.</p>
      <Field label="Report key"><input readOnly value={issued.token} onFocus={(event) => event.target.select()} /></Field>
      <Field label="JSON endpoint"><input readOnly value={endpoint} onFocus={(event) => event.target.select()} /></Field>
      <details><summary>Excel Power Query setup</summary>
        <p>In Excel, create a blank query, open Advanced Editor, and paste the query below. Choose Anonymous for the URL connection if Excel asks. Use Refresh All to pull fresh rows.</p>
        <Field label="Power Query formula"><textarea readOnly rows={5} value={`let\n  Source = Csv.Document(Web.Contents("${endpoint}?format=csv", [Headers=[Authorization="Bearer ${issued.token}"]]), [Delimiter=",", Encoding=65001, QuoteStyle=QuoteStyle.Csv]),\n  Result = Table.PromoteHeaders(Source, [PromoteAllScalars=true])\nin\n  Result`} onFocus={(event) => event.target.select()} /></Field>
      </details>
      <details><summary>Google Sheets setup</summary>
        <p>In a private Sheet, open Extensions → Apps Script and paste this script. Add a Script Property named BHQ_REPORT_KEY with the report key. Run refreshBudgetReport to create the report tab, and run enableHourlyBudgetRefresh if you want hourly updates.</p>
        <Field label="Google Sheets Apps Script"><textarea readOnly rows={8} value={googleSheetsFeedScript(endpoint)} onFocus={(event) => event.target.select()} /></Field>
      </details>
    </>}
    {!!feeds.data?.tokens.length && <ul className="workspace-list">{feeds.data.tokens.map((item) => <li key={item.id}>
      <strong>{item.label}</strong><span>Expires {new Date(item.expires_at).toLocaleString()} · {item.last_read_at ? `Last read ${new Date(item.last_read_at).toLocaleString()}` : "No reads yet"}</span>
      <button type="button" className="btn-quiet" disabled={busy || s.offline} onClick={() => void revoke(item.id)}>Revoke key</button>
    </li>)}</ul>}
  </section>;
}
