import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays, isIsoDate, localDate } from "@budgetcents/domain";
import { serviceContactUrl, type ServiceSavings } from "@budgetcents/domain/service-savings";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { mailConfigured, queueAccountMail } from "./providers/mail.js";

const own = "/api/households/:hid/service-contacts/:case";
const publicPath = "/api/public/service-reply";
const token = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const date = z.string().refine(isIsoDate);
const money = z.number().int().nonnegative().max(1e10);
const quote = z.object({ provider: z.string().trim().min(1).max(150), link: z.string().max(1500).refine(serviceContactUrl),
  monthlyMinor: money, introductoryMinor: money, introductoryMonths: z.number().int().min(0).max(60),
  upfrontMinor: money, exitMinor: money, expires: date,
  available: z.literal(true) });
const feedback = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("cannot-help"), evidence: z.string().trim().min(1).max(400) }),
  z.object({ outcome: z.literal("canceled"), effectiveDate: date, evidence: z.string().trim().min(1).max(400) }),
  z.object({ outcome: z.literal("offer"), quote, evidence: z.string().trim().min(1).max(400) }),
]);

type Contact = { id: string; case_id: string; household_id: string; space_id: string; owner_user_id: string; provider: string;
  intent: ServiceSavings["intent"]; currency: string; message: string; account_reference: string; sent_at: string; expires_at: string;
  canceled_at: string | null; answered_at: string | null; response_json: string | null; status: string; member_role: string | null };

const standard = {
  cancel: "Please cancel the service associated with this request. Confirm the effective date and provide a confirmation reference.",
  negotiate: "Please provide an available lower rate with fees, promotion length and eligibility. The customer will review the offer before any change.",
  switch: "Please confirm that a plan is available for the customer's service location and provide an offer with all applicable monthly and upfront charges.",
};

function appOrigin() {
  try {
    const url = new URL(process.env.BUDGETCENTS_PUBLIC_URL ?? "");
    if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) return url.origin;
  } catch { /* An unset origin disables email delivery. */ }
  return null;
}

export function mountServiceContacts(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void) {
  app.use(own, bodyLimit({ maxSize: 5500 }));
  app.use(publicPath, bodyLimit({ maxSize: 5500 }));
  async function owned(c: Context) {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show amounts to review provider correspondence.");
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const [row] = await db.query<{ id: string; version: number; payload_json: string }>(`SELECT id,version,payload_json FROM planning_workspaces
      WHERE id=$1 AND household_id=$2 AND space_id=$3 AND owner_user_id=$4 AND kind='service-savings'`,
      [c.req.param("case"), hid, loaded.spaceId, me.id]);
    if (!row) throw new ApiError(404, "Provider request unavailable.");
    c.header("Cache-Control", "no-store");
    return { me, hid, loaded, row, value: JSON.parse(row.payload_json) as ServiceSavings };
  }

  app.get(own, async (c) => {
    const { row } = await owned(c);
    const history = await db.query<{ id: string; provider: string; recipient: string; sent_at: string; expires_at: string; canceled_at: string | null;
      answered_at: string | null; response_json: string | null; transport_status: string }>(`SELECT s.id,s.provider,s.recipient,s.sent_at,s.expires_at,
      s.canceled_at,s.answered_at,s.response_json,o.transport_status FROM service_contact_requests s JOIN outbox o ON o.id=s.mail_id
      WHERE s.case_id=$1 ORDER BY sent_at DESC LIMIT 50`, [row.id]);
    return c.json({ configured: Boolean(appOrigin()) && mailConfigured(), history: history.map(({ response_json, ...item }) =>
      ({ ...item, response: response_json ? feedback.parse(JSON.parse(response_json)) : null })) });
  });

  app.post(own, async (c) => {
    const input = z.discriminatedUnion("action", [
      z.object({ action: z.literal("send"), opId: z.string().uuid(), version: z.number().int().positive(), recipient: z.string().trim().email().max(250),
        provider: z.string().trim().min(1).max(150), accountReference: z.string().trim().max(80),
        note: z.string().trim().max(700), consent: z.literal(true) }),
      z.object({ action: z.literal("withdraw"), requestId: z.string().uuid() }),
    ]).parse(await c.req.json());
    const me = await actor(c), hid = c.req.param("hid")!;
    limit(`service-contacts:${me.id}`, 16);
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { loaded, row, value } = await owned(c);
      assertWrite(loaded.member);
      if (input.action === "withdraw") {
        const [withdrawn] = await db.query<Pick<Contact, "id"> & { mail_id: string }>(`UPDATE service_contact_requests SET canceled_at=$1
          WHERE id=$2 AND case_id=$3 AND answered_at IS NULL AND canceled_at IS NULL RETURNING id,mail_id`, [nowIso(), input.requestId, row.id]);
        if (!withdrawn) throw new ApiError(409, "This request was answered or already withdrawn.");
        await db.query("UPDATE outbox SET transport_status='expired' WHERE id=$1 AND transport_status='queued'", [withdrawn.mail_id]);
        return { withdrawn: true };
      }
      const operationHash = sha256(JSON.stringify(input));
      const [previous] = await db.query<{ id: string; operation_hash: string }>("SELECT id,operation_hash FROM service_contact_requests WHERE case_id=$1 AND operation_id=$2", [row.id, input.opId]);
      if (previous) {
        if (previous.operation_hash !== operationHash) throw new ApiError(409, "Reload the request before sending changed details.");
        return { queued: true, requestId: previous.id, duplicate: true };
      }
      if (row.version !== input.version) throw new ApiError(409, "Save and reload the case before sending.");
      if (["confirmed", "declined"].includes(value.activity.at(-1)?.status ?? "")) throw new ApiError(409, "Open a new case for a finished request.");
      if (value.intent !== "switch" && (!value.supportEmail || value.supportEmail.toLowerCase() !== input.recipient.toLowerCase() || value.provider !== input.provider)) {
        throw new ApiError(400, "Use the saved provider name and official support email in this case.");
      }
      const [verified] = await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL", [me.id]);
      if (!verified) throw new ApiError(403, "Verify your own email before contacting a provider.");
      const origin = appOrigin();
      if (!origin || !mailConfigured()) throw new ApiError(503, "Configure an HTTPS app URL and email delivery before contacting providers.");
      const sentAt = nowIso();
      const [count] = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM service_contact_requests s JOIN planning_workspaces w ON w.id=s.case_id
        WHERE w.owner_user_id=$1 AND s.sent_at>=$2`, [me.id, new Date(Date.parse(sentAt) - 86400000).toISOString()]);
      if (count.count >= 12) throw new ApiError(429, "This account has reached its daily provider email limit.");
      const accessToken = randomBytes(32).toString("base64url"), requestId = id();
      const message = [standard[value.intent], input.note].filter(Boolean).join("\n\n");
      const body = [`Request for ${input.provider}`, message, input.accountReference ? `Account reference supplied by customer: ${input.accountReference}` : "",
        "Use this private link to respond within 14 days.", `${origin}/service-reply#${accessToken}`].filter(Boolean).join("\n\n");
      const mail = await queueAccountMail(db, me.id, input.recipient, "Budget HQ Pro service request", body, sentAt);
      await db.query(`INSERT INTO service_contact_requests(id,case_id,operation_id,operation_hash,token_hash,recipient,provider,intent,currency,message,account_reference,mail_id,sent_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [requestId, row.id, input.opId, operationHash, sha256(accessToken), input.recipient, input.provider, value.intent, value.currency,
        message, input.accountReference, mail, sentAt, new Date(Date.parse(sentAt) + 14 * 86400000).toISOString()]);
      return { queued: true, requestId, duplicate: false };
    }));
  });

  async function requestByHash(hash: string) {
    const [row] = await db.query<Contact>(`SELECT s.*,w.household_id,w.space_id,w.owner_user_id,o.transport_status AS status,m.role AS member_role
      FROM service_contact_requests s JOIN planning_workspaces w ON w.id=s.case_id JOIN outbox o ON o.id=s.mail_id
      JOIN users u ON u.id=w.owner_user_id AND u.deleted_at IS NULL
      LEFT JOIN memberships m ON m.household_id=w.household_id AND m.user_id=w.owner_user_id WHERE s.token_hash=$1`, [hash]);
    if (!row || row.canceled_at || row.expires_at <= nowIso() || row.status !== "accepted" ||
      !["owner", "admin", "editor", "contributor"].includes(row.member_role ?? "")) throw new ApiError(404, "This request link is unavailable.");
    return row;
  }

  app.post(publicPath, async (c) => {
    const body = z.object({ token, response: feedback.optional() }).parse(await c.req.json());
    const hash = sha256(body.token);
    limit(`service-reply:${hash}`, 15);
    c.header("Cache-Control", "no-store");
    const item = await requestByHash(hash);
    if (!body.response) return c.json({ provider: item.provider, intent: item.intent, currency: item.currency,
      request: item.message, reference: item.account_reference, answered: Boolean(item.answered_at) });
    return c.json(await db.tx(async () => {
      await lockHousehold(db, item.household_id);
      const current = await requestByHash(hash);
      if (current.answered_at) throw new ApiError(409, "A response was already recorded.");
      const response = body.response!;
      if ((current.intent === "cancel" && response.outcome === "offer") || (current.intent !== "cancel" && response.outcome === "canceled")) {
        throw new ApiError(400, "Choose an outcome for this request type.");
      }
      const today = localDate("America/Chicago");
      if (response.outcome === "offer" && (response.quote.expires < today || response.quote.expires > addDays(today, 366))) {
        throw new ApiError(400, "Enter an offer expiry between today and one year from today.");
      }
      if (response.outcome === "canceled" && (response.effectiveDate < current.sent_at.slice(0, 10) ||
        response.effectiveDate > addDays(today, 366))) throw new ApiError(400, "Enter a valid effective date for this request.");
      await db.query("UPDATE service_contact_requests SET response_json=$1,answered_at=$2 WHERE id=$3", [JSON.stringify(response), nowIso(), current.id]);
      return { answered: true };
    }));
  });
}
