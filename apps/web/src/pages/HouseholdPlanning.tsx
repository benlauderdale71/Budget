import { useState } from "react";
import { Link } from "react-router-dom";
import { addDays } from "@budgetcents/domain/dates";
import { compareHouseholdScenario, paymentPlan, type PlanningSnapshot, type PlanningTask, type ScenarioChange, type WorkspacePayload } from "@budgetcents/domain/household-planning";
import { api } from "../api.js";
import { minorToInput, parseAmount, todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, Spark, useLoad } from "../ui.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";

type Payments = Extract<WorkspacePayload, { kind: "payments" }>;
type Scenario = Extract<WorkspacePayload, { kind: "scenario" }>;
type Snapshot = PlanningSnapshot & { accounts: Array<{ id: string; name: string }>; unverified: Array<{ accountId: string; name: string }>; goals: Array<{ id: string; name: string; targetMinor: number; targetDate: string | null; availableMinor: number }> };
const options = [["deadline", "Earliest due dates"], ["fees", "Highest entered late fees"], ["interest", "Highest modeled interest exposure"], ["smallest", "Smallest bills first"]] as const;
const emptyPayments: Payments = { kind: "payments", accountId: "", days: 45, bufferMinor: 0, essentialsMinor: 0, useExpectedPay: false, goal: "deadline", rules: [], tasks: [] };
const emptyScenario: Scenario = { kind: "scenario", accountId: "", days: 60, includeExpectedIncome: true, changes: [], tasks: [] };

function useSnapshot(account: string, days: number) {
  const session = useSession();
  const query = new URLSearchParams({ days: String(days), ...(account ? { accountId: account } : {}) });
  const url = scoped(session.householdId, `/planning-workspaces/snapshot?${query}`, session.spaceId);
  const state = useLoad(async () => ({ url, snapshot: await api<Snapshot>(url, { cache: "no-store" }) }), [url, session.tick, session.incomingRevision]);
  return { snapshot: state.data?.url === url ? state.data.snapshot : undefined, state };
}

export function AmountField({ label, value, onValue, signed = false }: { label: string; value: number | null; onValue: (value: number | null) => void; signed?: boolean }) {
  const { currency, user } = useSession();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  if (user?.privacyMode) return <Field label={label}><input value="Hidden" readOnly disabled /></Field>;
  return <Field label={label}><input inputMode="decimal" value={draft ?? (value == null ? "" : minorToInput(value, currency))} aria-invalid={!!error} onChange={(event) => {
    const input = event.target.value;
    setDraft(input); setError("");
    if (!input.trim()) { onValue(null); return; }
    try {
      const amount = parseAmount(input, currency);
      if ((!signed && amount < 0) || Math.abs(amount) > 1e13) throw new Error("outside range");
      onValue(amount);
    } catch { setError("Enter a valid amount."); }
  }} onBlur={() => { setDraft(null); setError(""); }} />{error && <small role="status">{error} The previous valid value is kept.</small>}</Field>;
}

function SnapshotNotes({ snapshot }: { snapshot: Snapshot }) {
  return <>
    {snapshot.unverified.length ? <Notice>Recent statement verification is missing for {snapshot.unverified.map((item) => item.name).join(", ")}. <Link to="/data-verification">Review coverage</Link>.</Notice> : null}
    <p className="muted">Ledger inputs as of {snapshot.asOf}. Scheduled and expected items can change before they post.</p>
  </>;
}

export function WorkspaceTasks({ tasks, onChange, readOnly = false }: { tasks: PlanningTask[]; onChange: (tasks: PlanningTask[]) => void; readOnly?: boolean }) {
  const [label, setLabel] = useState("");
  const [date, setDate] = useState("");
  const [owner, setOwner] = useState("");
  return <>
    {tasks.length ? <ul className="workspace-list">{tasks.map((task) => <li key={task.key}>
      <label><input type="checkbox" checked={task.done} disabled={readOnly} onChange={(event) => onChange(tasks.map((item) => item.key === task.key ? { ...item, done: event.target.checked } : item))} /> {task.label}</label>
      <small>{[task.date, task.owner].filter(Boolean).join(" · ")}{task.amountMinor != null && <> · <Money minor={task.amountMinor} /></>}</small>
      {!readOnly && <button className="btn-quiet" type="button" onClick={() => onChange(tasks.filter((item) => item.key !== task.key))}>Remove</button>}
    </li>)}</ul> : <p className="muted">No tasks yet.</p>}
    {!readOnly && tasks.length < 100 ? <div className="row">
      <Field label="Task"><input value={label} maxLength={150} onChange={(event) => setLabel(event.target.value)} /></Field>
      <Field label="Date (optional)"><input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field>
      <Field label="Responsible person (optional)"><input value={owner} maxLength={100} onChange={(event) => setOwner(event.target.value)} /></Field>
      <button className="btn-secondary" type="button" disabled={!label.trim()} onClick={() => { onChange([...tasks, { key: crypto.randomUUID(), label: label.trim(), date, owner, done: false }]); setLabel(""); setDate(""); setOwner(""); }}>Add task</button>
    </div> : null}
  </>;
}

export function PaycheckPaymentPlanner() {
  const session = useSession();
  return <Page title="Paycheck payment planner" lede="See what each payday can cover while protecting a cash cushion.">
    <WorkspaceLibrary key={`${session.householdId}:${session.spaceId}`} kind="payments" empty={emptyPayments} createTitle="Paycheck plan" render={({ value, change }) => <PaymentPlanForm value={value} change={change} />} />
  </Page>;
}

function PaymentPlanForm({ value, change }: { value: Payments; change: (next: Payments) => void }) {
  const { snapshot, state } = useSnapshot(value.accountId, value.days);
  const [review, setReview] = useState(false);
  const rules = Object.fromEntries(value.rules.map(({ id, ...rule }) => [id, rule]));
  const results = snapshot && value.accountId ? paymentPlan(snapshot, { ...value, rules }) : undefined;
  const alternatives = snapshot && value.accountId ? options.map(([goal, name]) => ({ goal, name, ...paymentPlan(snapshot, { ...value, goal, rules }) })) : [];
  return <>
    <section className="card">
      <h2>Cash and payment rules</h2>
      <div className="workspace-grid">
        <Field label="Payment account"><select value={value.accountId} onChange={(event) => change({ ...value, accountId: event.target.value, rules: [] })}>
          <option value="">Choose a cash account</option>{value.accountId && !snapshot?.accounts.some((account) => account.id === value.accountId) && <option value={value.accountId}>Saved account</option>}
          {snapshot?.accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
        </select></Field>
        <Field label="Look ahead"><select value={value.days} onChange={(event) => change({ ...value, days: Number(event.target.value) })}>{[30, 45, 60, 90, 180].map((days) => <option key={days} value={days}>{days} days</option>)}</select></Field>
        <AmountField label="Minimum cash cushion" value={value.bufferMinor} onValue={(amount) => change({ ...value, bufferMinor: amount ?? 0 })} />
        <AmountField label="Essentials to keep per payday" value={value.essentialsMinor} onValue={(amount) => change({ ...value, essentialsMinor: amount ?? 0 })} />
        <Field label="Priority"><select value={value.goal} onChange={(event) => change({ ...value, goal: event.target.value as Payments["goal"] })}>{options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></Field>
      </div>
      <label><input type="checkbox" checked={value.useExpectedPay} onChange={(event) => change({ ...value, useExpectedPay: event.target.checked })} /> Model unreceived paychecks as arriving on schedule</label>
      <p className="muted">The planner assumes full payments and estimates priority from the fees and rates you enter. Contact the biller before changing a commitment. <Link to="/catch-up">Open the installment and overdue-bill planner</Link>.</p>
      {snapshot && <SnapshotNotes snapshot={snapshot} />}
      {state.error && <ErrorNote message={state.error} />}
    </section>
    {results && snapshot ? <>
      <section className="card"><h2>Payment recommendations</h2>
        <p>{results.atRisk.length} bill occurrence{results.atRisk.length === 1 ? "" : "s"} require review. Projected cash at the end <Money minor={results.endingMinor} />.</p>
        <div className="table-wrap"><table><thead><tr>{["Date", "Projected deposits", "Essentials set aside", "Bills to pay", "Reserve for before next deposit", "Remaining cash"].map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead><tbody>
          {results.rows.map((row) => <tr key={row.date}><td>{row.date}</td>{[row.payMinor, row.essentialsMinor, row.paidMinor, row.reservedMinor, row.balanceMinor].map((amount, index) => <td key={index}><Money minor={amount} /></td>)}</tr>)}
        </tbody></table></div>
        <div className="table-wrap"><table><thead><tr>{["Bill", "Due", "Proposed payment date", "Amount"].map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead><tbody>
          {results.payments.map((payment) => <tr key={payment.id}><td>{payment.label}</td><td>{payment.due}</td><td>{payment.date ? `${payment.date}${payment.status === "late" ? " · Late, review" : ""}` : "Unfunded · review"}</td><td><Money minor={payment.amountMinor} /></td></tr>)}
        </tbody></table></div>
        <details><summary>Compare priorities and customize bills</summary>
          <ul>{alternatives.map((alternate) => <li key={alternate.goal}>{alternate.name}: {alternate.atRisk.length} to review, <Money minor={alternate.endingMinor} /> ending cash, <Money minor={alternate.feesMinor} /> potential late fees, <Money minor={alternate.interestMinor} /> modeled late interest</li>)}</ul>
          {snapshot.events.filter((event) => event.amountMinor < 0 && event.kind === "expense").slice(0, 150).map((event) => {
            const rule = rules[event.id] ?? { defer: false, feeMinor: 0, annualRate: 0 };
            const activeEvents = new Set(snapshot.events.map((item) => item.id));
            const update = (next: typeof rule) => change({ ...value, rules: [...value.rules.filter((item) => item.id !== event.id && activeEvents.has(item.id)), { id: event.id, ...next }] });
            return <fieldset key={event.id}><legend>{event.label} · {event.date}</legend>
              <label><input type="checkbox" checked={rule.defer} onChange={(evt) => update({ ...rule, defer: evt.target.checked })} /> Flexible if cash is short</label>
              <div className="row"><AmountField label="Late fee" value={rule.feeMinor} onValue={(amount) => update({ ...rule, feeMinor: amount ?? 0 })} /><Field label="Annual interest rate (%)"><input type="number" min={0} max={1000} step="any" value={rule.annualRate} onChange={(evt) => { const rate = Number(evt.target.value); if (rate >= 0 && rate <= 1000) update({ ...rule, annualRate: rate }); }} /></Field></div>
            </fieldset>;
          })}
        </details>
        <button type="button" className="btn-secondary" onClick={() => setReview((open) => !open)}>{review ? "Hide plan changes" : "Compare with my saved checklist"}</button>
        {review && <ul>{results.payments.filter((payment) => value.tasks.some((task) => task.key === `bill:${payment.id}` && (task.date !== (payment.date ?? "") || task.amountMinor !== payment.amountMinor))).map((payment) => <li key={payment.id}>{payment.label} · proposed date {payment.date ?? "unfunded"} · <Money minor={payment.amountMinor} /></li>)}
          {value.tasks.filter((task) => !task.done && !results.payments.some((payment) => `bill:${payment.id}` === task.key) && task.key.startsWith("bill:")).map((task) => <li key={task.key}>{task.label} · check posted or changed status</li>)}
        </ul>}
      </section>
      <section className="card"><h2>Payment checklist</h2>
        <button type="button" className="btn-secondary" disabled={!results.payments.length} onClick={() => {
          const proposed = results.payments.slice(0, 100).map((payment) => {
            const key = `bill:${payment.id}`;
            return { key, label: (payment.date ? `Pay ${payment.label}` : `Review ${payment.label}`).slice(0, 150), date: payment.date ?? "", amountMinor: payment.amountMinor, owner: "", done: value.tasks.some((task) => task.key === key && task.date === (payment.date ?? "") && task.amountMinor === payment.amountMinor && task.done) };
          });
          change({ ...value, tasks: [...value.tasks.filter((item) => !item.key.startsWith("bill:")), ...proposed].slice(0, 100) });
        }}>Copy recommendations into checklist</button>
        <WorkspaceTasks tasks={value.tasks} onChange={(tasks) => change({ ...value, tasks })} />
      </section>
    </> : null}
  </>;
}

export function HouseholdScenarioPlanner() {
  const session = useSession();
  return <Page title="Household what-if planner" lede="Compare your current forecast with a set of changes you can save and revisit.">
    <WorkspaceLibrary key={`${session.householdId}:${session.spaceId}`} kind="scenario" empty={emptyScenario} createTitle="What-if scenario" render={({ value, change }) => <ScenarioPlan value={value} change={change} />} />
  </Page>;
}

function ScenarioPlan({ value, change }: { value: Scenario; change: (next: Scenario) => void }) {
  const session = useSession();
  const { snapshot, state } = useSnapshot(value.accountId, value.days);
  const results = snapshot ? compareHouseholdScenario(snapshot, value.changes, value.includeExpectedIncome) : undefined;
  const update = (key: string, diff: Partial<ScenarioChange>) => change({ ...value, changes: value.changes.map((item) => item.key === key ? { ...item, ...diff } : item) });
  const available = snapshot?.events.filter((event) => event.kind === "income" || event.kind === "expense") ?? [];
  return <>
    <section className="card"><h2>Changes to test</h2>
      <div className="row">
        <Field label="Starting cash"><select value={value.accountId} onChange={(event) => change({ ...value, accountId: event.target.value })}><option value="">All on-budget cash</option>{value.accountId && !snapshot?.accounts.some((account) => account.id === value.accountId) && <option value={value.accountId}>Saved account</option>}{snapshot?.accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</select></Field>
        <Field label="Look ahead"><select value={value.days} onChange={(event) => change({ ...value, days: Number(event.target.value) })}>{[30, 60, 90, 120, 180].map((days) => <option key={days} value={days}>{days} days</option>)}</select></Field>
        <label><input type="checkbox" checked={value.includeExpectedIncome} onChange={(event) => change({ ...value, includeExpectedIncome: event.target.checked })} /> Include expected income</label>
      </div>
      {snapshot && <SnapshotNotes snapshot={snapshot} />}
      {state.error && <ErrorNote message={state.error} />}
      {value.changes.map((item, index) => <fieldset key={item.key}><legend>Change {index + 1}</legend>
        <div className="workspace-grid">
          <Field label="Use a forecast event"><select value={item.replacesId ?? ""} onChange={(event) => {
            const chosen = available.find((candidate) => candidate.id === event.target.value);
            update(item.key, chosen ? { replacesId: chosen.id, date: chosen.date, amountMinor: chosen.amountMinor, kind: chosen.kind === "income" ? "income" : "expense", label: chosen.label } : { replacesId: undefined });
          }}><option value="">Add a new event</option>{item.replacesId && !available.some((event) => event.id === item.replacesId) && <option value={item.replacesId}>Previously selected event</option>}
            {available.filter((event) => event.id === item.replacesId || !value.changes.some((other) => other.replacesId === event.id)).map((event) => <option key={event.id} value={event.id}>{event.date} · {event.label}</option>)}
          </select></Field>
          <Field label="Event type"><select value={item.kind} onChange={(event) => { const kind = event.target.value as ScenarioChange["kind"]; update(item.key, { kind, amountMinor: kind === "income" ? Math.abs(item.amountMinor) : -Math.abs(item.amountMinor) }); }}><option value="income">Expected income</option><option value="expense">Bill or expense</option><option value="goal">Cash reserved for a goal</option><option value="debt">Debt or refinance cash cost</option></select></Field>
          <Field label="Description"><input value={item.label} maxLength={150} onChange={(event) => update(item.key, { label: event.target.value })} /></Field>
          <Field label="New date"><input type="date" value={item.date} max={snapshot && addDays(snapshot.asOf, value.days - 1)} onChange={(event) => update(item.key, { date: event.target.value })} /></Field>
          <AmountField key={`${item.key}:${item.kind}`} label={item.kind === "income" ? "Cash received" : "Cash out or reserved"} value={Math.abs(item.amountMinor)} onValue={(amount) => update(item.key, { amountMinor: (amount ?? 0) * (item.kind === "income" ? 1 : -1) })} />
          {item.kind === "goal" && <Field label="Savings goal"><select value={item.goalId ?? ""} onChange={(event) => update(item.key, { goalId: event.target.value || undefined })}><option value="">Unlinked reserve</option>{item.goalId && !snapshot?.goals.some((goal) => goal.id === item.goalId) && <option value={item.goalId}>Saved goal unavailable</option>}{snapshot?.goals.map((goal) => <option key={goal.id} value={goal.id}>{goal.name}</option>)}</select></Field>}
          {item.kind === "debt" && <AmountField label="Estimated lifetime interest change (negative for savings)" value={item.interestChangeMinor ?? null} onValue={(amount) => update(item.key, { interestChangeMinor: amount ?? undefined })} signed />}
        </div>
        <button className="btn-quiet" type="button" onClick={() => change({ ...value, changes: value.changes.filter((other) => other.key !== item.key) })}>Remove change</button>
      </fieldset>)}
      <button className="btn-secondary" type="button" disabled={value.changes.length >= 100} onClick={() => change({ ...value, changes: [...value.changes, { key: crypto.randomUUID(), label: "New expense", date: snapshot?.asOf ?? todayISO(), amountMinor: 0, kind: "expense" }] })}>Add a change</button>
      <p className="muted">Debt interest is a comparison figure you can copy from <Link to="/debts">Loan plans</Link>. Goal reserves use forecast cash without posting a transfer.</p>
    </section>
    {results ? <section className="card"><h2>Baseline and scenario</h2>
      <div className="workspace-grid">{([["Current forecast", results.baseline], ["With changes", results.projected]] as const).map(([heading, result]) => {
        return <div key={heading}><h3>{heading}</h3>{!session.user?.privacyMode && <Spark points={result.points} label={heading} />}<p>Lowest cash <Money minor={result.minimumMinor} /> on {result.minimumDate}</p><p>Ending cash <Money minor={result.endingMinor} /></p><p>{result.billsAtRisk.length} outflows on dates with a projected shortage.</p>
          {!!result.billsAtRisk.length && <ul>{result.billsAtRisk.slice(0, 50).map((bill) => <li key={bill.id}>{bill.date} · {bill.label}</li>)}</ul>}</div>;
      })}</div>
      <p>Cash earmarked for goals <Money minor={results.goalMinor} /> · Entered lifetime interest change <Money minor={results.interestChangeMinor} />.</p>
      {snapshot?.goals.filter((goal) => results.goalAllocations.some((allocation) => allocation.goalId === goal.id)).map((goal) => {
        const contribution = results.goalAllocations.filter((allocation) => allocation.goalId === goal.id && (!goal.targetDate || allocation.date <= goal.targetDate)).reduce((sum, allocation) => sum + allocation.amountMinor, 0);
        return <p key={goal.id}><Link to={`/goals?focus=${encodeURIComponent(goal.id)}`}>{goal.name}</Link> · Current <Money minor={goal.availableMinor} /> · Modeled with reserves <Money minor={goal.availableMinor + contribution} /> of <Money minor={goal.targetMinor} />{goal.targetDate ? ` by ${goal.targetDate}` : ""}</p>;
      })}
      {results.missingReplacements.map((item) => <Notice key={item.key}>{item.label} is no longer in this forecast. Review the original event before applying this change.</Notice>)}
      {results.outsideHorizon.map((item) => <Notice key={item.key}>{item.label} is outside this forecast.</Notice>)}
    </section> : null}
    <section className="card"><h2>Action checklist</h2>
      <button type="button" className="btn-secondary" disabled={!value.changes.length} onClick={() => change({ ...value, tasks: [...value.tasks.filter((task) => !task.key.startsWith("change:")), ...value.changes.map((item) => ({ key: `change:${item.key}`, label: `Review ${item.label}`.slice(0, 150), date: item.date, owner: "", done: false }))].slice(0, 100) })}>Turn changes into a checklist</button>
      <WorkspaceTasks tasks={value.tasks} onChange={(tasks) => change({ ...value, tasks })} />
    </section>
  </>;
}
