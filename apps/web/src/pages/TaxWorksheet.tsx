import { useState } from "react";
import { Link } from "react-router-dom";
import type { TaxRecord, taxWorksheet } from "@budgetcents/domain/operations";
import { api, downloadFile } from "../api.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Page, useLoad } from "../ui.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";

type Rule = TaxRecord["mappings"][number];
type Worksheet = ReturnType<typeof taxWorksheet>;
type Summary = Omit<Worksheet, "lines"> & { rowCount: number; unmappedPreview: Worksheet["lines"] };
type Options = { accounts: Array<{ id: string; name: string }>; categories: Array<{ id: string; name: string; group: string }> };

export function TaxWorksheet() {
  const s = useSession();
  const year = Number(todayISO().slice(0, 4));
  const empty: TaxRecord = { kind: "tax-mapping", year, accountId: "", mappings: [] };
  return <Page title="Tax worksheet" lede="Map posted income and expense splits to your own form and line labels. Review uncategorized activity and export the worksheet for preparation.">
    <WorkspaceLibrary kind="tax-mapping" key={`${s.householdId}:${s.spaceId}`} empty={empty} createTitle={`${year} tax worksheet`}
      render={({ value, change, record }) => <TaxForm key={record?.id ?? "draft"} value={value} change={change} id={record?.id} current={record?.payload === value} />} />
  </Page>;
}

function TaxForm({ value, change, id, current }: { value: TaxRecord; change: (value: TaxRecord) => void; id?: string; current: boolean }) {
  const s = useSession();
  const options = useLoad(() => api<Options>(scoped(s.householdId, "/planning-workspaces/tax-options", s.spaceId), { cache: "no-store" }), [s.householdId, s.spaceId, s.tick]);
  const url = id ? scoped(s.householdId, `/planning-workspaces/${id}/tax-export`, s.spaceId) : "";
  const summary = useLoad(() => url && current ? api<Summary>(url, { cache: "no-store" }) : Promise.resolve(undefined), [url, current, s.tick, s.incomingRevision]);
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);
  const edit = (key: string, patch: Partial<Rule>) => change({ ...value, mappings: value.mappings.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const display = current && !summary.loading ? summary.data : undefined;

  async function exportWorksheet() {
    setExportError("");
    setExporting(true);
    try { await downloadFile(`${url}${url.includes("?") ? "&" : "?"}format=csv`, `tax-worksheet-${value.year}.csv`); }
    catch (error) { setExportError(error instanceof Error ? error.message : "Could not export the worksheet."); }
    finally { setExporting(false); }
  }

  return <>
    <section className="card"><h2>Mapping rules</h2>
      {options.error && <ErrorNote message={options.error} onRetry={s.bump} />}
      <div className="workspace-grid">
        <Field label="Tax year"><input type="number" min={1900} max={2200} value={value.year} onChange={(event) => change({ ...value, year: Number(event.target.value) })} /></Field>
        <Field label="Account"><select value={value.accountId} onChange={(event) => change({ ...value, accountId: event.target.value })}>
          <option value="">All visible accounts</option>
          {!!value.accountId && !options.data?.accounts.some((row) => row.id === value.accountId) && <option value={value.accountId}>Previously selected account</option>}
          {options.data?.accounts.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></Field>
      </div>
      <p>Existing tax codes take priority over category rules. The income fallback applies only to income without a matching code or category rule.</p>
      {value.mappings.map((row, index) => <fieldset key={row.key}><legend>Rule {index + 1}</legend>
        <div className="workspace-grid">
          <Field label="Match by"><select value={row.source} onChange={(event) => edit(row.key, { source: event.target.value as Rule["source"], sourceId: "" })}><option value="category">Budget category</option><option value="code">Existing tax code</option><option value="income">Unmapped income</option></select></Field>
          {row.source === "category" && <Field label="Budget category"><select value={row.sourceId} onChange={(event) => edit(row.key, { sourceId: event.target.value })}>
            <option value="">Select category</option>
            {!!row.sourceId && !options.data?.categories.some((item) => item.id === row.sourceId) && <option value={row.sourceId}>Previously selected category</option>}
            {options.data?.categories.map((item) => <option key={item.id} value={item.id}>{item.group} / {item.name}</option>)}
          </select></Field>}
          {row.source === "code" && <Field label="Existing code"><input value={row.sourceId} maxLength={500} onChange={(event) => edit(row.key, { sourceId: event.target.value })} /></Field>}
          <Field label="Form or schedule"><input value={row.form} maxLength={150} onChange={(event) => edit(row.key, { form: event.target.value })} /></Field>
          <Field label="Line or box"><input value={row.line} maxLength={150} onChange={(event) => edit(row.key, { line: event.target.value })} /></Field>
          <Field label="Description"><input value={row.label} maxLength={500} onChange={(event) => edit(row.key, { label: event.target.value })} /></Field>
        </div>
        <button type="button" className="btn-quiet" onClick={() => change({ ...value, mappings: value.mappings.filter((item) => item.key !== row.key) })}>Remove rule</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.mappings.length >= 150} onClick={() => change({ ...value, mappings: [...value.mappings, { key: crypto.randomUUID(), source: "category", sourceId: "", form: "", line: "", label: "" }] })}>Add mapping</button>
    </section>
    <section className="card"><h2>Worksheet preview</h2>
      {!current && <p>Save your rules to refresh the preview.</p>}
      {summary.loading && current && <p role="status">Building worksheet.</p>}
      {summary.error && current && <ErrorNote message={summary.error} onRetry={s.bump} />}
      {exportError && <ErrorNote message={exportError} />}
      {display && <>
        <p>{display.rowCount} rows · {display.unmapped} unmapped · {display.currency}</p>
        {!!display.groups.length && <ul className="workspace-list">{display.groups.map((row) => <li key={JSON.stringify([row.form, row.line, row.label, row.kind])}>{row.form} · {row.line} · {row.label || row.kind} · <Money minor={row.amountMinor} currency={display.currency} /></li>)}</ul>}
        {!!display.unmappedPreview.length && <details><summary>Review unmapped activity</summary><ul className="workspace-list">
          {display.unmappedPreview.map((row) => <li key={`${row.id}:${row.split}`}><Link to={`/activity?ids=${encodeURIComponent(row.id)}`}>{row.date} · {row.payee}</Link><span>{row.category || row.kind} · <Money minor={row.amountMinor} currency={display.currency} /></span></li>)}
        </ul></details>}
        <button className="btn-secondary" type="button" disabled={exporting || s.offline || !!s.user?.privacyMode || !display.rowCount} onClick={exportWorksheet}>Export worksheet CSV</button>
      </>}
    </section>
  </>;
}
