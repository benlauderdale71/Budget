import { useState } from "react";
import { Link } from "react-router-dom";
import { parseCsv } from "@budgetcents/domain/importers";
import { commerceCsvRows, type CommerceRecord, type MatchableTransaction } from "@budgetcents/domain/operations";
import { amazonGroupError, type ChargeGroup, type amazonChargeSuggestions } from "@budgetcents/domain/amazon-matching";
import { api } from "../api.js";
import { minorToInput } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Page } from "../ui.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";
import { VenmoDetails } from "./VenmoDetails.js";

type Candidate = MatchableTransaction & { distance: number; merchantMatch: boolean };
type Columns = Parameters<typeof commerceCsvRows>[1];
const fields: Array<[keyof Columns, string, string[]]> = [
  ["reference", "Reference", ["orderitemid", "lineitemid", "chargeid", "transactionid", "asin", "orderid", "id", "reference"]],
  ["date", "Date", ["chargedate", "refunddate", "shipmentdate", "shipdate", "orderdate", "transactiondate", "datetime", "date"]],
  ["amount", "Amount", ["itemtotal", "itemtotalwithtax", "refundamount", "amounttotal", "totalcharged", "ordertotal", "totalowed", "amount", "total"]],
  ["currency", "Currency", ["currency", "currencycode"]],
  ["description", "Description", ["title", "productname", "note", "description"]],
  ["status", "Status", ["status", "orderstatus"]],
  ["orderId", "Amazon order ID", ["orderid", "amazonorderid"]],
  ["from", "Venmo sender", ["from", "sender"]],
  ["to", "Venmo recipient", ["to", "recipient"]],
  ["type", "Venmo transaction type", ["type", "transactiontype"]],
  ["fundingSource", "Venmo funding source", ["fundingsource", "fundingmethod"]],
  ["destination", "Venmo destination", ["destination"]],
  ["fee", "Venmo fee", ["amountfee", "amountfees", "fee", "fees"]],
];
const venmoFields = new Set(["from", "to", "type", "fundingSource", "destination", "fee"]);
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
  const [positiveRefunds, setPositiveRefunds] = useState(false);
  const [review, setReview] = useState<ReturnType<typeof commerceCsvRows>>();
  const [candidates, setCandidates] = useState<Record<string, Candidate[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);
  const groups = value.groups ?? [];
  const groupedRows = new Set(groups.flatMap((group) => group.rowKeys));
  const usedTransactions = new Set([...value.rows.flatMap((row) => row.transactionId ? [row.transactionId] : []), ...groups.flatMap((group) => group.transactionIds)]);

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
      {value.provider === "amazon" ? <p>Use one row per item, charge, or refund. Map Order ID separately so you can select all available items from an order. Use positive purchase amounts and negative refunds. Include tax and shipping in charged amounts where applicable.</p>
        : <p>Use signed amounts as shown in the Venmo statement.</p>}
      {value.provider === "amazon" && <p><a href="https://www.amazon.com/gp/privacycentral/dsar/preview.html" target="_blank" rel="noopener noreferrer">Request your Amazon order data</a> · Provider access is required for automatic Amazon Business downloads.</p>}
      {value.provider === "venmo" && <p><a href="https://help.venmo.com/cs/articles/transaction-history-vhel281" target="_blank" rel="noopener noreferrer">Download Venmo statements</a> · Provider access is required for direct personal account sync.</p>}
      <Field label="Choose CSV"><input type="file" accept=".csv,text/csv" disabled={busy || !!value.rows.length} onChange={(event) => {
        void readFile(event.target.files?.[0]); event.target.value = "";
      }} /></Field>
      {!!raw.length && columns && <div className="workspace-grid">
        <Field label="Header row"><select value={header} onChange={(event) => chooseHeader(raw, Number(event.target.value))}>
          {raw.slice(0, 25).map((row, index) => <option key={index} value={index}>{index + 1} · {row.filter(Boolean).slice(0, 4).join(", ").slice(0, 130)}</option>)}
        </select></Field>
        {fields.filter(([key]) => key === "orderId" ? value.provider === "amazon" : !venmoFields.has(key) || value.provider === "venmo").map(([key, label]) => <Field label={`${label} column`} key={key}><select value={columns[key] ?? -1} onChange={(event) => {
          setColumns({ ...columns, [key]: Number(event.target.value) }); setReview(undefined);
        }}>
          <option value={-1}>Skip column</option>
          {raw[header].map((name, index) => <option key={index} value={index}>{name || `Column ${index + 1}`}</option>)}
        </select></Field>)}
        <Field label="Currency when blank"><input maxLength={3} value={fallback} onChange={(event) => { setFallback(event.target.value); setReview(undefined); }} /></Field>
        {value.provider === "amazon" && <label><input type="checkbox" checked={positiveRefunds} onChange={(event) => { setPositiveRefunds(event.target.checked); setReview(undefined); }} /> This is a refund-only file</label>}
        <button className="btn-secondary" type="button" disabled={fields.slice(0, 3).some(([key]) => (columns[key] ?? -1) < 0) || new Set([columns.reference, columns.date, columns.amount]).size < 3 || !/^[A-Z]{3}$/i.test(fallback)} onClick={() => setReview(commerceCsvRows(raw.slice(header + 1), columns, value.provider, fallback, positiveRefunds))}>Check CSV rows</button>
      </div>}
      {review && <>
        <p>{review.output.length} eligible rows · {review.ignored} skipped · {review.duplicate} repeated references · {review.errors.length} needing correction</p>
        {!!review.duplicate && <p>Choose a reference that identifies each charge, item, or refund. Item references need to be unique within an order.</p>}
        {!!review.errors.length && <ul className="workspace-list">{review.errors.slice(0, 10).map((row) => <li key={row.row}>CSV row {row.row + header + 1} · {row.message}</li>)}</ul>}
        {review.output.length > 100 && <p>Split this statement into files with up to 100 eligible rows each.</p>}
        <button className="btn" type="button" disabled={!review.output.length || review.output.length > 100 || !!review.errors.length || !!review.duplicate} onClick={() => {
          change({ ...value, rows: review.output }); setRaw([]); setReview(undefined); setCandidates({}); setSearched(false);
        }}>Load eligible rows</button>
      </>}
    </section>
    {value.provider === "amazon" && !!value.rows.length && <AmazonChargeGroups value={value} change={change} usedTransactions={usedTransactions} />}
    <section className="card"><h2>Match posted activity</h2>
      {error && <ErrorNote message={error} />}
      <button className="btn-secondary" type="button" disabled={!value.rows.length || busy || s.offline} onClick={() => void findMatches()}>{busy ? "Checking ledger" : "Find matching transactions"}</button>
      <p>{value.rows.filter((row) => row.transactionId || groupedRows.has(row.key)).length} of {value.rows.length} rows linked</p>
      {value.rows.map((row) => <div className="card" key={row.key}>
        <strong>{row.reference}</strong>{row.orderId && row.orderId !== row.reference && <span> · Order {row.orderId}</span>}<p>{row.date} · {row.description || value.provider} · <Money minor={row.amountMinor} currency={row.currency} /></p>
        {value.provider === "venmo" && !s.user?.privacyMode && <VenmoDetails details={row.venmo} currency={row.currency} />}
        {groupedRows.has(row.key) ? <p>Linked through a charge group.</p> : <Field label="Posted transaction"><select value={row.transactionId} disabled={busy} onChange={(event) => change({
          ...value, rows: value.rows.map((item) => item.key === row.key ? { ...item, transactionId: event.target.value } : item),
        })}>
          <option value="">Leave unmatched</option>
          {!!row.transactionId && !candidates[row.key]?.some((item) => item.id === row.transactionId) && <option value={row.transactionId}>Previously matched transaction</option>}
          {candidates[row.key]?.map((item) => <option key={item.id} value={item.id} disabled={item.id !== row.transactionId && usedTransactions.has(item.id)}>
            {item.date} · {item.payee}{s.user?.privacyMode ? "" : ` · ${minorToInput(item.amountMinor, item.currency)} ${item.currency}`}
          </option>)}
        </select></Field>}
        {row.transactionId && <Link to={`/activity?ids=${encodeURIComponent(row.transactionId)}`}>Open ledger entry</Link>}
        {searched && !groupedRows.has(row.key) && !candidates[row.key]?.length && <p>No single posted entry matches the amount and currency within ten days.</p>}
        <button className="btn-quiet" type="button" disabled={busy || groupedRows.has(row.key)} onClick={() => change({ ...value, rows: value.rows.filter((item) => item.key !== row.key) })}>Remove row</button>
      </div>)}
    </section>
  </>;
}

function AmazonChargeGroups({ value, change, usedTransactions }: { value: CommerceRecord; change: (next: CommerceRecord) => void; usedTransactions: Set<string> }) {
  const s = useSession();
  const groups = value.groups ?? [];
  const usedRows = new Set(groups.flatMap((group) => group.rowKeys));
  const remaining = value.rows.filter((row) => !row.transactionId && !usedRows.has(row.key));
  const groupedOrders = [...new Set(remaining.flatMap((row) => row.orderId ? [row.orderId] : []))];
  const [rowKeys, setRowKeys] = useState<string[]>([]);
  const [transactionIds, setTransactionIds] = useState<string[]>([]);
  const [preview, setPreview] = useState<ReturnType<typeof amazonChargeSuggestions>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = remaining.filter((row) => rowKeys.includes(row.key));
  const selectedCharges = (preview?.candidates ?? []).filter((row) => transactionIds.includes(row.id) && !usedTransactions.has(row.id));
  const invalid = amazonGroupError(selected, selectedCharges);
  const compatible = !!selected.length && selected.every((row) => row.currency === selected[0].currency && Math.sign(row.amountMinor) === Math.sign(selected[0].amountMinor));

  function choose(rows: string[]) {
    setRowKeys(rows);
    setTransactionIds([]);
    setPreview(undefined);
    setError("");
  }

  async function search() {
    setBusy(true); setError(""); setTransactionIds([]);
    try {
      setPreview(await api<ReturnType<typeof amazonChargeSuggestions>>(scoped(s.householdId, "/planning-workspaces/amazon-charge-suggestions", s.spaceId), {
        method: "POST", body: JSON.stringify({ rows: selected, used: [...usedTransactions] }), cache: "no-store",
      }, { queue: false }));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not find Amazon charges."); }
    finally { setBusy(false); }
  }

  return <section className="card"><h2>Group Amazon charges</h2>
    <p>Use a group when multiple items share a charge, an order was charged in parts, or multiple orders appear on a single charge. Match purchases and refunds in separate groups.</p>
    {!!groups.length && <ul className="workspace-list">{groups.map((group) => <li key={group.key}>
      <span>{group.rowKeys.length} statement rows · {group.transactionIds.length} posted {group.transactionIds.length === 1 ? "entry" : "entries"}</span>
      <Link to={`/activity?ids=${encodeURIComponent(group.transactionIds.join(","))}`}>Review posted entries</Link>
      <button className="btn-quiet" type="button" disabled={busy} onClick={() => { choose([]); change({ ...value, groups: groups.filter((item) => item.key !== group.key) }); }}>Unlink group</button>
    </li>)}</ul>}
    {!!groupedOrders.length && <Field label="Select items from one order"><select value="" disabled={busy} onChange={(event) => {
      if (event.target.value) choose(remaining.filter((row) => row.orderId === event.target.value).map((row) => row.key));
    }}><option value="">Choose an order</option>{groupedOrders.map((id) => <option key={id} value={id}>{id}</option>)}</select></Field>}
    {!!remaining.length && <details open={rowKeys.length > 0}><summary>Choose unlinked statement rows</summary><ul className="workspace-list">{remaining.map((row) => <li key={row.key}>
      <label><input type="checkbox" checked={rowKeys.includes(row.key)} disabled={busy} onChange={(event) => choose(event.target.checked ? [...rowKeys, row.key] : rowKeys.filter((key) => key !== row.key))} /> {row.orderId ? `${row.orderId} · ` : ""}{row.reference} · {row.date} · {row.description} · <Money minor={row.amountMinor} currency={row.currency} /></label>
    </li>)}</ul></details>}
    {selected.length > 0 && <p>{selected.length} rows selected{compatible ? <> · Total <Money minor={selected.reduce((sum, row) => sum + row.amountMinor, 0)} currency={selected[0].currency} /></> : " · Use one currency and one payment direction."}</p>}
    <button className="btn-secondary" type="button" disabled={!compatible || busy || s.offline} onClick={() => void search()}>{busy ? "Checking the ledger" : "Find charges for selected rows"}</button>
    {error && <ErrorNote message={error} />}
    {preview && <>
      {!!preview.suggestions.length && <div className="row">{preview.suggestions.map((option, index) => <button className="btn-secondary" type="button" key={JSON.stringify(option)} disabled={option.some((id) => usedTransactions.has(id))} onClick={() => setTransactionIds(option)}>Use suggestion {index + 1} ({option.length} {option.length === 1 ? "charge" : "charges"})</button>)}</div>}
      {preview.candidates.length ? <ul className="workspace-list">{preview.candidates.map((txn) => <li key={txn.id}><label>
        <input type="checkbox" checked={transactionIds.includes(txn.id) && !usedTransactions.has(txn.id)} disabled={busy || usedTransactions.has(txn.id)}
          onChange={(event) => setTransactionIds(event.target.checked ? [...transactionIds, txn.id] : transactionIds.filter((id) => id !== txn.id))} /> {txn.date} · {txn.payee} · <Money minor={txn.amountMinor} currency={txn.currency} />
      </label></li>)}</ul> : <p>No compatible posted charges found.</p>}
      {!!selectedCharges.length && <p>Selected posted total <Money minor={selectedCharges.reduce((sum, row) => sum + row.amountMinor, 0)} currency={selectedCharges[0].currency} />{invalid ? ` · ${invalid}` : " · Totals match."}</p>}
      <button className="btn" type="button" disabled={!!invalid || busy || selected.length !== rowKeys.length || selectedCharges.length !== transactionIds.length || groups.length >= 100 || usedTransactions.size + selectedCharges.length > 300} onClick={() => {
        const group: ChargeGroup = { key: crypto.randomUUID(), rowKeys: selected.map((row) => row.key), transactionIds: selectedCharges.map((row) => row.id) };
        change({ ...value, groups: [...groups, group] });
        choose([]);
      }}>Link charge group</button>
    </>}
  </section>;
}
