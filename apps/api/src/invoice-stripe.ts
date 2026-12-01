import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { localDate } from "@budgetcents/domain";
import { invoiceTotals, type InvoiceRecord } from "@budgetcents/domain/finance-expansion";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, lockHousehold, type Actor, type Loaded } from "./finance.js";
import { openProviderSecret, sealProviderSecret } from "./providers/secrets.js";

const route = "/api/households/:hid/invoices/:id/stripe";
const receive = "/api/webhooks/invoice-stripe";
const hosted = z.string().max(1000).regex(/^https:\/\/buy\.stripe\.com\/[a-zA-Z0-9_]+$/);
const secret = z.string().regex(/^whsec_[A-Za-z0-9]{12,200}$/);
const eventSchema = z.object({ id: z.string().regex(/^evt_[A-Za-z0-9_]{1,130}$/), type: z.string(),
  livemode: z.boolean(), created: z.number().int().positive().max(4_102_444_800), data: z.object({ object: z.record(z.string(), z.unknown()) }) });
const paymentIntent = z.string().regex(/^pi_[A-Za-z0-9_]{1,145}$/);
const paid = z.object({ mode: z.literal("payment"), status: z.literal("complete"), payment_status: z.literal("paid"),
  client_reference_id: z.string(), payment_intent: paymentIntent, amount_total: z.number().int().positive().safe(),
  currency: z.string().regex(/^[a-z]{3}$/), created: z.number().int().positive() });
const blockPayment = new Set(["charge.refunded", "charge.dispute.created"]);

type Tracking = { invoice_id: string; hook_id: string; client_reference: string; sealed_secret: string; checkout_url: string; live: boolean;
  payment_intent: string | null; review_reason: string | null; updated_at: string };
type OwnedInvoice = { row: { id: string; version: number }; invoice: InvoiceRecord; loaded: Loaded };
const snapshot = (row: Tracking) => ({ webhookPath: `${receive}/${row.hook_id}`, checkoutUrl: row.checkout_url, live: row.live,
  ready: Boolean(row.sealed_secret), recorded: Boolean(row.payment_intent), review: row.review_reason, updatedAt: row.updated_at });

export function validStripeSignature(raw: string, header: string | undefined, key: string) {
  if (!header || header.length > 1200) return false;
  const parts = header.split(",").map((part) => part.trim());
  const timestamps = parts.filter((part) => /^t=\d{1,12}$/.test(part));
  if (timestamps.length !== 1) return false;
  const timestamp = Number(timestamps[0].slice(2));
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = createHmac("sha256", key).update(`${timestamp}.${raw}`).digest();
  return parts.some((part) => /^v1=[a-f0-9]{64}$/i.test(part) && timingSafeEqual(Buffer.from(part.slice(3), "hex"), expected));
}

export function mountInvoiceStripe(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>,
  read: (c: Context, me: Actor, hid: string) => Promise<OwnedInvoice>) {
  app.get(route, async (c) => {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show amounts before reviewing Stripe payments.");
    const { row } = await read(c, me, hid);
    const [tracking] = await db.query<Tracking>("SELECT * FROM invoice_stripe_tracking WHERE invoice_id=$1", [row.id]);
    c.header("Cache-Control", "no-store");
    return c.json({ tracking: tracking ? snapshot(tracking) : null });
  });
  app.post(route, async (c) => {
    const me = await actor(c), hid = c.req.param("hid")!;
    const request = z.discriminatedUnion("action", [z.object({ action: z.literal("prepare"), checkout: hosted, version: z.number().int().positive() }),
      z.object({ action: z.literal("enable"), signingSecret: secret }), z.object({ action: z.literal("disable") })]).parse(await c.req.json());
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { row, invoice, loaded } = await read(c, me, hid);
      assertWrite(loaded.member);
      const [verified] = await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL", [me.id]);
      if (!verified || me.privacyMode) throw new ApiError(403, "Verify your account and show amounts before configuring Stripe.");
      const [current] = await db.query<Tracking>("SELECT * FROM invoice_stripe_tracking WHERE invoice_id=$1", [row.id]);
      if (request.action === "disable") {
        await db.query("DELETE FROM invoice_stripe_tracking WHERE invoice_id=$1", [row.id]);
        return { tracking: null };
      }
      if (request.action === "prepare") {
        if (current) throw new ApiError(409, "Disable your existing endpoint before preparing another one.");
        if (row.version !== request.version || invoice.state !== "issued" || invoiceTotals(invoice, loaded.input.asOf).balanceMinor <= 0) {
          throw new ApiError(409, "Reload the saved issued invoice with a balance due.");
        }
        const hook = id(), client = `bhq_${id()}`, url = new URL(request.checkout);
        url.searchParams.set("client_reference_id", client);
        const [created] = await db.query<Tracking>(`INSERT INTO invoice_stripe_tracking(invoice_id,hook_id,client_reference,sealed_secret,checkout_url,live,updated_at)
          VALUES($1,$2,$3,'',$4,$5,$6) RETURNING *`, [row.id, hook, client, url.href, !url.pathname.startsWith("/test_"), nowIso()]);
        return { tracking: snapshot(created) };
      }
      if (!current) throw new ApiError(404, "Prepare the endpoint before entering the signing secret.");
      const [enabled] = await db.query<Tracking>("UPDATE invoice_stripe_tracking SET sealed_secret=$1,updated_at=$2 WHERE invoice_id=$3 RETURNING *",
        [sealProviderSecret(request.signingSecret, `invoice-stripe:${current.hook_id}`), nowIso(), row.id]);
      return { tracking: snapshot(enabled) };
    }));
  });
  app.post(`${receive}/:hook`, bodyLimit({ maxSize: 250000 }), async (c) => {
    const raw = await c.req.text();
    const hook = c.req.param("hook");
    const [tracking] = await db.query<Tracking & { household_id: string }>(`SELECT t.*, w.household_id FROM invoice_stripe_tracking t
      JOIN planning_workspaces w ON w.id=t.invoice_id WHERE t.hook_id=$1`, [hook]);
    if (!tracking?.sealed_secret || !validStripeSignature(raw, c.req.header("stripe-signature"), openProviderSecret(tracking.sealed_secret, `invoice-stripe:${hook}`))) {
      throw new ApiError(400, "Invalid Stripe webhook signature.");
    }
    let decoded: unknown;
    try { decoded = JSON.parse(raw); } catch { throw new ApiError(400, "Invalid Stripe webhook JSON."); }
    const event = eventSchema.parse(decoded);
    return c.json(await db.tx(async () => {
      const hid = tracking.household_id;
      await lockHousehold(db, hid);
      const [current] = await db.query<Tracking>("SELECT * FROM invoice_stripe_tracking WHERE hook_id=$1", [hook]);
      if (!current || current.sealed_secret !== tracking.sealed_secret || event.livemode !== current.live) return { received: true };
      const object = event.data.object;
      const payment = ["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type) ? paid.safeParse(object) : null;
      const intent = payment?.success && payment.data.client_reference_id === current.client_reference
        ? paymentIntent.safeParse(payment.data.payment_intent) : blockPayment.has(event.type) ? paymentIntent.safeParse(object.payment_intent) : undefined;
      if (!intent?.success) return { received: true };
      const intentId = intent.data, intentHash = sha256(intentId);
      if (current.payment_intent && intentId !== current.payment_intent) return { received: true };
      const [saved] = await db.query(`INSERT INTO invoice_stripe_events(hook_id,event_id,intent_hash,event_type,received_at)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING event_id`, [hook, event.id, intentHash, event.type, nowIso()]);
      if (!saved) return { received: true };
      if (blockPayment.has(event.type)) {
        if (current.payment_intent === intentId) await db.query("UPDATE invoice_stripe_tracking SET review_reason=$1,updated_at=$2 WHERE hook_id=$3",
          ["Stripe reported a refund or dispute. Review the payment and any posted cash before changing the invoice.", nowIso(), hook]);
        await db.query(`DELETE FROM invoice_stripe_events WHERE hook_id=$1 AND received_at<$2
          AND intent_hash<>$3`, [hook, new Date(Date.now()-90*86400000).toISOString(), current.payment_intent ? sha256(current.payment_intent) : ""]);
        return { received: true };
      }
      if (!payment?.success || current.payment_intent) return { received: true };
      if (!current.live) {
        await db.query("UPDATE invoice_stripe_tracking SET review_reason=$1,updated_at=$2 WHERE hook_id=$3", ["Stripe test payment received.", nowIso(), hook]);
        return { received: true };
      }
      const [priorRefund] = await db.query(`SELECT 1 FROM invoice_stripe_events WHERE hook_id=$1 AND intent_hash=$2
        AND event_type=ANY($3::text[]) LIMIT 1`, [hook, intentHash, [...blockPayment]]);
      const [workspace] = await db.query<{ id: string; payload_json: string; time_zone: string }>(
        `SELECT w.id,w.payload_json,h.time_zone FROM planning_workspaces w JOIN households h ON h.id=w.household_id
        JOIN memberships m ON m.household_id=w.household_id AND m.user_id=w.owner_user_id
        JOIN users u ON u.id=w.owner_user_id AND u.deleted_at IS NULL
        WHERE w.id=$1 AND w.kind='invoice' AND m.role=ANY($2::text[])`, [current.invoice_id, ["owner", "admin", "editor", "contributor"]]);
      if (!workspace) return { received: true };
      const invoice = JSON.parse(workspace.payload_json) as InvoiceRecord;
      const today = localDate(workspace.time_zone), day = localDate(workspace.time_zone, new Date(event.created * 1000));
      const totals = invoiceTotals(invoice, today);
      const [claimed] = await db.query("SELECT 1 FROM invoice_processor_receipts WHERE household_id=$1 AND processor='stripe' AND receipt_id=$2", [hid, intentId]);
      const canRecord = !claimed && !priorRefund && invoice.state === "issued" && invoice.currency === payment.data.currency.toUpperCase() &&
        payment.data.amount_total === totals.balanceMinor && day >= invoice.issueDate && day <= today && invoice.payments.length < 100;
      if (!canRecord) {
        await db.query("UPDATE invoice_stripe_tracking SET review_reason=$1,updated_at=$2 WHERE hook_id=$3",
          ["The payment needs review because the receipt, amount, currency, date or invoice balance did not match.", nowIso(), hook]);
        return { received: true };
      }
      const [receipt] = await db.query(`INSERT INTO invoice_processor_receipts(household_id,processor,receipt_id,invoice_id,payment_key)
        VALUES($1,'stripe',$2,$3,$2) ON CONFLICT DO NOTHING RETURNING invoice_id`, [hid, intentId, workspace.id]);
      if (!receipt) return { received: true };
      invoice.payments.push({ key: intentId, date: day, amountMinor: payment.data.amount_total, reference: "Verified Stripe Checkout",
        processorReceipt: { processor: "stripe", id: intentId } });
      await db.query("UPDATE planning_workspaces SET payload_json=$1,version=version+1,updated_at=$2 WHERE id=$3",
        [JSON.stringify(invoice), nowIso(), workspace.id]);
      await db.query("UPDATE invoice_stripe_tracking SET payment_intent=$1,review_reason=NULL,updated_at=$2 WHERE hook_id=$3", [intentId, nowIso(), hook]);
      return { received: true };
    }));
  });
}
