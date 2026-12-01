import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays, formatMinor, type Transaction } from "@budgetcents/domain";
import { invoiceTotals, type InvoiceRecord } from "@budgetcents/domain/finance-expansion";
import { nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, type Actor, type Loaded } from "./finance.js";
import { mailConfigured, queueAccountMail } from "./providers/mail.js";
import { mountInvoiceStripe } from "./invoice-stripe.js";

const route = "/api/households/:hid/invoices/:id";
const checkout = z.string().max(1500).refine((value) => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash || url.search) return false;
    return (url.host === "buy.stripe.com" && /^\/[a-zA-Z0-9_]+$/.test(url.pathname)) ||
      (url.host === "www.paypal.com" && /^\/ncp\/payment\/[a-zA-Z0-9]+$/.test(url.pathname));
  } catch { return false; }
}, "Enter a standard hosted Stripe or PayPal payment link.");

function depositCandidates(loaded: Loaded, invoice: InvoiceRecord) {
  const currency = invoice.currency ?? loaded.member.currency;
  const accountIds = new Set(loaded.input.accounts.filter((account) => account.spaceId === loaded.spaceId && loaded.visibleAccountIds.has(account.id)).map((account) => account.id));
  return new Map(loaded.input.transactions.filter((txn) => txn.type === "income" && !txn.deleted && txn.bankStatus === "posted" &&
    !txn.counterAccountId && txn.amountMinor > 0 && txn.currency === currency && txn.date >= invoice.issueDate &&
    txn.date <= loaded.input.asOf && accountIds.has(txn.accountId)).map((txn) => [txn.id, txn]));
}

function referenceMatch(txn: Transaction, number: string) {
  const reference = number.trim().toUpperCase();
  if (reference.length < 4) return false;
  const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|[^A-Z0-9])${escaped}(?:$|[^A-Z0-9-])`);
  return [txn.payee, txn.originalDescription, txn.notes, txn.checkNumber].some((value) => value && pattern.test(value.toUpperCase()));
}

function paymentMatchesDeposit(payment: InvoiceRecord["payments"][number], txn: Transaction) {
  return txn.amountMinor === payment.amountMinor && (payment.processorReceipt
    ? txn.date >= payment.date && txn.date <= addDays(payment.date, 7) : txn.date === payment.date);
}

export async function saveInvoiceDepositLinks(db: Database, loaded: Loaded, hid: string, invoiceId: string, invoice: InvoiceRecord) {
  const linked = invoice.payments.filter((payment) => payment.transactionId);
  const ids = linked.map((payment) => payment.transactionId!);
  if (new Set(ids).size !== ids.length) throw new ApiError(400, "Link a posted deposit only once.");
  const candidates = depositCandidates(loaded, invoice);
  for (const payment of linked) {
    const txn = candidates.get(payment.transactionId!);
    if (!txn || !paymentMatchesDeposit(payment, txn)) throw new ApiError(409, "A linked deposit changed or is unavailable. Remove the link and review the payment.");
  }
  await db.query("DELETE FROM invoice_deposits WHERE invoice_id=$1 AND NOT (transaction_id=ANY($2::text[]))", [invoiceId, ids]);
  for (const transactionId of ids) {
    const [saved] = await db.query(`INSERT INTO invoice_deposits(invoice_id,transaction_id) VALUES($1,$2)
      ON CONFLICT(transaction_id) DO UPDATE SET invoice_id=EXCLUDED.invoice_id WHERE invoice_deposits.invoice_id=EXCLUDED.invoice_id RETURNING invoice_id`, [invoiceId, transactionId]);
    if (!saved) throw new ApiError(409, "A deposit is already linked to another invoice.");
  }
  const receipts = invoice.payments.flatMap((payment) => payment.processorReceipt ? [{ key: payment.key, ...payment.processorReceipt }] : []);
  if (new Set(receipts.map((receipt) => `${receipt.processor}:${receipt.id}`)).size !== receipts.length) throw new ApiError(409, "Attach each processor receipt to only one payment.");
  await db.query("DELETE FROM invoice_processor_receipts WHERE invoice_id=$1", [invoiceId]);
  for (const receipt of receipts) {
    const [assigned] = await db.query(`INSERT INTO invoice_processor_receipts(household_id,processor,receipt_id,invoice_id,payment_key)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(household_id,processor,receipt_id) DO NOTHING RETURNING invoice_id`,
    [hid, receipt.processor, receipt.id, invoiceId, receipt.key]);
    if (!assigned) throw new ApiError(409, "This processor receipt is already attached to another invoice.");
  }
}

export function mountInvoiceService(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  app.use(`${route}/*`, bodyLimit({ maxSize: 5000 }));
  async function read(c: Context, me: Actor, hid: string) {
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const [row] = await db.query<{ id: string; payload_json: string; version: number }>(
      "SELECT id,payload_json,version FROM planning_workspaces WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4 AND kind='invoice'",
      [c.req.param("id"), hid, loaded.spaceId, me.id],
    );
    if (!row) throw new ApiError(404, "Invoice unavailable.");
    return { row, invoice: JSON.parse(row.payload_json) as InvoiceRecord, loaded };
  }
  mountInvoiceStripe(app, db, actor, read);
  app.get(`${route}/receivables`, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid")!;
    const { row, invoice, loaded } = await read(c, me, hid);
    if (me.privacyMode) throw new ApiError(403, "Show amounts before reviewing receivables.");
    c.header("Cache-Control", "no-store");
    const sent = await db.query(`SELECT o.to_email AS recipient,o.transport_status AS status,o.accepted_at,d.created_at
      FROM invoice_deliveries d JOIN outbox o ON o.id=d.mail_id WHERE d.invoice_id=$1 ORDER BY d.created_at DESC LIMIT 25`, [row.id]);
    const candidates = depositCandidates(loaded, invoice);
    const deposits = await db.query<{ transaction_id: string }>("SELECT transaction_id FROM invoice_deposits WHERE transaction_id=ANY($1::text[])", [[...candidates.keys()]]);
    const used = new Set(deposits.map(({ transaction_id }) => transaction_id));
    const room = invoiceTotals(invoice, loaded.input.asOf).balanceMinor;
    const matches = invoice.state === "issued" ? [...candidates.values()].filter((txn) => !used.has(txn.id) && txn.amountMinor <= room &&
      (referenceMatch(txn, invoice.number) || txn.amountMinor === room)).sort((a, b) => Number(referenceMatch(b, invoice.number)) - Number(referenceMatch(a, invoice.number)) || b.date.localeCompare(a.date))
      .slice(0, 50).map((txn) => ({ id: txn.id, amountMinor: txn.amountMinor, date: txn.date, payee: txn.payee, reference: referenceMatch(txn, invoice.number) })) : [];
    const receiptMatches = invoice.payments.flatMap((payment) => {
      if (!payment.processorReceipt || payment.transactionId) return [];
      return [...candidates.values()].filter((txn) => !used.has(txn.id) && paymentMatchesDeposit(payment, txn)).slice(0, 10)
        .map(({ id, date, payee, amountMinor }) => ({ paymentKey: payment.key, id, date, payee, amountMinor }));
    }).slice(0, 50);
    return c.json({ mailConfigured: mailConfigured(), matches, receiptMatches, sent });
  });

  app.post(`${route}/delivery`, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid")!;
    const body = z.object({ version: z.number().int().positive(), opId: z.string().uuid(), to: z.string().trim().email().max(250),
      checkout: checkout.optional(), trackedCheckout: z.literal(true).optional(), consent: z.literal(true) })
      .refine((input) => !input.trackedCheckout || !input.checkout, "Choose one checkout link.").parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { row, invoice, loaded } = await read(c, me, hid);
      assertWrite(loaded.member);
      const [verified] = await db.query("SELECT id FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL", [me.id]);
      if (!verified || me.privacyMode) throw new ApiError(403, "Verify your account and show amounts before emailing an invoice.");
      const fingerprint = sha256(JSON.stringify(body));
      const [previous] = await db.query<{ fingerprint: string }>("SELECT fingerprint FROM invoice_deliveries WHERE invoice_id=$1 AND operation_id=$2", [row.id, body.opId]);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new ApiError(409, "That send request was already used for a different invoice email.");
        return { queued: true, duplicate: true };
      }
      if (row.version !== body.version || invoice.state !== "issued") throw new ApiError(409, "Reload the saved issued invoice before emailing it.");
      if (!mailConfigured()) throw new ApiError(503, "Provider needed. Configure the server’s mail service before sending an invoice.");
      const now = nowIso();
      const [recent] = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM outbox WHERE user_id=$1 AND created_at>=$2 AND subject LIKE 'Invoice %'", [me.id, new Date(Date.parse(now) - 86400000).toISOString()]);
      if (recent.count >= 20) throw new ApiError(429, "This account has reached its daily invoice email limit.");
      const totals = invoiceTotals(invoice, loaded.input.asOf);
      const [tracked] = body.trackedCheckout ? await db.query<{ checkout_url: string }>(`SELECT checkout_url FROM invoice_stripe_tracking
        WHERE invoice_id=$1 AND sealed_secret<>'' AND live=true AND payment_intent IS NULL`, [row.id]) : [];
      if (body.trackedCheckout && !tracked) throw new ApiError(409, "Enable a saved live Stripe checkout link before emailing it.");
      const payUrl = tracked?.checkout_url ?? body.checkout;
      if (payUrl && totals.balanceMinor <= 0) throw new ApiError(400, "Remove the payment link from a paid invoice.");
      const currency = invoice.currency ?? loaded.member.currency;
      const amount = (minor: number) => formatMinor(minor, currency);
      const lines = [
        `Invoice ${invoice.number} (${currency})`, `From ${invoice.issuer}`, `Bill to ${invoice.customer}`,
        `Issued ${invoice.issueDate}`, `Due ${invoice.dueDate}`, "",
        ...invoice.items.map((item) => `${item.description} × ${item.quantity} at ${amount(item.unitMinor)} = ${amount(item.unitMinor * item.quantity)}`), "",
        `Subtotal ${amount(totals.subtotalMinor)}`, `Tax ${amount(totals.taxMinor)}`, `Total ${amount(totals.totalMinor)}`,
        `Payments received ${amount(totals.paidMinor)}`, `Balance due ${amount(totals.balanceMinor)}`,
        ...(payUrl ? ["", `Pay online: ${payUrl}`] : []), "", invoice.notes,
      ];
      const mailId = await queueAccountMail(db, me.id, body.to, `Invoice ${invoice.number.replace(/[\r\n]/g, " ")}`, lines.join("\n"), now);
      await db.query("INSERT INTO invoice_deliveries(invoice_id,operation_id,mail_id,fingerprint,created_at) VALUES($1,$2,$3,$4,$5)",
        [row.id, body.opId, mailId, fingerprint, now]);
      return { queued: true, duplicate: false };
    }), 202);
  });
}
