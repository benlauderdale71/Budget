import { useState } from "react";
import { groupBalances, type GroupExpenseRecord } from "@budgetcents/domain/finance-expansion";
import { api } from "../api.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Page, useLoad } from "../ui.js";
import { AmountField, WorkspaceLibrary } from "./PlanningWorkspace.js";

type Expense = GroupExpenseRecord["expenses"][number];
type Settlement = GroupExpenseRecord["settlements"][number];
const empty: GroupExpenseRecord = { kind: "group-expenses", people: [], expenses: [], settlements: [] };

export function GroupExpenses() {
  const s = useSession();
  return <Page title="Group expenses" lede="Split costs, share an expense group with verified household members, and record reimbursements after people pay.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="group-expenses" empty={empty} createTitle="Shared expenses" render={({ value, change, record }) => <>
      {record?.owned && <GroupSharing key={record.id} recordId={record.id} />}
      <GroupForm value={value} change={change} />
    </>} />
  </Page>;
}

type PersonAccess = { id: string; name: string; eligibleToEdit: boolean; permission: "view" | "edit" | null };
function GroupSharing({ recordId }: { recordId: string }) {
  const s = useSession();
  const url = scoped(s.householdId, `/planning-workspaces/${recordId}/group-access`, s.spaceId);
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const state = useLoad(() => open && !s.offline ? api<{ people: PersonAccess[] }>(url, { cache: "no-store" }) : Promise.resolve(undefined), [url, open, revision, s.offline]);
  async function setPermission(userId: string, permission: string) {
    setBusy(true); setError("");
    try {
      await api(url, { method: "POST", body: JSON.stringify({ userId, permission }) }, { queue: false });
      setRevision((value) => value + 1);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not change group access."); }
    finally { setBusy(false); }
  }
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Share this group</summary>
    <p>Choose which verified household members can view or edit this group. Permission applies to this group only.</p>
    {error && <ErrorNote message={error} />}
    {state.error && <ErrorNote message={state.error} onRetry={() => setRevision((value) => value + 1)} />}
    {state.data?.people.length === 0 && <p>No other verified household members are available.</p>}
    {state.data?.people.map((person) => <Field key={person.id} label={person.name}>
      <select value={person.permission ?? "none"} disabled={busy || state.loading || s.offline} onChange={(event) => void setPermission(person.id, event.target.value)}>
        <option value="none">No access</option><option value="view">Can view</option>
        {(person.eligibleToEdit || person.permission === "edit") && <option value="edit" disabled={!person.eligibleToEdit}>Can edit</option>}
      </select>
    </Field>)}
    <p>Record settlements after payment. Provider access is required for in-app payment collection.</p>
  </details>;
}

function GroupForm({ value, change }: { value: GroupExpenseRecord; change: (next: GroupExpenseRecord) => void }) {
  const editExpense = (key: string, patch: Partial<Expense>) => change({ ...value, expenses: value.expenses.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const editSettlement = (key: string, patch: Partial<Settlement>) => change({ ...value, settlements: value.settlements.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const name = (key: string) => value.people.find((person) => person.key === key)?.name || "Unnamed participant";
  const options = value.people.map(({ key }) => <option key={key} value={key}>{name(key)}</option>);
  let result: ReturnType<typeof groupBalances> | undefined;
  try { result = groupBalances(value); } catch { /* An unfinished expense or settlement cannot be totaled. */ }
  return <>
    <section className="card"><h2>People</h2>
      {value.people.map((person, index) => {
        const used = value.expenses.some((row) => row.payer === person.key || row.shares.some((share) => share.person === person.key)) || value.settlements.some((row) => row.from === person.key || row.to === person.key);
        return <div className="row" key={person.key}><Field label={`Person ${index + 1}`}><input value={person.name} maxLength={150} onChange={(event) => change({ ...value, people: value.people.map((item) => item.key === person.key ? { ...item, name: event.target.value } : item) })} /></Field>
          <button className="btn-quiet" type="button" disabled={used} onClick={() => change({ ...value, people: value.people.filter((item) => item.key !== person.key) })}>Remove person</button></div>;
      })}
      <button className="btn-secondary" type="button" disabled={value.people.length >= 12} onClick={() => change({ ...value, people: [...value.people, { key: crypto.randomUUID(), name: "" }] })}>Add person</button>
    </section>
    <section className="card"><h2>Expenses</h2>
      {value.expenses.map((row, index) => <fieldset key={row.key}><legend>{row.label || `Expense ${index + 1}`}</legend>
        <div className="workspace-grid">
          <Field label="Description"><input value={row.label} maxLength={150} onChange={(event) => editExpense(row.key, { label: event.target.value })} /></Field>
          <Field label="Date"><input type="date" value={row.date} onChange={(event) => editExpense(row.key, { date: event.target.value })} /></Field>
          <Field label="Paid by"><select value={row.payer} onChange={(event) => editExpense(row.key, { payer: event.target.value })}>{options}</select></Field>
          <AmountField label="Expense amount" value={row.amountMinor} onValue={(amountMinor) => editExpense(row.key, { amountMinor: amountMinor ?? 0 })} />
          <Field label="Split method"><select value={row.split} onChange={(event) => {
            const split = event.target.value as Expense["split"];
            editExpense(row.key, { split, shares: row.shares.map((share) => ({ ...share, value: split === "exact" ? 0 : 1 })) });
          }}><option value="equal">Equal shares</option><option value="weighted">Weighted shares</option><option value="exact">Exact amounts</option></select></Field>
        </div>
        {value.people.map(({ key }) => {
          const share = row.shares.find((item) => item.person === key);
          const setValue = (amount: number) => editExpense(row.key, { shares: row.shares.map((item) => item.person === key ? { ...item, value: amount } : item) });
          return <div className="row" key={key}><label><input type="checkbox" checked={!!share} onChange={(event) => editExpense(row.key, { shares: event.target.checked ? [...row.shares, { person: key, value: row.split === "exact" ? 0 : 1 }] : row.shares.filter((item) => item.person !== key) })} /> {name(key)}</label>
            {share && row.split === "exact" && <AmountField label={`${name(key)}'s share`} value={share.value} onValue={(minor) => setValue(minor ?? 0)} />}
            {share && row.split === "weighted" && <Field label={`${name(key)}'s weight`}><input type="number" min={1} max={1000000} step={1} value={share.value} onChange={(event) => setValue(Math.trunc(Number(event.target.value)))} /></Field>}
          </div>;
        })}
        <button className="btn-quiet" type="button" onClick={() => change({ ...value, expenses: value.expenses.filter((item) => item.key !== row.key) })}>Remove expense</button>
      </fieldset>)}
      <button className="btn-secondary" type="button" disabled={value.people.length < 2 || value.expenses.length >= 100} onClick={() => change({ ...value, expenses: [...value.expenses, { key: crypto.randomUUID(), label: "", date: todayISO(), payer: value.people[0].key, amountMinor: 0, split: "equal", shares: value.people.map(({ key }) => ({ person: key, value: 1 })) }] })}>Add expense</button>
    </section>
    <section className="card"><h2>Settlements</h2>
      {result ? <><ul className="workspace-list">{[...result.balances].map(([key, amount]) => <li key={key}>{name(key)} {amount === 0 ? "is settled" : <>{amount > 0 ? "is owed" : "owes"} <Money minor={Math.abs(amount)} /></>}</li>)}</ul>
        {!!result.suggested.length && <><h3>Suggested payments</h3><ul className="workspace-list">{result.suggested.map((row) => <li key={JSON.stringify([row.from, row.to])}>{name(row.from)} pays {name(row.to)} <Money minor={row.amountMinor} /></li>)}</ul></>}
      </> : <p>Complete each split and settlement to see balances.</p>}
      {value.settlements.map((row, index) => <fieldset key={row.key}><legend>Recorded payment {index + 1}</legend>
        <div className="workspace-grid">
          <Field label="Date"><input type="date" value={row.date} onChange={(event) => editSettlement(row.key, { date: event.target.value })} /></Field>
          <Field label="From"><select value={row.from} onChange={(event) => editSettlement(row.key, { from: event.target.value })}>{options}</select></Field>
          <Field label="To"><select value={row.to} onChange={(event) => editSettlement(row.key, { to: event.target.value })}>{options}</select></Field>
          <AmountField label="Payment amount" value={row.amountMinor} onValue={(minor) => editSettlement(row.key, { amountMinor: minor ?? 0 })} />
        </div>
        <button className="btn-quiet" type="button" onClick={() => change({ ...value, settlements: value.settlements.filter((item) => item.key !== row.key) })}>Remove payment</button>
      </fieldset>)}
      <button className="btn-secondary" type="button" disabled={value.people.length < 2 || value.settlements.length >= 100} onClick={() => change({ ...value, settlements: [...value.settlements, { key: crypto.randomUUID(), date: todayISO(), from: value.people[0].key, to: value.people[1].key, amountMinor: 0 }] })}>Record a payment</button>
    </section>
  </>;
}
