import { useState } from "react";
import { addMonths } from "@budgetcents/domain/dates";
import { toCsv } from "@budgetcents/domain/importers";
import { rentalStatement, type RentalRecord } from "@budgetcents/domain/operations";
import { saveTextFile } from "../device-suite.js";
import { todayISO } from "../format.js";
import { useSession } from "../session.js";
import { Field, Money, Page } from "../ui.js";
import { AmountField, WorkspaceLibrary } from "./PlanningWorkspace.js";

type Lease = RentalRecord["leases"][number];
type Entry = RentalRecord["entries"][number];
type Job = RentalRecord["jobs"][number];
const entryKinds: Record<Entry["kind"], string> = { rent: "Rent received", expense: "Expense paid", deposit: "Deposit received", "deposit-return": "Deposit returned" };

export function Rentals() {
  const s = useSession();
  const empty: RentalRecord = { kind: "rental", location: "", currency: s.currency, leases: [], entries: [], jobs: [] };
  return <Page title="Rental operations" lede="Track leases, rent due and received, security deposits, expenses, and maintenance by property.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="rental" empty={empty} createTitle="Rental property"
      render={({ value, change, record }) => <RentalForm key={record?.id ?? "new"} value={value} change={change} />} />
  </Page>;
}

function RentalForm({ value, change }: { value: RentalRecord; change: (value: RentalRecord) => void }) {
  const s = useSession();
  const today = todayISO();
  const [year, setYear] = useState(Number(today.slice(0, 4)));
  const report = rentalStatement(value, year, today);
  const editLease = (key: string, patch: Partial<Lease>) => change({ ...value, leases: value.leases.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const editEntry = (key: string, patch: Partial<Entry>) => change({ ...value, entries: value.entries.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const editJob = (key: string, patch: Partial<Job>) => change({ ...value, jobs: value.jobs.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const leaseOptions = value.leases.map((lease) => <option key={lease.key} value={lease.key}>{lease.unit || "Unit"} · {lease.tenant || "Tenant"}</option>);

  function exportCash() {
    const records = report.period.map((row) => {
      const lease = value.leases.find((item) => item.key === row.lease);
      return { Date: row.date, Unit: lease?.unit ?? "", Tenant: lease?.tenant ?? "", Type: entryKinds[row.kind], "Rent due": row.rentDue,
        Description: row.description, Currency: value.currency, "Amount in minor units": row.amountMinor };
    });
    saveTextFile(toCsv(records), `rental-cash-${year}.csv`, "text/csv");
  }

  function exportRent() {
    const records = report.rentRoll.map((row) => ({
      "Due date": row.date, Unit: row.unit, Tenant: row.tenant, Currency: value.currency,
      "Scheduled in minor units": row.scheduledMinor, "Paid in minor units": row.paidMinor, "Outstanding in minor units": row.unpaidMinor,
    }));
    saveTextFile(toCsv(records), `rental-roll-${year}.csv`, "text/csv");
  }

  return <>
    <section className="card"><h2>Property and statement</h2>
      <div className="workspace-grid">
        <Field label="Property address or reference"><input value={value.location} maxLength={500} onChange={(event) => change({ ...value, location: event.target.value })} /></Field>
        <Field label="Statement year"><input type="number" min={1900} max={2200} value={year} onChange={(event) => setYear(Number(event.target.value))} /></Field>
      </div>
      <p>Rent received <Money minor={report.rentReceivedMinor} currency={value.currency} /> · Expenses <Money minor={report.expenseMinor} currency={value.currency} /> · Operating cash <Money minor={report.operatingCashMinor} currency={value.currency} /></p>
      <p>Overdue installments <Money minor={report.overdueMinor} currency={value.currency} /> · Deposits held through the statement period <Money minor={report.depositsHeldMinor} currency={value.currency} /></p>
      <details><summary>View {report.rentRoll.length} rent installments</summary><ul className="workspace-list">{report.rentRoll.map((row) => <li key={`${row.lease}:${row.date}`}>{row.date} · {row.unit} · {row.tenant}<span>Due <Money minor={row.scheduledMinor} currency={value.currency} /> · Received <Money minor={row.paidMinor} currency={value.currency} /> · Outstanding <Money minor={row.unpaidMinor} currency={value.currency} /></span></li>)}</ul></details>
      <div className="row">
        <button type="button" className="btn-secondary" disabled={!!s.user?.privacyMode || !report.rentRoll.length} onClick={exportRent}>Export rent roll CSV</button>
        <button type="button" className="btn-secondary" disabled={!!s.user?.privacyMode || !report.period.length} onClick={exportCash}>Export cash statement CSV</button>
      </div>
    </section>
    <section className="card"><h2>Leases</h2>
      {value.leases.map((row, index) => <fieldset key={row.key}><legend>{row.unit || `Lease ${index + 1}`}</legend>
        <div className="workspace-grid">
          <Field label="Unit"><input value={row.unit} maxLength={150} onChange={(event) => editLease(row.key, { unit: event.target.value })} /></Field>
          <Field label="Tenant or reference"><input value={row.tenant} maxLength={150} onChange={(event) => editLease(row.key, { tenant: event.target.value })} /></Field>
          <Field label="First rent due"><input type="date" value={row.firstDue} onChange={(event) => editLease(row.key, { firstDue: event.target.value })} /></Field>
          <Field label="Lease ends"><input type="date" min={row.firstDue} value={row.ends} onChange={(event) => editLease(row.key, { ends: event.target.value })} /></Field>
          <AmountField label="Monthly rent" currency={value.currency} value={row.rentMinor} onValue={(minor) => editLease(row.key, { rentMinor: minor ?? 0 })} />
        </div>
        <button type="button" className="btn-quiet" disabled={value.entries.some((entry) => entry.lease === row.key)} onClick={() => change({ ...value, leases: value.leases.filter((item) => item.key !== row.key) })}>Remove lease</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.leases.length >= 40} onClick={() => change({ ...value, leases: [...value.leases, { key: crypto.randomUUID(), unit: "", tenant: "", firstDue: today, ends: addMonths(today, 11), rentMinor: 0 }] })}>Add lease</button>
    </section>
    <section className="card"><h2>Cash activity</h2>
      {value.entries.map((row, index) => <fieldset key={row.key}><legend>{entryKinds[row.kind]} {index + 1}</legend>
        <div className="workspace-grid">
          <Field label="Type"><select value={row.kind} onChange={(event) => editEntry(row.key, { kind: event.target.value as Entry["kind"], lease: "", rentDue: "" })}>{Object.entries(entryKinds).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}</select></Field>
          {row.kind !== "expense" && <Field label="Lease"><select value={row.lease} onChange={(event) => editEntry(row.key, { lease: event.target.value, rentDue: "" })}><option value="">Select lease</option>{leaseOptions}</select></Field>}
          {row.kind === "rent" && <Field label="Installment due date"><input type="date" value={row.rentDue} onChange={(event) => editEntry(row.key, { rentDue: event.target.value })} /></Field>}
          <Field label="Date received or paid"><input type="date" value={row.date} max={today} onChange={(event) => editEntry(row.key, { date: event.target.value })} /></Field>
          <AmountField label="Amount" currency={value.currency} value={row.amountMinor} onValue={(minor) => editEntry(row.key, { amountMinor: minor ?? 0 })} />
          <Field label="Description or receipt reference"><input value={row.description} maxLength={500} onChange={(event) => editEntry(row.key, { description: event.target.value })} /></Field>
        </div>
        <button type="button" className="btn-quiet" onClick={() => change({ ...value, entries: value.entries.filter((item) => item.key !== row.key) })}>Remove entry</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.entries.length >= 300} onClick={() => change({ ...value, entries: [...value.entries, { key: crypto.randomUUID(), date: today, kind: value.leases.length ? "rent" : "expense", lease: "", rentDue: "", amountMinor: 0, description: "" }] })}>Record cash activity</button>
    </section>
    <section className="card"><h2>Maintenance</h2>
      {value.jobs.map((row) => <fieldset key={row.key}><legend>{row.title || "Maintenance task"}</legend>
        <div className="workspace-grid">
          <Field label="Task"><input value={row.title} maxLength={150} onChange={(event) => editJob(row.key, { title: event.target.value })} /></Field>
          <Field label="Target date"><input type="date" value={row.due} onChange={(event) => editJob(row.key, { due: event.target.value })} /></Field>
          <Field label="Status"><select value={row.status} onChange={(event) => editJob(row.key, { status: event.target.value as Job["status"] })}><option value="open">Open</option><option value="scheduled">Scheduled</option><option value="closed">Closed</option></select></Field>
        </div>
        <button type="button" className="btn-quiet" onClick={() => change({ ...value, jobs: value.jobs.filter((item) => item.key !== row.key) })}>Remove task</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.jobs.length >= 75} onClick={() => change({ ...value, jobs: [...value.jobs, { key: crypto.randomUUID(), title: "", due: "", status: "open" }] })}>Add maintenance task</button>
    </section>
  </>;
}
