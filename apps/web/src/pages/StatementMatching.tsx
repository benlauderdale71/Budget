import { useState } from "react";
import { Link } from "react-router-dom";
import { parseCsv } from "@budgetcents/domain/importers";
import { commerceCsvRows, type CommerceRecord, type MatchableTransaction } from "@budgetcents/domain/operations";
import { api } from "../api.js";
import { minorToInput } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Page } from "../ui.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";

type Candidate = MatchableTransaction & { distance: number; merchantMatch: boolean };
type Columns = Parameters<typeof commerceCsvRows>[1];
const fields: Array<[keyof Columns, string, string[]]> = [
  ["reference", "Reference", ["orderid", "transactionid", "id", "reference"]],
  ["date", "Date", ["orderdate", "transactiondate", "datetime", "date"]],
  ["amount", "Amount", ["amounttotal", "totalcharged", "ordertotal", "totalowed", "amount", "total"]],
  ["currency", "Currency", ["currency", "currencycode"]],
  ["description", "Description", ["title", "productname", "note", "description"]],
  ["status", "Status", ["status", "orderstatus"]],
];
const normalized = (header: string) => header.toLowerCase().replace(/[^a-z0-9]/g, "");

export function StatementMatching() {
  const s = useSession();
  const empty: CommerceRecord = { kind: "commerce", provider: "amazon", rows: [] };
  return <Page title="Amazon & Venmo matching" lede="Attach statement references and descriptions to posted ledger activity. Confirm each match before you save.">
    <WorkspaceLibrary kind="commerce" key={`${s.householdId}:${s.spaceId}`} empty={empty} createTitle="Statement matches" render={({ value, change, record }) => <MatchEditor key={record?.id ?? "new"} value={value} change={change} />} />
  </Page>;
}

function MatchEditor({ value, change }: { value: CommerceRecord; change: (value: CommerceRecord) => void }) {
  const s = useSession();
  const [raw, setRaw] = useState<string[][]>([]);
  const [header, setHeader] = useState(0);
  const [columns, setColumns] = useState<Columns>();
  const [fallback, setFallback] = useState(s.currency);
  const [review, setReview] = useState<ReturnType<typeof commerceCsvRows>>();
  const [candidates, setCandidates] = useState<Record<string, Candidate[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);

  function chooseHeader(rows: string[][], index: number) {
    setHeader(index);
    setReview(undefined);
    const labels = (rows[index] ?? []).map(normalized);
    setColumns(Object.fromEntries(fields.map(([key, , aliases]) => [key, aliases.map((alias) => labels.indexOf(alias)).find((item) => item >= 0) ?? -1])) as Columns);
  }

  async function readFile(file?: File) {
    if (!file) return;
    setReview(undefined); setRaw([]); setError("");
    if (file.size > 2_000_000) { setError("Choose a CSV smaller than 2 MB."); return; }
    try {
      const rows = parseCsv(await file.text());
      if (!rows.length) throw new Error("This CSV has no rows.");
      const start = rows.slice(0, 25).findIndex((row) => fields.slice(0, 3).every(([, , aliases]) => row.some((name) => aliases.includes(normalized(name)))));
      setRaw(rows);
      chooseHeader(rows, Math.max(0, start));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not open the statement."); }
  }

  async function findMatches() {
    setBusy(true); setError("");
    try {
      const result = await api<{ results: Array<{ key: string; candidates: Candidate[] }> }>(scoped(s.householdId, "/planning-workspaces/commerce-matches", s.spaceId), { method: "POST", body: JSON.stringify(value), cache: "no-store" }, { queue: false });
      setCandidates(Object.fromEntries(result.results.map((row) => [row.key, row.candidates])));
      setSearched(true);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not find matching transactions."); }
    finally { setBusy(false); }
  }

  return <>
    <section className="card"><h2>Load statement CSV</h2>
      <Field label="Provider"><select value={value.provider} disabled={!!value.rows.length || busy} onChange={(event) => { setReview(undefined); change({ ...value, provider: event.target.value as CommerceRecord["provider"] }); }}><option value="amazon">Amazon</option><option value="venmo">Venmo</option></select></Field>
      <p>Use one row per charge, refund, or Venmo transfer. For Amazon, enter purchase amounts as positive and refunds as negative. For Venmo, use signed amounts as shown in the statement.</p>
      <Field label="Choose CSV"><input type="file" accept=".csv,text/csv" disabled={busy || !!value.rows.length} onChange={(event) => {
        void readFile(event.target.files?.[0]); event.target.value = "";
      }} /></Field>
      {!!raw.length && columns && <div className="workspace-grid">
        <Field label="Header row"><select value={header} onChange={(event) => chooseHeader(raw, Number(event.target.value))}>
          {raw.slice(0, 25).map((row, index) => <option key={index} value={index}>{index + 1} · {row.filter(Boolean).slice(0, 4).join(", ").slice(0, 130)}</option>)}
        </select></Field>
        {fields.map(([key, label]) => <Field label={`${label} column`} key={key}><select value={columns[key]} onChange={(event) => {
          setColumns({ ...columns, [key]: Number(event.target.value) }); setReview(undefined);
        }}>
          <option value={-1}>Skip column</option>
          {raw[header].map((name, index) => <option key={index} value={index}>{name || `Column ${index + 1}`}</option>)}
        </select></Field>)}
        <Field label="Currency when blank"><input maxLength={3} value={fallback} onChange={(event) => { setFallback(event.target.value); setReview(undefined); }} /></Field>
        <button className="btn-secondary" type="button" disabled={fields.slice(0, 3).some(([key]) => columns[key] < 0) || new Set([columns.reference, columns.date, columns.amount]).size < 3 || !/^[A-Z]{3}$/i.test(fallback)} onClick={() => setReview(commerceCsvRows(raw.slice(header + 1), columns, value.provider, fallback))}>Check CSV rows</button>
      </div>}
      {review && <>
        <p>{review.output.length} eligible rows · {review.ignored} skipped · {review.duplicate} repeated references · {review.errors.length} needing correction</p>
        {!!review.duplicate && <p>Prepare unique references for each posted charge. Consolidate item rows into their charged total where necessary.</p>}
        {!!review.errors.length && <ul className="workspace-list">{review.errors.slice(0, 10).map((row) => <li key={row.row}>CSV row {row.row + header + 1} · {row.message}</li>)}</ul>}
        {review.output.length > 100 && <p>Split this statement into files with up to 100 eligible rows each.</p>}
        <button className="btn" type="button" disabled={!review.output.length || review.output.length > 100 || !!review.errors.length || !!review.duplicate} onClick={() => {
          change({ ...value, rows: review.output }); setRaw([]); setReview(undefined); setCandidates({}); setSearched(false);
        }}>Load eligible rows</button>
      </>}
    </section>
    <section className="card"><h2>Match posted activity</h2>
      {error && <ErrorNote message={error} />}
      <button className="btn-secondary" type="button" disabled={!value.rows.length || busy || s.offline} onClick={() => void findMatches()}>{busy ? "Checking ledger" : "Find matching transactions"}</button>
      <p>{value.rows.filter((row) => row.transactionId).length} of {value.rows.length} rows linked</p>
      {value.rows.map((row) => <div className="card" key={row.key}>
        <strong>{row.reference}</strong><p>{row.date} · {row.description || value.provider} · <Money minor={row.amountMinor} currency={row.currency} /></p>
        <Field label="Posted transaction"><select value={row.transactionId} disabled={busy} onChange={(event) => change({
          ...value, rows: value.rows.map((item) => item.key === row.key ? { ...item, transactionId: event.target.value } : item),
        })}>
          <option value="">Leave unmatched</option>
          {!!row.transactionId && !candidates[row.key]?.some((item) => item.id === row.transactionId) && <option value={row.transactionId}>Previously matched transaction</option>}
          {candidates[row.key]?.map((item) => <option key={item.id} value={item.id} disabled={value.rows.some((other) => other.key !== row.key && other.transactionId === item.id)}>
            {item.date} · {item.payee}{s.user?.privacyMode ? "" : ` · ${minorToInput(item.amountMinor, item.currency)} ${item.currency}`}
          </option>)}
        </select></Field>
        {row.transactionId && <Link to={`/activity?ids=${encodeURIComponent(row.transactionId)}`}>Open ledger entry</Link>}
        {searched && !candidates[row.key]?.length && <p>No posted entries found with the same amount and currency within ten days.</p>}
        <button className="btn-quiet" type="button" disabled={busy} onClick={() => change({ ...value, rows: value.rows.filter((item) => item.key !== row.key) })}>Remove row</button>
      </div>)}
    </section>
  </>;
}
