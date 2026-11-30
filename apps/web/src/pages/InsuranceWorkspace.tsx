import { useState } from "react";
import { Link } from "react-router-dom";
import type { WorkspacePayload } from "@budgetcents/domain";
import { api, downloadFile } from "../api.js";
import type { PhysicalAsset } from "../asset-tools.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import type { Txn } from "../types.js";
import { ErrorNote, Field, Money, Notice, Page, useLoad } from "../ui.js";
import { AmountField } from "./HouseholdPlanning.js";
import { WorkspaceLibrary, type SavedWorkspace, type WorkspaceList } from "./PlanningWorkspace.js";

type Policy = Extract<WorkspacePayload, { kind: "policy" }>;
type Claim = Extract<WorkspacePayload, { kind: "claim" }>;
const emptyPolicy: Policy = { kind: "policy", insurer: "", policyReference: "", contact: "", renews: "", deductibleMinor: 0, limitMinor: 0, basis: "unknown", riders: "", notes: "" };

export function InsuranceWorkspace() {
  const s = useSession();
  const [tab, setTab] = useState<"policy" | "claim" | "inventory">("inventory");
  const emptyClaim: Claim = { kind: "claim", policyId: "", incidentDate: todayISO(), reference: "", status: "preparing", items: [], expenseIds: [], reimbursementIds: [], notes: "" };
  return <Page title="Insurance inventory and claims" lede="Keep policy details with your inventory, then prepare evidence and track recovery after a loss." actions={<Link to="/physical-assets" className="btn-secondary">Open physical assets</Link>}>
    <div className="row workspace-tabs" role="group" aria-label="Insurance views">
      <button type="button" className="btn-secondary" aria-pressed={tab === "inventory"} onClick={() => setTab("inventory")}>Inventory readiness</button>
      <button type="button" className="btn-secondary" aria-pressed={tab === "claim"} onClick={() => setTab("claim")}>Claims and evidence</button>
      <button type="button" className="btn-secondary" aria-pressed={tab === "policy"} onClick={() => setTab("policy")}>Policies and riders</button>
    </div>
    {tab === "inventory" ? <InventoryReadiness key={s.householdId} onClaim={() => setTab("claim")} /> : tab === "policy" ? <WorkspaceLibrary key={`policy:${s.householdId}:${s.spaceId}`} kind="policy" empty={emptyPolicy} createTitle="Insurance policy" render={({ value, change }) => <PolicyForm value={value} change={change} />} />
      : <WorkspaceLibrary key={`claim:${s.householdId}:${s.spaceId}`} kind="claim" empty={emptyClaim} createTitle="Insurance claim" render={({ value, change, record, list }) => <ClaimForm value={value} change={change} record={record} list={list} />} />}
  </Page>;
}

function InventoryReadiness({ onClaim }: { onClaim: () => void }) {
  const s = useSession();
  const path = scoped(s.householdId, "/physical-assets");
  const state = useLoad(() => api<{ assets: PhysicalAsset[] }>(path), [path, s.tick]);
  const [showAll, setShowAll] = useState(false);
  const assets = state.data?.assets.filter((asset) => !asset.archived).map((asset) => {
    const missing = [
      !asset.estimates.some((estimate) => estimate.sourceType === "replacement_cost") ? "Replacement estimate" : "",
      !asset.documents.some((document) => /\.(png|jpe?g|webp)$/i.test(document.filename)) ? "Photo" : "",
      !asset.documents.some((document) => !/\.(png|jpe?g|webp)$/i.test(document.filename)) && asset.purchaseMinor == null ? "Purchase record or supporting file" : "",
    ].filter(Boolean);
    return { asset, missing };
  }) ?? [];
  const incomplete = assets.filter((item) => item.missing.length);
  return <section className="card"><h2>Document your belongings</h2>
    <p>{assets.length - incomplete.length} of {assets.length} items meet this checklist. Files are counted only if this sign-in can access them.</p>
    {state.error && <ErrorNote message={state.error} onRetry={s.bump} />}
    {state.loading && <p role="status">Checking inventory…</p>}
    <div className="row"><Link className="btn-secondary" to="/physical-assets">Update inventory records</Link><button className="btn-secondary" type="button" onClick={onClaim}>Start a claim</button><label><input type="checkbox" checked={showAll} onChange={(event) => setShowAll(event.target.checked)} /> Include complete items</label></div>
    <ul className="workspace-list">{(showAll ? assets : incomplete).map(({ asset, missing }) => <li key={asset.id}><strong>{asset.name}</strong><span>{missing.length ? `Missing: ${missing.join(", ")}` : "Checklist complete"}</span></li>)}</ul>
  </section>;
}

function PolicyForm({ value, change }: { value: Policy; change: (next: Policy) => void }) {
  return <section className="card"><h2>Policy information</h2>
    <div className="workspace-grid">
      <Field label="Insurer"><input value={value.insurer} maxLength={150} onChange={(event) => change({ ...value, insurer: event.target.value })} /></Field>
      <Field label="Policy reference"><input value={value.policyReference} maxLength={500} onChange={(event) => change({ ...value, policyReference: event.target.value })} /></Field>
      <Field label="Insurer or agent contact"><input value={value.contact} maxLength={500} onChange={(event) => change({ ...value, contact: event.target.value })} /></Field>
      <Field label="Renewal date"><input type="date" value={value.renews} onChange={(event) => change({ ...value, renews: event.target.value })} /></Field>
      <AmountField label="Entered deductible" value={value.deductibleMinor} onValue={(minor) => change({ ...value, deductibleMinor: minor ?? 0 })} />
      <AmountField label="Entered limit" value={value.limitMinor} onValue={(minor) => change({ ...value, limitMinor: minor ?? 0 })} />
      <Field label="Valuation basis stated in policy"><select value={value.basis} onChange={(event) => change({ ...value, basis: event.target.value as Policy["basis"] })}><option value="unknown">Check policy</option><option value="replacement">Replacement cost</option><option value="actual-cash-value">Actual cash value</option></select></Field>
    </div>
    <Field label="Riders, scheduled items and sublimits"><textarea value={value.riders} maxLength={6000} onChange={(event) => change({ ...value, riders: event.target.value })} /></Field>
    <Field label="Policy notes"><textarea value={value.notes} maxLength={6000} onChange={(event) => change({ ...value, notes: event.target.value })} /></Field>
  </section>;
}

function ClaimForm({ value, change, record, list }: { value: Claim; change: (next: Claim) => void; record?: SavedWorkspace; list: WorkspaceList }) {
  const s = useSession();
  const [pick, setPick] = useState("");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);
  const assetPath = scoped(s.householdId, "/physical-assets");
  const source = useLoad(() => api<{ assets: PhysicalAsset[] }>(assetPath), [assetPath, s.tick]);
  const assets = source.data?.assets ?? [];
  const policies = list.records.filter((item) => item.owned && item.payload.kind === "policy");
  const filter = new URLSearchParams({ q: search, limit: "100" });
  const txnPath = scoped(s.householdId, `/transactions?${filter}`, s.spaceId);
  const found = useLoad(() => api<{ transactions: Txn[] }>(txnPath), [txnPath, s.tick]);
  const tracked = [...value.expenseIds, ...value.reimbursementIds];
  const linkedPath = scoped(s.householdId, `/transactions?ids=${encodeURIComponent(tracked.join(","))}&limit=200`, s.spaceId);
  const linked = useLoad(() => tracked.length ? api<{ transactions: Txn[] }>(linkedPath) : Promise.resolve({ transactions: [] }), [linkedPath, s.tick]);
  const totals = (ids: string[]) => (linked.data?.transactions ?? []).filter((txn) => ids.includes(txn.id) && txn.currency === s.currency && txn.bankStatus === "posted").reduce((sum, txn) => sum + Math.abs(txn.amountMinor), 0);
  const ready = value.items.filter((item) => item.documentIds.length > 0 && item.replacementMinor !== null);
  const snapshotSaved = !!record && JSON.stringify(record.payload) === JSON.stringify(value);
  const selectedPolicy = policies.find((policy) => policy.id === value.policyId)?.payload;

  function addAsset() {
    const item = assets.find((asset) => asset.id === pick);
    if (!item || value.items.some((asset) => asset.assetId === item.id) || value.items.length >= 90) return;
    const market = item.estimates.find((estimate) => estimate.sourceType !== "replacement_cost");
    const replacement = item.estimates.find((estimate) => estimate.sourceType === "replacement_cost");
    change({ ...value, items: [...value.items, { assetId: item.id, name: item.name, serial: item.serialNumber, condition: item.condition, quantity: item.quantity,
      resaleMinor: market?.amountMinor ?? null, replacementMinor: replacement?.amountMinor ?? null, valuationDate: replacement?.asOf ?? market?.asOf ?? "", documentIds: [] }] });
    setPick("");
  }

  async function exportEvidence() {
    if (!record || !snapshotSaved) return;
    setExporting(true); setExportError("");
    try { await downloadFile(scoped(s.householdId, `/planning-workspaces/${record.id}/evidence`), "claim-evidence.zip"); }
    catch (caught) { setExportError(caught instanceof Error ? caught.message : "Export failed."); }
    finally { setExporting(false); }
  }

  return <>
    <section className="card"><h2>Incident and policy</h2>
      <div className="workspace-grid">
        <Field label="Incident date"><input type="date" value={value.incidentDate} onChange={(event) => change({ ...value, incidentDate: event.target.value })} /></Field>
        <Field label="Claim reference"><input value={value.reference} maxLength={500} onChange={(event) => change({ ...value, reference: event.target.value })} /></Field>
        <Field label="Claim status"><select value={value.status} onChange={(event) => change({ ...value, status: event.target.value as Claim["status"] })}><option value="preparing">Preparing</option><option value="submitted">Submitted manually</option><option value="settled">Settled</option></select></Field>
        <Field label="Linked policy"><select value={value.policyId} onChange={(event) => change({ ...value, policyId: event.target.value })}><option value="">Choose later</option>{value.policyId && !selectedPolicy && <option value={value.policyId}>Saved policy unavailable</option>}{policies.map((policy) => <option key={policy.id} value={policy.id}>{policy.title}</option>)}</select></Field>
      </div>
      {selectedPolicy?.kind === "policy" && <p>Entered deductible <Money minor={selectedPolicy.deductibleMinor} /> · Entered limit <Money minor={selectedPolicy.limitMinor} /></p>}
      <Field label="Incident notes"><textarea value={value.notes} maxLength={6000} onChange={(event) => change({ ...value, notes: event.target.value })} /></Field>
    </section>
    <section className="card"><h2>Affected items and evidence</h2>
      <p>{ready.length} of {value.items.length} items have an entered replacement value and at least one selected file. Insurers may require more evidence.</p>
      {source.error && <ErrorNote message={source.error} />}
      <div className="row"><Field label="Choose inventory item"><select value={pick} onChange={(event) => setPick(event.target.value)}><option value="">Choose an item</option>{assets.filter((asset) => !asset.archived && !value.items.some((item) => item.assetId === asset.id)).map((asset) => <option key={asset.id} value={asset.id}>{asset.name}</option>)}</select></Field><button type="button" className="btn-secondary" disabled={!pick || value.items.length >= 90} onClick={addAsset}>Add to claim</button></div>
      {value.items.map((item) => {
        const original = assets.find((asset) => asset.id === item.assetId);
        const update = (next: Partial<typeof item>) => change({ ...value, items: value.items.map((other) => other.assetId === item.assetId ? { ...other, ...next } : other) });
        return <fieldset key={item.assetId}><legend>{item.name} · {item.quantity} affected</legend>
          <p>{item.condition || "Condition not recorded"}{item.serial ? ` · Serial ${item.serial}` : ""}</p>
          <div className="workspace-grid">
            <AmountField label="Resale per unit" value={item.resaleMinor} onValue={(minor) => update({ resaleMinor: minor })} />
            <AmountField label="Replacement per unit" value={item.replacementMinor} onValue={(minor) => update({ replacementMinor: minor })} />
            <Field label="Value date"><input type="date" value={item.valuationDate} onChange={(event) => update({ valuationDate: event.target.value })} /></Field>
            <Field label="Number affected"><input type="number" min={1} max={1e6} value={item.quantity} onChange={(event) => { const quantity = Number(event.target.value); if (Number.isInteger(quantity) && quantity >= 1 && quantity <= 1e6) update({ quantity }); }} /></Field>
          </div>
          {original?.documents.length ? <ul className="workspace-list">{original.documents.map((document) => <li key={document.id}><label><input type="checkbox" checked={item.documentIds.includes(document.id)} onChange={(event) => update({ documentIds: event.target.checked ? [...item.documentIds, document.id] : item.documentIds.filter((id) => id !== document.id) })} /> Include {document.filename} in evidence packet</label></li>)}</ul> : <p className="muted">No eligible photos or documents found. Attach evidence to the item in Physical Assets.</p>}
          {item.documentIds.some((id) => !original?.documents.some((document) => document.id === id)) && <button type="button" className="btn-quiet" onClick={() => update({ documentIds: item.documentIds.filter((id) => original?.documents.some((document) => document.id === id)) })}>Remove unavailable file references</button>}
          <button type="button" className="btn-quiet" onClick={() => change({ ...value, items: value.items.filter((other) => other.assetId !== item.assetId) })}>Remove item</button>
        </fieldset>;
      })}
      <button type="button" className="btn-secondary" disabled={!snapshotSaved || exporting || !!s.user?.privacyMode} onClick={exportEvidence}>Download saved evidence ZIP</button>
      {!snapshotSaved && <p className="muted">Save the claim before exporting its evidence.</p>}
      {exportError && <ErrorNote message={exportError} />}
    </section>
    <section className="card"><h2>Replacement expenses and reimbursements</h2>
      <p>Posted replacement expenses <Money minor={totals(value.expenseIds)} /> · Posted reimbursements <Money minor={totals(value.reimbursementIds)} /> · Net out of pocket <Money minor={totals(value.expenseIds) - totals(value.reimbursementIds)} />.</p>
      <p className="muted">Totals include posted transactions in your household currency. Linking a transaction leaves the ledger as entered.</p>
      {!!tracked.length && <ul className="workspace-list">{tracked.map((id) => {
        const txn = linked.data?.transactions.find((item) => item.id === id);
        return <li key={id}><span>{value.expenseIds.includes(id) ? "Expense" : "Reimbursement"} · {txn ? `${txn.date} · ${txn.payee}` : "Transaction unavailable"}</span><Link to={`/activity?ids=${encodeURIComponent(id)}`}>Open in Activity</Link><button type="button" className="btn-quiet" onClick={() => change({ ...value, expenseIds: value.expenseIds.filter((item) => item !== id), reimbursementIds: value.reimbursementIds.filter((item) => item !== id) })}>Unlink</button></li>;
      })}</ul>}
      <form className="row" onSubmit={(event) => { event.preventDefault(); setSearch(query.trim()); }}><Field label="Find a ledger transaction"><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></Field><button type="submit" className="btn-secondary">Search transactions</button></form>
      <details><summary>Link from matching transactions</summary>
        {(found.data?.transactions ?? []).filter((txn) => !tracked.includes(txn.id) && txn.amountMinor !== 0 && txn.bankStatus === "posted" && !txn.counterAccountId && !["opening", "transfer", "cc_payment"].includes(txn.type) && !txn.accountId.startsWith("redacted:")).map((txn) => <div className="row" key={txn.id}><span>{txn.date} · {txn.payee} · <Money minor={txn.amountMinor} currency={txn.currency} /></span>
          <button type="button" className="btn-quiet" onClick={() => change(txn.amountMinor < 0 ? { ...value, expenseIds: [...value.expenseIds, txn.id] } : { ...value, reimbursementIds: [...value.reimbursementIds, txn.id] })}>{txn.amountMinor < 0 ? "Link expense" : "Link reimbursement"}</button></div>)}
      </details>
      {(found.error || linked.error) && <ErrorNote message={found.error ?? linked.error ?? "Could not load transactions."} />}
    </section>
  </>;
}
