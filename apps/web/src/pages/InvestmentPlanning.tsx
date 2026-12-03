import { Link } from "react-router-dom";
import { equityGrant, fundCommitment, type CommitmentRecord, type GrantRecord } from "@budgetcents/domain/finance-expansion";
import { todayISO } from "../format.js";
import { useSession } from "../session.js";
import { Field, Money, Notice, Page } from "../ui.js";
import { AmountField } from "./PlanningWorkspace.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";

export function PrivateInvestmentCommitments() {
  const s = useSession();
  const empty: CommitmentRecord = { kind: "commitment", committedMinor: 0, events: [], notes: "" };
  return <Page title="Private investment commitments" lede="Track committed capital, upcoming calls, and distributions." actions={<Link className="btn-secondary" to="/investments">Open investments</Link>}>
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="commitment" empty={empty} createTitle="Private fund" render={({ value, change, record }) => <CommitmentForm key={record?.id ?? "new"} value={value} change={change} />} />
  </Page>;
}

function CommitmentForm({ value, change }: { value: CommitmentRecord; change: (value: CommitmentRecord) => void }) {
  const result = fundCommitment(value, todayISO());
  const edit = (key: string, patch: Partial<CommitmentRecord["events"][number]>) => change({ ...value, events: value.events.map((event) => event.key === key ? { ...event, ...patch } : event) });
  const metrics = [["Funded capital", result.paidCalls], ["Unfunded commitment", result.unfundedMinor], ["Pending calls", result.scheduledCalls], ["Overdue calls", result.overdueCalls], ["Unfunded and unscheduled", result.unscheduledMinor], ["Distributions received", result.received], ["Expected distributions", result.expectedDistributions], ["Net invested cash", result.netInvestedMinor]] as const;
  return <section className="card"><h2>Commitment and cash flows</h2>
    <AmountField label="Total commitment" value={value.committedMinor} onValue={(minor) => change({ ...value, committedMinor: minor ?? 0 })} />
    <div className="workspace-grid">{metrics.map(([name, amount]) => <p key={name}>{name} <Money minor={amount} /></p>)}</div>
    {result.paidCalls + result.scheduledCalls > value.committedMinor && <Notice>Entered calls exceed the stated commitment. Verify the figures against the fund notice.</Notice>}
    {value.events.map((event, index) => <fieldset key={event.key}><legend>Cash flow {index + 1}</legend><div className="workspace-grid">
      <Field label="Description"><input value={event.label} maxLength={150} onChange={(e) => edit(event.key, { label: e.target.value })} /></Field>
      <Field label="Date"><input type="date" value={event.date} onChange={(e) => edit(event.key, { date: e.target.value })} /></Field>
      <Field label="Type"><select value={event.type} onChange={(e) => edit(event.key, { type: e.target.value as typeof event.type })}><option value="call">Capital call</option><option value="distribution">Distribution</option></select></Field>
      <AmountField label="Amount" value={event.amountMinor} onValue={(minor) => edit(event.key, { amountMinor: minor ?? 0 })} /></div>
      <label><input type="checkbox" checked={event.settled} onChange={(e) => edit(event.key, { settled: e.target.checked })} /> {event.type === "call" ? "Paid" : "Received"}</label> <button className="btn-quiet" type="button" onClick={() => change({ ...value, events: value.events.filter((item) => item.key !== event.key) })}>Remove cash flow</button>
    </fieldset>)}
    <button className="btn-secondary" type="button" disabled={value.events.length >= 150} onClick={() => change({ ...value, events: [...value.events, { key: crypto.randomUUID(), date: todayISO(), label: "Capital call", type: "call", amountMinor: 0, settled: false }] })}>Add cash flow</button>
    <Field label="Fund notes"><textarea maxLength={6000} value={value.notes} onChange={(e) => change({ ...value, notes: e.target.value })} /></Field>
    <p className="muted">This tracker keeps a separate fund record. Record actual transfers in the ledger when they settle.</p>
  </section>;
}

export function EmployeeEquity() {
  const s = useSession();
  const empty: GrantRecord = { kind: "grant", grantType: "rsu", ticker: "", grantDate: todayISO(), expiration: "", grantedUnits: 1, sharePriceMinor: 0, strikeMinor: 0, withholdingBps: 0, vesting: [], notes: "" };
  return <Page title="Employee equity and vesting" lede="Track equity grants, upcoming vesting, exercise costs, and estimated value." actions={<Link className="btn-secondary" to="/investments">Open investments</Link>}>
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="grant" empty={empty} createTitle="Equity grant" render={({ value, change, record }) => <GrantForm key={record?.id ?? "new"} value={value} change={change} />} />
  </Page>;
}

function GrantForm({ value, change }: { value: GrantRecord; change: (value: GrantRecord) => void }) {
  const result = equityGrant(value, todayISO());
  const isOption = value.grantType === "iso" || value.grantType === "nso";
  const edit = (key: string, patch: Partial<GrantRecord["vesting"][number]>) => change({ ...value, vesting: value.vesting.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const upcoming = value.vesting.filter((row) => row.date > todayISO()).sort((a, b) => a.date.localeCompare(b.date))[0];
  return <section className="card"><h2>Grant terms</h2><div className="workspace-grid">
    <Field label="Company or ticker"><input value={value.ticker} maxLength={150} onChange={(event) => change({ ...value, ticker: event.target.value })} /></Field>
    <Field label="Grant type"><select value={value.grantType} onChange={(event) => change({ ...value, grantType: event.target.value as GrantRecord["grantType"] })}><option value="rsu">Restricted stock units</option><option value="iso">Incentive stock options</option><option value="nso">Nonqualified options</option><option value="shares">Restricted shares</option></select></Field>
    <Field label="Grant date"><input type="date" value={value.grantDate} onChange={(event) => change({ ...value, grantDate: event.target.value })} /></Field>
    <Field label="Expiration, if applicable"><input type="date" min={value.grantDate} value={value.expiration} onChange={(event) => change({ ...value, expiration: event.target.value })} /></Field>
    <Field label="Granted units"><input type="number" min={1} max={10000000} value={value.grantedUnits} onChange={(event) => change({ ...value, grantedUnits: Number(event.target.value) })} /></Field>
    <AmountField label="Estimated price per share" value={value.sharePriceMinor} onValue={(minor) => change({ ...value, sharePriceMinor: minor ?? 0 })} />
    {isOption && <AmountField label="Exercise price per share" value={value.strikeMinor} onValue={(minor) => change({ ...value, strikeMinor: minor ?? 0 })} />}
    <Field label="Model withholding (%)"><input type="number" min={0} max={100} step="0.01" value={value.withholdingBps / 100} onChange={(event) => change({ ...value, withholdingBps: Math.round(Number(event.target.value) * 100) })} /></Field>
  </div>
    <p>{result.vested} vested · {result.scheduledUnvested} scheduled to vest · {result.unscheduled} unscheduled{upcoming && ` · Next vest ${upcoming.date}`}.</p>
    <p>Estimated vested value <Money minor={result.vestedValueMinor} />{isOption && <> · Exercise cost <Money minor={result.exerciseCostMinor} /></>} · Modeled withholding <Money minor={result.modeledWithholdingMinor} />.</p>
    {result.expired && <Notice>The entered expiration date has passed.</Notice>}
    {value.vesting.map((row, index) => <div className="row" key={row.key}>
      <Field label={`Vesting date ${index + 1}`}><input type="date" min={value.grantDate} max={value.expiration || undefined} value={row.date} onChange={(event) => edit(row.key, { date: event.target.value })} /></Field>
      <Field label="Units"><input type="number" min={1} max={10000000} value={row.units} onChange={(event) => edit(row.key, { units: Number(event.target.value) })} /></Field>
      <button type="button" className="btn-quiet" onClick={() => change({ ...value, vesting: value.vesting.filter((item) => item.key !== row.key) })}>Remove vest</button>
    </div>)}
    <button type="button" className="btn-secondary" disabled={value.vesting.length >= 150} onClick={() => change({ ...value, vesting: [...value.vesting, { key: crypto.randomUUID(), date: value.grantDate, units: 1 }] })}>Add vesting date</button>
    <Field label="Grant notes"><textarea maxLength={6000} value={value.notes} onChange={(event) => change({ ...value, notes: event.target.value })} /></Field>
    <p className="muted">Estimates use the price and withholding rate you enter. Exercised, sold, and forfeited units need to be reflected in the grant entries. Employer and tax records determine the actual amounts.</p>
  </section>;
}
