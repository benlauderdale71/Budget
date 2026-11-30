import { addDays } from "@budgetcents/domain/dates";
import { invoiceTotals, type InvoiceRecord } from "@budgetcents/domain/finance-expansion";
import { saveTextFile } from "../device-suite.js";
import { formatMoney, todayISO } from "../format.js";
import { useSession } from "../session.js";
import { Field, Money, Page } from "../ui.js";
import { AmountField } from "./PlanningWorkspace.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";

type Line = InvoiceRecord["items"][number];
type Payment = InvoiceRecord["payments"][number];
const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const html = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character]);

export function Invoices() {
  const s = useSession();
  const today = todayISO();
  const empty: InvoiceRecord = { kind: "invoice", number: "", issuer: "", customer: "", issueDate: today, dueDate: addDays(today, 30), state: "draft", taxBps: 0, items: [], payments: [], notes: "" };
  return <Page title="Invoices & receivables" lede="Prepare a printable invoice and track payments you receive.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="invoice" empty={empty} createTitle="Client invoice" render={({ value, change, record, list }) => {
      const open = list.records.flatMap(({ payload }) => payload.kind === "invoice" && payload.state === "issued" ? [invoiceTotals(payload, today)] : []);
      const outstanding = open.reduce((sum, invoice) => sum + invoice.balanceMinor, 0);
      const overdue = open.filter((invoice) => invoice.status === "Overdue").reduce((sum, invoice) => sum + invoice.balanceMinor, 0);
      return <><p>Saved invoices outstanding <Money minor={outstanding} /> · Overdue <Money minor={overdue} /></p><InvoiceForm value={value} change={change} saved={record?.payload === value} /></>;
    }} />
  </Page>;
}

function InvoiceForm({ value, change, saved }: { value: InvoiceRecord; change: (next: InvoiceRecord) => void; saved: boolean }) {
  const s = useSession();
  const today = todayISO();
  const totals = invoiceTotals(value, today);
  const editLine = (key: string, patch: Partial<Line>) => change({ ...value, items: value.items.map((item) => item.key === key ? { ...item, ...patch } : item) });
  const editPayment = (key: string, patch: Partial<Payment>) => change({ ...value, payments: value.payments.map((item) => item.key === key ? { ...item, ...patch } : item) });
  function downloadInvoice() {
    const money = (minor: number) => html(formatMoney(minor, s.currency));
    const title = `Invoice ${html(value.number)}`;
    const rows = value.items.map((item) => `<tr><td>${html(item.description)}</td><td>${item.quantity}</td><td>${money(item.unitMinor)}</td><td>${money(item.quantity * item.unitMinor)}</td></tr>`).join("");
    const file = `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;color:#15191f;max-width:48rem;margin:2rem auto;padding:0 1rem}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:.45rem;border-bottom:1px solid #a0a7ad;overflow-wrap:anywhere}p{white-space:pre-wrap;overflow-wrap:anywhere}@media print{body{margin:0;max-width:none}}</style><h1>${title}</h1><p>From ${html(value.issuer)}\nBill to ${html(value.customer)}\nIssued ${html(value.issueDate)}\nDue ${html(value.dueDate)}\nCurrency ${html(s.currency)}</p><table><thead><tr><th>Description</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table><p>Subtotal ${money(totals.subtotalMinor)}\nTax (${value.taxBps / 100}%) ${money(totals.taxMinor)}\nTotal ${money(totals.totalMinor)}\nPaid ${money(totals.paidMinor)}\nBalance due ${money(totals.balanceMinor)}</p><p>${html(value.notes)}</p></html>`;
    saveTextFile(file, `invoice-${value.number.replace(/[^a-z0-9_-]/gi, "_")}.html`, "text/html");
  }
  return <section className="card"><h2>Invoice details</h2>
    <div className="workspace-grid">
      <Field label="Invoice number"><input value={value.number} maxLength={150} onChange={(event) => change({ ...value, number: event.target.value })} /></Field>
      <Field label="From"><input value={value.issuer} maxLength={150} onChange={(event) => change({ ...value, issuer: event.target.value })} /></Field>
      <Field label="Bill to"><input value={value.customer} maxLength={150} onChange={(event) => change({ ...value, customer: event.target.value })} /></Field>
      <Field label="Issue date"><input type="date" value={value.issueDate} onChange={(event) => change({ ...value, issueDate: event.target.value })} /></Field>
      <Field label="Due date"><input type="date" min={value.issueDate} value={value.dueDate} onChange={(event) => change({ ...value, dueDate: event.target.value })} /></Field>
      <Field label="Status"><select value={value.state} onChange={(event) => change({ ...value, state: event.target.value as InvoiceRecord["state"] })}><option value="draft">Draft</option><option value="issued">Issued</option><option value="void">Void</option></select></Field>
      <Field label="Tax rate (%)"><input type="number" min={0} max={100} step="0.01" value={value.taxBps / 100} onChange={(event) => change({ ...value, taxBps: Math.round(Number(event.target.value) * 100) })} /></Field>
    </div>
    <h3>Line items</h3>
    {value.items.map((item, index) => <fieldset key={item.key}><legend>Item {index + 1}</legend>
      <div className="workspace-grid">
        <Field label="Description"><input value={item.description} maxLength={150} onChange={(event) => editLine(item.key, { description: event.target.value })} /></Field>
        <Field label="Quantity"><input type="number" min={1} max={10000} step={1} value={item.quantity} onChange={(event) => editLine(item.key, { quantity: Math.trunc(Number(event.target.value)) })} /></Field>
        <AmountField label="Unit price" value={item.unitMinor} onValue={(minor) => editLine(item.key, { unitMinor: minor ?? 0 })} />
      </div>
      <button className="btn-quiet" type="button" onClick={() => change({ ...value, items: value.items.filter((row) => row.key !== item.key) })}>Remove item</button>
    </fieldset>)}
    <button className="btn-secondary" type="button" disabled={value.items.length >= 50} onClick={() => change({ ...value, items: [...value.items, { key: crypto.randomUUID(), description: "", quantity: 1, unitMinor: 0 }] })}>Add item</button>
    <h3>Payments received</h3>
    {value.payments.map((payment, index) => <fieldset key={payment.key}><legend>Payment {index + 1}</legend>
      <div className="workspace-grid">
        <Field label="Date received"><input type="date" min={value.issueDate} max={today} value={payment.date} onChange={(event) => editPayment(payment.key, { date: event.target.value })} /></Field>
        <AmountField label="Amount received" value={payment.amountMinor} onValue={(minor) => editPayment(payment.key, { amountMinor: minor ?? 0 })} />
        <Field label="Payment reference"><input value={payment.reference} maxLength={500} onChange={(event) => editPayment(payment.key, { reference: event.target.value })} /></Field>
      </div>
      <button className="btn-quiet" type="button" onClick={() => change({ ...value, payments: value.payments.filter((row) => row.key !== payment.key) })}>Remove payment</button>
    </fieldset>)}
    <button className="btn-secondary" type="button" disabled={value.state !== "issued" || value.payments.length >= 100} onClick={() => change({ ...value, payments: [...value.payments, { key: crypto.randomUUID(), date: today, amountMinor: 0, reference: "" }] })}>Record payment</button>
    <Field label="Customer notes"><textarea maxLength={6000} value={value.notes} onChange={(event) => change({ ...value, notes: event.target.value })} /></Field>
    <p role="status"><strong>{totals.status}</strong> · Total <Money minor={totals.totalMinor} /> · Received <Money minor={totals.paidMinor} /> · Balance <Money minor={totals.balanceMinor} /></p>
    <button className="btn-secondary" type="button" disabled={!saved || value.state !== "issued" || !!s.user?.privacyMode} onClick={downloadInvoice}>Download printable invoice</button>
  </section>;
}
