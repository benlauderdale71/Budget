import { useState } from "react";
import type { SpendingFilters, WorkspacePayload } from "@budgetcents/domain";
import { api } from "../api.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { presetSpendingRange } from "../spending-filters.js";
import { ErrorNote, Field } from "../ui.js";
import { type SavedWorkspace, useWorkspaces } from "./PlanningWorkspace.js";

type Definition = Extract<WorkspacePayload, { kind: "spending-report" }>;
const periods: Array<[Definition["period"], string]> = [
  ["fixed", "Keep the applied dates"], ["month", "This month to date"], ["last-month", "Last month"], ["90-days", "Last 90 days"], ["year", "This year to date"], ["last-year", "Last year"],
];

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const records = workspace.list?.records.filter((record) => record.payload.kind === "spending-report") ?? [];

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api(workspace.url, { method: "POST", body: JSON.stringify({ title, payload: { kind: "spending-report", filters: current, period } }) }, { queue: false });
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
      <button className="btn-secondary" disabled={!workspace.list || s.offline || busy || !title.trim()}>Save report</button>
    </form>
    {!!records.length && <ul className="workspace-list">{records.map((record) => {
      if (record.payload.kind !== "spending-report") return null;
      const { filters, period } = record.payload;
      const dates = period === "fixed" ? {} : presetSpendingRange(period, todayISO());
      return <li key={record.id}><strong>{record.title}</strong><span>{period === "fixed" ? `${filters.from} through ${filters.to}` : periods.find(([key]) => key === period)?.[1]}</span>
        <button className="btn-secondary" type="button" onClick={() => onApply({ ...filters, ...dates })}>Open report</button>
        <button className="btn-quiet" type="button" disabled={busy || s.offline} onClick={() => remove(record)}>Delete saved report</button>
      </li>;
    })}</ul>}
  </>;
}
