import { Link } from "react-router-dom";
import { mileageTotals, refundProgress, type MileageRecord, type RefundRecord } from "@budgetcents/domain/finance-expansion";
import { api } from "../api.js";
import { saveTextFile } from "../device-suite.js";
import { addDays } from "@budgetcents/domain/dates";
import { exponent, minorToInput, todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, useLoad } from "../ui.js";
import { AmountField } from "./PlanningWorkspace.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";
import { AutoMileage, MileageCapture } from "./MileageCapture.js";

type Transaction = { id: string; payee: string; date: string; amountMinor: number };
type ReturnData = { today: string; purchases: Transaction[]; refunds: Transaction[]; saved: Array<{ id: string; unavailable: boolean; refunds?: Transaction[] }> };

export function ExpectedRefunds() {
  const s = useSession();
  const empty: RefundRecord = { kind: "return", purchaseId: "", expectedMinor: 0, dueDate: addDays(todayISO(), 14), reference: "", refundIds: [], cancelled: false, notes: "" };
  return <Page title="Expected refunds" lede="Track a return until its refund posts. Partial and overdue refunds stay visible." actions={<Link className="btn-secondary" to="/activity">Open Activity</Link>}>
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="return" empty={empty} createTitle="Purchase return" render={({ value, change, record }) => <ReturnForm key={record?.id ?? "new"} value={value} change={change} recordId={record?.id} />} />
  </Page>;
}

function ReturnForm({ value, change, recordId }: { value: RefundRecord; change: (next: RefundRecord) => void; recordId?: string }) {
  const s = useSession();
  const url = scoped(s.householdId, "/planning-workspaces/returns", s.spaceId);
  const state = useLoad(() => api<ReturnData>(url, { cache: "no-store" }), [url, s.tick, s.incomingRevision]);
  const saved = state.data?.saved.find((item) => item.id === recordId);
  const purchase = state.data?.purchases.find((item) => item.id === value.purchaseId);
  const confirmed = (saved?.refunds ?? []).filter((refund) => value.refundIds.includes(refund.id) || !state.data?.refunds.some((item) => item.id === refund.id));
  const picked = (state.data?.refunds ?? []).filter((item) => value.refundIds.includes(item.id));
  const linked = [...new Map([...confirmed, ...picked].map((item) => [item.id, item])).values()];
  const received = linked.reduce((sum, item) => sum + item.amountMinor, 0);
  const result = refundProgress(value.expectedMinor, received, value.dueDate, state.data?.today ?? todayISO(), value.cancelled);
  return <section className="card"><h2>Return details</h2>
    {state.error && <ErrorNote message={state.error} onRetry={s.bump} />}
    {saved?.unavailable && <Notice kind="bad">The original purchase is unavailable in this space. Review the ledger before updating this return.</Notice>}
    <div className="workspace-grid">
      <Field label="Original posted purchase"><select value={value.purchaseId} disabled={!!recordId} onChange={(event) => {
        const chosen = state.data?.purchases.find((item) => item.id === event.target.value);
        change({ ...value, purchaseId: event.target.value, expectedMinor: chosen ? -chosen.amountMinor : 0, refundIds: [], dueDate: chosen && chosen.date > value.dueDate ? chosen.date : value.dueDate });
      }}><option value="">Choose a purchase</option>{value.purchaseId && !purchase && <option value={value.purchaseId}>Previously selected purchase</option>}
        {state.data?.purchases.map((item) => <option key={item.id} value={item.id}>{item.date} · {item.payee}{s.user?.privacyMode ? "" : ` · ${minorToInput(-item.amountMinor, s.currency)}`}</option>)}
      </select></Field>
      <AmountField label="Expected refund" value={value.expectedMinor} onValue={(minor) => change({ ...value, expectedMinor: minor ?? 0 })} />
      <Field label="Expected by"><input type="date" min={purchase?.date} value={value.dueDate} onChange={(event) => change({ ...value, dueDate: event.target.value })} /></Field>
      <Field label="Return or tracking reference"><input value={value.reference} maxLength={500} onChange={(event) => change({ ...value, reference: event.target.value })} /></Field>
    </div>
    <label><input type="checkbox" checked={value.cancelled} onChange={(event) => change({ ...value, cancelled: event.target.checked })} /> Close without waiting for the rest</label>
    <Field label="Notes"><textarea value={value.notes} maxLength={6000} onChange={(event) => change({ ...value, notes: event.target.value })} /></Field>
    {value.purchaseId && value.expectedMinor > 0 && <p role="status"><strong>{result.status}</strong> · Received <Money minor={received} /> · Outstanding <Money minor={result.remainderMinor} />. <Link to={`/activity?ids=${encodeURIComponent(value.purchaseId)}`}>Check the purchase</Link></p>}
    {!!linked.length && <ul className="workspace-list">{linked.map((item) => <li key={item.id}>{item.date} · {item.payee} · <Money minor={item.amountMinor} /> <Link to={`/activity?ids=${encodeURIComponent(item.id)}`}>Open refund</Link></li>)}</ul>}
    <details><summary>Associate a posted refund</summary><p>Refunds already linked to the purchase in Activity count automatically. Use this list for additional posted refunds.</p>
      <ul className="workspace-list">{state.data?.refunds.filter((item) => !purchase || item.date >= purchase.date || value.refundIds.includes(item.id)).map((item) => <li key={item.id}>
        <label><input type="checkbox" checked={value.refundIds.includes(item.id)} onChange={(event) => change({ ...value, refundIds: event.target.checked ? [...value.refundIds, item.id] : value.refundIds.filter((id) => id !== item.id) })} /> {item.date} · {item.payee} · <Money minor={item.amountMinor} /></label></li>)}</ul>
    </details>
  </section>;
}

function csvCell(input: string | number) {
  const value = String(input);
  const safe = typeof input === "string" && /^\s*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function MileageTracker() {
  const s = useSession();
  const year = Number(todayISO().slice(0, 4));
  const empty: MileageRecord = { kind: "mileage", year, unit: "mi", rateMinor: 0, trips: [] };
  return <Page title="Business mileage" lede="Keep dated trip records and export business mileage with the rate you enter.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="mileage" empty={empty} createTitle={`${year} mileage`} render={({ value, change, record, dirty }) =>
      <MileageForm key={record?.id ?? "new"} value={value} change={change} saved={!dirty && record ? value.trips.map((trip) => trip.key) : []} />} />
  </Page>;
}

function MileageForm({ value, change, saved }: { value: MileageRecord; change: (next: MileageRecord) => void; saved: string[] }) {
  const s = useSession();
  const currencyFactor = 10 ** exponent(s.currency);
  const totals = mileageTotals(value);
  const edit = (key: string, patch: Partial<MileageRecord["trips"][number]>) => change({ ...value, trips: value.trips.map((trip) => trip.key === key ? { ...trip, ...patch } : trip) });
  function exportFile() {
    const lines = [["Date", "From", "To", "Purpose", "Distance", "Unit", "Business", "Parking", "Tolls", "Currency"], ...value.trips.map((trip) => [trip.date, trip.origin, trip.destination, trip.purpose, trip.distanceHundredths / 100, value.unit, trip.business ? "Yes" : "No", Number(minorToInput(trip.parkingMinor, s.currency)), Number(minorToInput(trip.tollsMinor, s.currency)), s.currency])];
    saveTextFile(lines.map((line) => line.map(csvCell).join(",")).join("\r\n"), `mileage-${value.year}.csv`, "text/csv");
  }
  const today = todayISO();
  const hasRoom = value.trips.length < 365;
  const addCaptured = (date: string, distanceHundredths: number, key: string = crypto.randomUUID()) => {
    if (!hasRoom || value.trips.some((trip) => trip.key === key)) return;
    change({ ...value, trips: [...value.trips, { key, date, origin: "", destination: "", purpose: "", distanceHundredths,
      business: false, parkingMinor: 0, tollsMinor: 0 }] });
  };
  return <section className="card"><h2>Mileage log</h2>
    <div className="workspace-grid">
      <Field label="Year"><input type="number" min={1900} max={2200} value={value.year} disabled={!!value.trips.length} onChange={(event) => { const year = Number(event.target.value); change({ ...value, year }); }} /></Field>
      <Field label="Distance unit"><select value={value.unit} disabled={!!value.trips.length} onChange={(event) => change({ ...value, unit: event.target.value as MileageRecord["unit"] })}><option value="mi">Miles</option><option value="km">Kilometers</option></select></Field>
      {!s.user?.privacyMode && <Field label={`Rate per ${value.unit === "mi" ? "mile" : "kilometer"} (${s.currency})`}><input type="number" min={0} step={1 / (10 * currencyFactor)} value={value.rateMinor / currencyFactor} onChange={(event) => change({ ...value, rateMinor: Math.round(Number(event.target.value) * currencyFactor * 10) / 10 })} /></Field>}
    </div>
    <MileageCapture unit={value.unit} year={value.year} available={hasRoom} add={addCaptured} />
    {!s.user?.privacyMode && <AutoMileage unit={value.unit} year={value.year} available={hasRoom} saved={saved}
      added={value.trips.map((trip) => trip.key)} add={addCaptured} />}
    <p>Business distance {(totals.businessHundredths / 100).toFixed(2)} {value.unit} · Personal distance {(totals.personalHundredths / 100).toFixed(2)} {value.unit} · Total at entered rate including business parking and tolls <Money minor={totals.estimateMinor} />.</p>
    {value.trips.map((trip, index) => <fieldset key={trip.key}><legend>Trip {index + 1}{trip.origin ? ` · ${trip.origin} to ${trip.destination}` : ""}</legend>
      <div className="workspace-grid"><Field label="Date"><input required type="date" min={`${value.year}-01-01`} max={`${value.year}-12-31`} value={trip.date} onChange={(event) => edit(trip.key, { date: event.target.value })} /></Field>
      <Field label="From"><input value={trip.origin} maxLength={150} onChange={(event) => edit(trip.key, { origin: event.target.value })} /></Field>
      <Field label="To"><input value={trip.destination} maxLength={150} onChange={(event) => edit(trip.key, { destination: event.target.value })} /></Field>
      <Field label="Purpose"><input value={trip.purpose} maxLength={500} onChange={(event) => edit(trip.key, { purpose: event.target.value })} /></Field>
      <Field label={`Distance (${value.unit})`}><input type="number" min="0.01" step="0.01" value={trip.distanceHundredths / 100} onChange={(event) => edit(trip.key, { distanceHundredths: Math.round(Number(event.target.value) * 100) })} /></Field>
      <AmountField label="Parking" value={trip.parkingMinor} onValue={(minor) => edit(trip.key, { parkingMinor: minor ?? 0 })} /><AmountField label="Tolls" value={trip.tollsMinor} onValue={(minor) => edit(trip.key, { tollsMinor: minor ?? 0 })} /></div>
      <label><input type="checkbox" checked={trip.business} onChange={(event) => edit(trip.key, { business: event.target.checked })} /> Business trip</label> <button type="button" className="btn-quiet" onClick={() => change({ ...value, trips: value.trips.filter((item) => item.key !== trip.key) })}>Remove trip</button>
    </fieldset>)}
    <div className="row"><button className="btn-secondary" type="button" disabled={!hasRoom || value.year < 1900 || value.year > 2200} onClick={() => change({ ...value, trips: [...value.trips, { key: crypto.randomUUID(), date: today.startsWith(`${value.year}-`) ? today : `${value.year}-01-01`, origin: "", destination: "", purpose: "", distanceHundredths: 0, business: true, parkingMinor: 0, tollsMinor: 0 }] })}>Add trip</button><button className="btn-secondary" type="button" disabled={!value.trips.length || !!s.user?.privacyMode} onClick={exportFile}>Export trip CSV</button></div>
    <p className="muted">The estimate uses your entered rate. Check the rules and eligible trips for the reporting period.</p>
  </section>;
}
