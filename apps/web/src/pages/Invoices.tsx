import { useRef, useState } from "react";
import { addDays } from "@budgetcents/domain/dates";
import { invoiceTotals, type InvoiceRecord } from "@budgetcents/domain/finance-expansion";
import { parseCsv } from "@budgetcents/domain/importers";
import { api } from "../api.js";
import { saveTextFile } from "../device-suite.js";
import { formatMoney, parseAmount, todayISO } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, useFormError, useLoad } from "../ui.js";
import { AmountField } from "./PlanningWorkspace.js";
import { WorkspaceLibrary, type SavedWorkspace } from "./PlanningWorkspace.js";

type Line = InvoiceRecord["items"][number];
type Payment = InvoiceRecord["payments"][number];
const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const html = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character]);

export function Invoices() {
  const s = useSession();
  const today = todayISO();
  const empty: InvoiceRecord = { kind: "invoice", number: "", issuer: "", customer: "", issueDate: today, dueDate: addDays(today, 30), state: "draft", taxBps: 0, items: [], payments: [], notes: "" };
  return <Page title="Invoices & receivables" lede="Prepare a printable invoice and track payments you receive.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="invoice" empty={empty} createTitle="Client invoice" render={({ value, change, record, list, dirty }) => {
      const totals = new Map<string, { outstanding: number; overdue: number }>();
      for (const { payload } of list.records) {
        if (payload.kind !== "invoice" || payload.state !== "issued") continue;
        const currency = payload.currency ?? s.currency;
        const balance = invoiceTotals(payload, today);
        const bucket = totals.get(currency) ?? { outstanding: 0, overdue: 0 };
        bucket.outstanding += balance.balanceMinor;
        if (balance.status === "Overdue") bucket.overdue += balance.balanceMinor;
        totals.set(currency, bucket);
      }
      return <>
        {[...totals].map(([currency, bucket]) => <p key={currency}>Saved invoices outstanding <Money minor={bucket.outstanding} currency={currency} /> · Overdue <Money minor={bucket.overdue} currency={currency} /></p>)}
        <InvoiceForm value={value} change={change} saved={Boolean(record && !dirty)} />
        {record?.owned && !dirty && value.state === "issued" && <>
          <InvoiceReceivables key={record.id} record={record} invoice={value} change={change} />
          <InvoiceProcessorReceipts key={`receipt:${record.id}`} invoice={value} change={change} />
        </>}
      </>;
    }} />
  </Page>;
}

function InvoiceForm({ value, change, saved }: { value: InvoiceRecord; change: (next: InvoiceRecord) => void; saved: boolean }) {
  const s = useSession();
  const currency = value.currency ?? s.currency;
  const today = todayISO();
  const totals = invoiceTotals(value, today);
  const editLine = (key: string, patch: Partial<Line>) => change({ ...value, items: value.items.map((item) => item.key === key ? { ...item, ...patch } : item) });
  const editPayment = (key: string, patch: Partial<Payment>) => change({ ...value, payments: value.payments.map((item) => item.key === key ? { ...item, ...patch } : item) });
  function downloadInvoice() {
    const money = (minor: number) => html(formatMoney(minor, currency));
    const title = `Invoice ${html(value.number)}`;
    const rows = value.items.map((item) => `<tr><td>${html(item.description)}</td><td>${item.quantity}</td><td>${money(item.unitMinor)}</td><td>${money(item.quantity * item.unitMinor)}</td></tr>`).join("");
    const file = `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;color:#15191f;max-width:48rem;margin:2rem auto;padding:0 1rem}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:.45rem;border-bottom:1px solid #a0a7ad;overflow-wrap:anywhere}p{white-space:pre-wrap;overflow-wrap:anywhere}@media print{body{margin:0;max-width:none}}</style><h1>${title}</h1><p>From ${html(value.issuer)}\nBill to ${html(value.customer)}\nIssued ${html(value.issueDate)}\nDue ${html(value.dueDate)}\nCurrency ${html(currency)}</p><table><thead><tr><th>Description</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table><p>Subtotal ${money(totals.subtotalMinor)}\nTax (${value.taxBps / 100}%) ${money(totals.taxMinor)}\nTotal ${money(totals.totalMinor)}\nPaid ${money(totals.paidMinor)}\nBalance due ${money(totals.balanceMinor)}</p><p>${html(value.notes)}</p></html>`;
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
        <AmountField label="Unit price" currency={currency} value={item.unitMinor} onValue={(minor) => editLine(item.key, { unitMinor: minor ?? 0 })} />
      </div>
      <button className="btn-quiet" type="button" onClick={() => change({ ...value, items: value.items.filter((row) => row.key !== item.key) })}>Remove item</button>
    </fieldset>)}
    <button className="btn-secondary" type="button" disabled={value.items.length >= 50} onClick={() => change({ ...value, items: [...value.items, { key: crypto.randomUUID(), description: "", quantity: 1, unitMinor: 0 }] })}>Add item</button>
    <h3>Payments received</h3>
    {value.payments.map((payment, index) => <fieldset key={payment.key}><legend>Payment {index + 1}{payment.transactionId ? " · Linked deposit" : ""}</legend>
      <div className="workspace-grid">
        <Field label="Date received"><input type="date" disabled={Boolean(payment.transactionId || payment.processorReceipt)} min={value.issueDate} max={today} value={payment.date} onChange={(event) => editPayment(payment.key, { date: event.target.value })} /></Field>
        {payment.transactionId || payment.processorReceipt ? <p>Amount received <Money minor={payment.amountMinor} currency={currency} /></p>
          : <AmountField label="Amount received" currency={currency} value={payment.amountMinor} onValue={(minor) => editPayment(payment.key, { amountMinor: minor ?? 0 })} />}
        <Field label="Payment reference"><input value={payment.reference} maxLength={500} onChange={(event) => editPayment(payment.key, { reference: event.target.value })} /></Field>
      </div>
      {payment.processorReceipt && <p>Receipt {payment.processorReceipt.processor} · {s.user?.privacyMode ? "Hidden" : payment.processorReceipt.id}{" "}
        <button type="button" className="btn-quiet" onClick={() => editPayment(payment.key, { processorReceipt: undefined })}>Remove receipt link</button></p>}
      <button className="btn-quiet" type="button" onClick={() => change({ ...value, payments: value.payments.filter((row) => row.key !== payment.key) })}>Remove payment</button>
    </fieldset>)}
    <button className="btn-secondary" type="button" disabled={value.state !== "issued" || value.payments.length >= 100} onClick={() => change({ ...value, payments: [...value.payments, { key: crypto.randomUUID(), date: today, amountMinor: 0, reference: "" }] })}>Record payment</button>
    <Field label="Customer notes"><textarea maxLength={6000} value={value.notes} onChange={(event) => change({ ...value, notes: event.target.value })} /></Field>
    <p role="status"><strong>{totals.status}</strong> · Total <Money minor={totals.totalMinor} currency={currency} /> · Received <Money minor={totals.paidMinor} currency={currency} /> · Balance <Money minor={totals.balanceMinor} currency={currency} /></p>
    <button className="btn-secondary" type="button" disabled={!saved || value.state !== "issued" || !!s.user?.privacyMode} onClick={downloadInvoice}>Download printable invoice</button>
  </section>;
}

function InvoiceProcessorReceipts({ invoice, change }: { invoice: InvoiceRecord; change: (next: InvoiceRecord) => void }) {
  const session = useSession();
  const [csv, setCsv] = useState("");
  const [error, setError] = useState("");
  const [matches, setMatches] = useState<{ payment: Payment; receipt: NonNullable<Payment["processorReceipt"]> }[]>();
  if (session.offline || session.user?.privacyMode || !invoice.payments.length) return null;
  function preview() {
    setError(""); setMatches(undefined);
    try {
      const [headers, ...rows] = parseCsv(csv.trim());
      const normalized = headers?.map((value) => value.trim().toLowerCase().replace(/[ _-]/g, "")) ?? [];
      const names = ["processor", "receiptid", "invoice", "date", "currency", "amount", "status"];
      const indices = names.map((key) => normalized.indexOf(key));
      if (indices.some((index) => index < 0) || rows.length > 500) throw new Error("Use the seven template columns and no more than 500 receipts.");
      const currency = invoice.currency ?? session.currency;
      const candidates = rows.flatMap<{ payment: Payment; receipt: NonNullable<Payment["processorReceipt"]> }>((row) => {
        const [processor, id, number, date, code, amount, status] = indices.map((index) => row[index]?.trim() ?? "");
        if ((processor !== "stripe" && processor !== "paypal") || !/^[A-Za-z0-9_-]{4,150}$/.test(id) ||
          !["paid", "succeeded", "completed", "settled"].includes(status.toLowerCase()) || number.toUpperCase() !== invoice.number.toUpperCase() ||
          code.toUpperCase() !== currency || !/^\d+(\.\d+)?$/.test(amount)) return [];
        const eligible = invoice.payments.filter((payment) => !payment.processorReceipt && payment.date === date && payment.amountMinor === parseAmount(amount, currency));
        return eligible.length === 1 ? [{ payment: eligible[0], receipt: { processor, id } }] : [];
      });
      setMatches(candidates.filter((row, index) => !candidates.some((other, i) => i !== index && (other.payment.key === row.payment.key ||
        (other.receipt.id === row.receipt.id && other.receipt.processor === row.receipt.processor)))));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not review the processor receipts."); }
  }
  return <details className="card"><summary>Link processor receipts to recorded payments</summary>
    <p>Paste completed Stripe or PayPal receipts in the template format. The invoice, date, amount and currency must uniquely match an existing payment. Review current refunds in your processor account before attaching a receipt.</p>
    <Field label="Processor receipt CSV"><textarea maxLength={60000} value={csv}
      placeholder={"processor,receipt_id,invoice,date,currency,amount,status\nstripe,pi_example,INV-001,2026-11-21,USD,125.00,paid"}
      onChange={(event) => { setCsv(event.target.value); setMatches(undefined); }} /></Field>
    <button type="button" className="btn-secondary" disabled={!csv.trim()} onClick={preview}>Preview matching receipts</button>
    {error && <ErrorNote message={error} />}
    {matches && (matches.length ? <ul className="workspace-list">{matches.map(({ payment, receipt }) => <li key={payment.key}>
      <span>{receipt.processor} · {receipt.id} · {payment.date} · <Money minor={payment.amountMinor} currency={invoice.currency ?? session.currency} /></span>
      <button className="btn-secondary" type="button" onClick={() => change({ ...invoice, payments: invoice.payments.map((row) =>
        row.key === payment.key ? { ...row, processorReceipt: receipt } : row) })}>Attach receipt and review invoice</button>
    </li>)}</ul> : <p>No unique receipt matched a recorded payment.</p>)}
  </details>;
}

type Receivables = {
  mailConfigured: boolean;
  matches: { id: string; date: string; amountMinor: number; payee: string; reference: boolean }[];
  receiptMatches: { id: string; paymentKey: string; date: string; amountMinor: number; payee: string }[];
  sent: { recipient: string; status: string; accepted_at: string | null; created_at: string }[];
};
const deliveryLabels: Record<string, string> = {
  queued: "Queued", attempted: "Attempting delivery", accepted: "Accepted by mail provider", failed: "Acceptance unconfirmed", expired: "Expired",
};

function InvoiceReceivables({ record, invoice, change }: { record: SavedWorkspace; invoice: InvoiceRecord; change: (value: InvoiceRecord) => void }) {
  const session = useSession();
  const access = useAccess();
  const form = useFormError();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const pending = useRef<{ key: string; opId: string }>(undefined);
  const hidden = Boolean(session.user?.privacyMode || session.offline);
  const base = `/invoices/${record.id}`;
  const url = scoped(session.householdId, `${base}/receivables`, session.spaceId);
  const state = useLoad(() => hidden ? Promise.resolve(undefined) : api<Receivables>(url, { cache: "no-store" }),
    [url, hidden, session.tick, session.incomingRevision]);
  if (hidden) return null;
  const currency = invoice.currency ?? session.currency;
  return <>
    <section className="card"><h2>Match a posted deposit</h2>
      <p>Suggestions use an invoice reference or an exact balance match. Verify the payer, then add the linked payment and save the invoice.</p>
      {state.error && <ErrorNote message={state.error} onRetry={session.bump} />}
      {state.data && (state.data.matches.length ? <ul className="workspace-list">{state.data.matches.map((candidate) => <li key={candidate.id}>
        <span>{candidate.date} · {candidate.payee} · <Money minor={candidate.amountMinor} currency={currency} /> · {candidate.reference ? "Invoice reference found" : "Amount match"}</span>
        <button type="button" className="btn-secondary" disabled={!access.canWrite || invoice.payments.length >= 100} onClick={() => change({ ...invoice,
          payments: [...invoice.payments, { key: crypto.randomUUID(), date: candidate.date, amountMinor: candidate.amountMinor, reference: invoice.number, transactionId: candidate.id }],
        })}>Link as payment</button>
      </li>)}</ul> : <p>No unlinked deposit suggestions.</p>)}
      {state.data?.receiptMatches.filter((row) => invoice.payments.some((payment) => payment.key === row.paymentKey && !payment.transactionId)).map((row) =>
        <p key={row.paymentKey + ":" + row.id}>{row.date} · {row.payee} · <Money minor={row.amountMinor} currency={currency} />{" "}
          <button className="btn-secondary" type="button" disabled={!access.canWrite || invoice.payments.some((payment) => payment.transactionId === row.id)}
            onClick={() => change({ ...invoice, payments: invoice.payments.map((payment) => payment.key === row.paymentKey
              ? { ...payment, transactionId: row.id } : payment) })}>Attach deposit to recorded processor payment</button></p>)}
    </section>
    <StripeTracking record={record} invoice={invoice} />
    <section className="card"><h2>Email this invoice</h2>
      {state.data?.mailConfigured ? <form onSubmit={(event) => form.run(event, async () => {
        const element = event.currentTarget;
        const fields = new FormData(element);
        const request = { version: record.version, to: String(fields.get("recipient")).trim(), checkout: String(fields.get("checkout") ?? "").trim() || undefined,
          trackedCheckout: fields.get("tracked") === "on" ? true : undefined, consent: fields.get("consent") === "on" };
        const key = JSON.stringify(request);
        if (pending.current?.key !== key) pending.current = { key, opId: crypto.randomUUID() };
        setBusy(true); setNotice("");
        try {
          await api(scoped(session.householdId, `${base}/delivery`, session.spaceId), { method: "POST", body: JSON.stringify({ ...request, opId: pending.current.opId }) }, { queue: false });
          pending.current = undefined; element.reset(); setNotice("Invoice queued. Refresh delivery status to check mail provider acceptance."); session.bump();
        } finally { setBusy(false); }
      })}>
        <Field label="Customer email"><input name="recipient" type="email" maxLength={250} required /></Field>
        {invoiceTotals(invoice, todayISO()).balanceMinor > 0 && <>
          <Field label="Optional Stripe or PayPal checkout link"><input name="checkout" type="url" maxLength={1500} /></Field>
          <label><input name="tracked" type="checkbox" /> Use the saved monitored Stripe link instead</label>
        </>}
        <p>Check the payment link amount and currency in your provider account before sending.</p>
        <label><input name="consent" type="checkbox" required /> Send the saved invoice and any included checkout link to this recipient.</label>
        {form.error && <ErrorNote message={form.error} />}
        <p><button className="btn" disabled={busy || !access.canWrite}>Queue invoice email</button></p>
      </form> : state.data && <Notice>Provider needed. Configure the server’s email service to send invoices.</Notice>}
      {notice && <Notice>{notice}</Notice>}
      {state.data?.sent.length ? <><button className="btn-quiet" type="button" onClick={session.bump}>Refresh delivery status</button>
        <ul className="workspace-list">{state.data.sent.map((item, index) => <li key={`${item.created_at}:${item.recipient}:${index}`}>
          {item.recipient} · {new Date(item.accepted_at ?? item.created_at).toLocaleString()} · {deliveryLabels[item.status] ?? item.status}
        </li>)}</ul>
      </> : null}
    </section>
  </>;
}

type StripeMonitor = { webhookPath: string; checkoutUrl: string; live: boolean; ready: boolean; recorded: boolean; review: string | null };

function StripeTracking({ record, invoice }: { record: SavedWorkspace; invoice: InvoiceRecord }) {
  const session = useSession(), { canWrite } = useAccess(), form = useFormError();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const url = scoped(session.householdId, `/invoices/${record.id}/stripe`, session.spaceId);
  const state = useLoad(() => open ? api<{ tracking: StripeMonitor | null }>(url, { cache: "no-store" }) : Promise.resolve(undefined),
    [url, open, session.tick]);
  const tracking = state.data?.tracking;
  async function save(operation: object) {
    setBusy(true); form.setError("");
    try { await api(url, { method: "POST", body: JSON.stringify(operation) }, { queue: false }); session.bump(); }
    finally { setBusy(false); }
  }
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}><summary>Monitor Stripe Checkout</summary>
    {(state.error || form.error) && <ErrorNote message={state.error || form.error} />}
    {state.data && !tracking && invoiceTotals(invoice, todayISO()).balanceMinor > 0 && canWrite && <form onSubmit={(event) => form.run(event, async () => {
      const fields = new FormData(event.currentTarget);
      await save({ action: "prepare", checkout: fields.get("checkout"), version: record.version });
    })}>
      <Field label="Stripe Payment Link for this amount and currency"><input name="checkout" type="url" maxLength={1000} required /></Field>
      <button type="submit" className="btn-secondary" disabled={busy}>Prepare Stripe monitoring</button>
    </form>}
    {tracking && <>
      <p>In Stripe, subscribe this endpoint to Checkout Session completed, Checkout Session asynchronous payment succeeded, charge refunded, and charge dispute created.</p>
      <Field label="Webhook endpoint"><input value={new URL(tracking.webhookPath, window.location.origin).href} readOnly /></Field>
      {canWrite && <form onSubmit={(event) => form.run(event, async () => {
        const element = event.currentTarget;
        const fields = new FormData(element);
        await save({ action: "enable", signingSecret: fields.get("secret") });
        element.reset();
      })}>
        <Field label="Stripe webhook signing secret"><input name="secret" type="password" autoComplete="off" maxLength={206} required /></Field>
        <button type="submit" className="btn-secondary" disabled={busy}>{tracking.ready ? "Update signing secret" : "Enable monitoring"}</button>
      </form>}
      {tracking.ready && <Field label="Tracked checkout link to send to this customer"><input value={tracking.checkoutUrl} readOnly /></Field>}
      <p>{tracking.recorded ? "A verified Stripe payment was recorded." : tracking.live ? "Waiting for a matching payment." : "Waiting for a Stripe test event."}</p>
      {tracking.review && <Notice>{tracking.review}</Notice>}
      <button type="button" className="btn-quiet" disabled={busy} onClick={session.bump}>Refresh invoice and payment status</button>
      {canWrite && <button type="button" className="btn-quiet" disabled={busy} onClick={() => {
        if (!window.confirm("Disable this Stripe endpoint? Future payments and refunds will need manual review.")) return;
        void save({ action: "disable" }).catch((caught) => form.setError(caught instanceof Error ? caught.message : "Could not disable monitoring."));
      }}>Disable monitoring</button>}
    </>}
  </details>;
}
