import type { Context, Hono } from "hono";
import { z } from "zod";
import { addDays, isIsoDate, minorFactor, multiplyDecimalByMinor } from "@budgetcents/domain";
import { id, nowIso, sha256 } from "../crypto.js";
import type { Database } from "../db.js";
import { ApiError, assertWrite, lockHousehold, requireMember, type Actor } from "../finance.js";
import { openProviderSecret, providerKey, sealProviderSecret } from "./secrets.js";
import { mountPlaidSync, type SyncInsert } from "./plaid-sync.js";

const base = "/api/households/:hid/providers/plaid";
const product = z.enum(["transactions", "liabilities", "investments"]);
const environment = z.enum(["sandbox", "production"]);
type Product = z.infer<typeof product>;
type Env = z.infer<typeof environment>;
type Ticket = { id: string; user_id: string; household_id: string; product: Product; env: Env; secret: string; expires_at: string; claim_id: string | null; connection_id: string | null };
type Connection = { id: string; household_id: string; user_id: string; product: Product; env: Env; secret: string };
const secretContext = (row: { id: string; household_id: string; user_id: string }) => `plaid:${row.household_id}:${row.user_id}:${row.id}`;
const plaidToken = z.string().min(10).max(500);
const date = z.string().refine(isIsoDate);
const currency = z.string().regex(/^[A-Z]{3}$/);
const units = (amount: number, code: string) => multiplyDecimalByMinor(amount.toFixed(8), minorFactor(code));
const account = z.object({ account_id: z.string(), name: z.string().max(200), type: z.string(), mask: z.string().max(4).nullish(),
  balances: z.object({ iso_currency_code: currency.nullish() }) });
const item = z.object({ public_token: plaidToken, institution: z.object({ name: z.string().max(150) }).nullish() });
const sessions = z.object({ link_sessions: z.array(z.object({
  results: z.object({ item_add_results: z.array(item).nullish() }).nullish(),
  on_success: z.object({ public_token: plaidToken, metadata: z.object({ institution: z.object({ name: z.string().max(150) }).nullish() }).optional() }).nullish(),
})).nullish() });
const amount = z.number().finite().min(-1e11).max(1e11);
const liability = z.object({ account_id: z.string(), last_statement_balance: amount.nullish(), last_statement_issue_date: date.nullish(),
  minimum_payment_amount: amount.nullish(), next_monthly_payment: amount.nullish(), next_payment_due_date: date.nullish() });
const brokeragePosition = z.object({ account_id: z.string(), security_id: z.string(), quantity: amount.nullish(), cost_basis: amount.nullish(),
  institution_value: amount.nullish(), institution_price: amount.nullish(), institution_price_as_of: date.nullish(), iso_currency_code: currency.nullish() });
const security = z.object({ security_id: z.string(), ticker_symbol: z.string().max(30).nullish(), name: z.string().max(200).nullish(), type: z.string().max(60).nullish(), is_cash_equivalent: z.boolean().nullish() });
const trade = z.object({ account_id: z.string(), investment_transaction_id: z.string(), security_id: z.string().nullish(), date,
  type: z.string().max(60).nullish(), subtype: z.string().max(60).nullish(), amount: amount.nullish(), quantity: amount.nullish(), fees: amount.nullish(),
  cancel_transaction_id: z.string().nullish(), iso_currency_code: currency.nullish() });

function config() {
  const env = environment.safeParse(process.env.PLAID_ENV ?? "sandbox");
  const client = process.env.PLAID_CLIENT_ID?.trim();
  const secret = process.env.PLAID_SECRET?.trim();
  return env.success && client && secret && /^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? "") ? { env: env.data, client, secret } : null;
}
async function requestPlaid<T>(env: Env, endpoint: string, data: Record<string, unknown>, schema: z.ZodType<T>, request: typeof fetch) {
  const credentials = config();
  if (!credentials || credentials.env !== env) throw new ApiError(503, "Provider needed. Configure Plaid credentials and the matching environment.");
  const response = await request(`https://${env}.plaid.com${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json", "PLAID-CLIENT-ID": credentials.client, "PLAID-SECRET": credentials.secret },
    body: JSON.stringify(data), redirect: "error", signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  const json = await response?.json().catch(() => null);
  if (!response?.ok) {
    if (json?.error_code === "ITEM_LOGIN_REQUIRED") throw new ApiError(409, "Plaid requires reauthorization. Disconnect and link the institution again.");
    if (json?.error_code === "PRODUCT_NOT_READY") throw new ApiError(409, "The institution is still preparing data. Refresh again shortly.");
    throw new ApiError(response?.status === 429 ? 429 : 502, "Plaid did not complete this request. Check institution coverage and product access.");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ApiError(502, "Plaid returned data this connection cannot read.");
  return parsed.data;
}

export function mountPlaidRoutes(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void, request: typeof fetch = (...args) => fetch(...args), prepare?:SyncInsert) {
  async function getConnection(hid: string, uid: string, linkId: string) {
    await requireMember(db, uid, hid);
    const [row] = await db.query<Connection>("SELECT * FROM plaid_connections WHERE id=$1 AND household_id=$2 AND user_id=$3 AND revoked_at IS NULL", [linkId, hid, uid]);
    if (!row) throw new ApiError(404, "Plaid connection unavailable.");
    return row;
  }
  const access = (row: Connection) => ({ access_token: openProviderSecret(row.secret, secretContext(row)) });
  const sync=prepare?mountPlaidSync(app,db,actor,{
    connection:getConnection,prepare,
    async accounts(link){const row=await getConnection(link.household_id,link.user_id,link.id);const result=await requestPlaid(row.env,"/accounts/get",access(row),z.object({accounts:z.array(account)}),request);return result.accounts.map(a=>({id:a.account_id,type:a.type}));},
    async page(link,externalId,start,end,offset){
      const row=await getConnection(link.household_id,link.user_id,link.id);
      const transaction=z.object({transaction_id:z.string(),account_id:z.string(),date,name:z.string().max(500),amount,pending:z.boolean(),iso_currency_code:currency.nullish(),merchant_name:z.string().nullish(),original_description:z.string().nullish(),personal_finance_category:z.object({detailed:z.string(),confidence_level:z.string().nullish()}).nullish()});
      const result=await requestPlaid(row.env,"/transactions/get",{...access(row),start_date:start,end_date:end,options:{count:500,offset,account_ids:[externalId],include_original_description:true}},z.object({accounts:z.array(account),transactions:z.array(transaction).max(500),total_transactions:z.number().int().nonnegative()}),request);
      const source=result.accounts.find(a=>a.account_id===externalId);
      if(!source||result.transactions.some(t=>t.account_id!==externalId))throw new ApiError(400,"The selected Plaid account is unavailable.");
      return {source:{currency:source.balances.iso_currency_code??null,type:source.type},total:result.total_transactions,rows:result.transactions.map(t=>({id:"plaid:"+sha256(row.id+":"+t.transaction_id),date:t.date,payee:t.merchant_name?.trim().slice(0,500)||t.name,originalDescription:t.original_description?.trim().slice(0,1000)||t.name,amountMinor:t.iso_currency_code? -units(t.amount,t.iso_currency_code):0,currency:t.iso_currency_code??null,pending:t.pending,bankCategory:t.personal_finance_category&&["VERY_HIGH","HIGH"].includes(t.personal_finance_category.confidence_level??"")?t.personal_finance_category.detailed:undefined}))};
    }
  }):null;
  app.get(base, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    await requireMember(db, me.id, hid);
    c.header("Cache-Control", "no-store");
    const connections = await db.query("SELECT c.id,c.product,c.env,c.institution,c.created_at,d.last_success_at AS discovery_success,d.last_error AS discovery_error FROM plaid_connections c LEFT JOIN plaid_sync_discovery d ON d.connection_id=c.id WHERE c.household_id=$1 AND c.user_id=$2 AND c.revoked_at IS NULL ORDER BY c.created_at DESC", [hid, me.id]);
    return c.json({ configured: !!config(), env: config()?.env ?? null, connections, syncTargets:sync?await sync.list(me.id,hid):[] });
  });
  app.post(`${base}/start`, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    assertWrite(await requireMember(db, me.id, hid));
    const body = z.object({ product, consent: z.literal(true) }).parse(await c.req.json());
    const credentials = config();
    if (!credentials) throw new ApiError(503, "Provider needed. Configure Plaid and the provider encryption key.");
    providerKey();
    limit(`plaid-start:${me.id}`, 6);
    const redirect = process.env.PLAID_REDIRECT_URI?.trim();
    if (redirect && (!URL.canParse(redirect) || new URL(redirect).protocol !== "https:")) throw new ApiError(503, "Configure a registered HTTPS Plaid redirect URL.");
    const result = await requestPlaid(credentials.env, "/link/token/create", { client_name: "Budget HQ Pro", language: "en", country_codes: ["US"],
      user: { client_user_id: sha256(`${hid}:${me.id}`) }, products: [body.product], hosted_link: {},
      ...(redirect ? { redirect_uri: redirect } : {}),
      ...(body.product === "transactions" ? { transactions: { days_requested: 90 } } : {}),
    }, z.object({ hosted_link_url: z.url(), link_token: plaidToken, expiration: z.iso.datetime({ offset: true }) }), request);
    const url = new URL(result.hosted_link_url);
    if (url.protocol !== "https:" || url.hostname !== "secure.plaid.com" || url.username || url.password || url.port) throw new ApiError(502, "Unexpected Plaid hosted link.");
    const ticket = { id: id(), household_id: hid, user_id: me.id };
    await db.tx(async () => {
      await lockHousehold(db, hid);
      assertWrite(await requireMember(db, me.id, hid));
      await db.query("DELETE FROM plaid_link_tickets WHERE household_id=$1 AND user_id=$2 AND expires_at<=$3", [hid, me.id, nowIso()]);
      await db.query("INSERT INTO plaid_link_tickets(id,household_id,user_id,secret,product,env,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [ticket.id, hid, me.id, sealProviderSecret(result.link_token, secretContext(ticket)), body.product, credentials.env, new Date(result.expiration).toISOString()]);
    });
    c.header("Cache-Control", "no-store");
    return c.json({ ticket: ticket.id, hostedUrl: url.href });
  });
  app.post(`${base}/finish`, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    assertWrite(await requireMember(db, me.id, hid));
    const { ticket } = z.object({ ticket: z.string().min(1).max(180) }).parse(await c.req.json());
    limit(`plaid-finish:${me.id}`, 12);
    const [row] = await db.query<Ticket>("SELECT * FROM plaid_link_tickets WHERE id=$1 AND household_id=$2 AND user_id=$3 AND expires_at>$4", [ticket, hid, me.id, nowIso()]);
    if (!row) throw new ApiError(404, "This link session is unavailable or expired.");
    if (row.connection_id) return c.json({ id: row.connection_id });
    const result = await requestPlaid(row.env, "/link/token/get", { link_token: openProviderSecret(row.secret, secretContext(row)) }, sessions, request);
    const matched = new Map<string, string>();
    for (const session of result.link_sessions ?? []) {
      for (const entry of session.results?.item_add_results ?? []) matched.set(entry.public_token, entry.institution?.name ?? "Plaid institution");
      if (session.on_success && !matched.has(session.on_success.public_token)) matched.set(session.on_success.public_token, session.on_success.metadata?.institution?.name ?? "Plaid institution");
    }
    const [choice] = matched;
    if (!choice) throw new ApiError(409, "Complete institution authorization in the hosted link before returning.");
    if (matched.size !== 1) throw new ApiError(409, "Restart the link and authorize one institution at a time.");
    const claim = id();
    const claimed = await db.query("UPDATE plaid_link_tickets SET claim_id=$1 WHERE id=$2 AND claim_id IS NULL AND connection_id IS NULL RETURNING id", [claim, row.id]);
    if (!claimed.length) throw new ApiError(409, "This connection is already being finalized. Refresh your connections shortly.");
    let token: { access_token: string; item_id: string } | undefined;
    try {
      token = await requestPlaid(row.env, "/item/public_token/exchange", { public_token: choice[0] }, z.object({ access_token: plaidToken, item_id: plaidToken }), request);
      const itemHash = sha256(`${row.env}:${token.item_id}`);
      const accessToken = token.access_token;
      const connectionId = await db.tx(async () => {
        await lockHousehold(db, hid);
        assertWrite(await requireMember(db, me.id, hid));
        const [existing] = await db.query<{ id: string; revoked_at: string | null }>("SELECT id,revoked_at FROM plaid_connections WHERE household_id=$1 AND user_id=$2 AND item_hash=$3", [hid, me.id, itemHash]);
        const connection = { id: existing?.id ?? id(), household_id: hid, user_id: me.id };
        if (!existing || existing.revoked_at) {
          const sealed = sealProviderSecret(accessToken, secretContext(connection));
          await db.query(`INSERT INTO plaid_connections(id,household_id,user_id,secret,product,env,institution,item_hash,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO UPDATE SET secret=EXCLUDED.secret,product=EXCLUDED.product,
            institution=EXCLUDED.institution,revoked_at=NULL,created_at=EXCLUDED.created_at`, [connection.id, hid, me.id, sealed, row.product, row.env, choice[1], itemHash, nowIso()]);
        }
        await db.query("UPDATE plaid_link_tickets SET secret='',connection_id=$1 WHERE id=$2 AND claim_id=$3", [connection.id, row.id, claim]);
        return connection.id;
      });
      return c.json({ id: connectionId });
    } catch (caught) {
      if (!token) await db.query("UPDATE plaid_link_tickets SET claim_id=NULL WHERE id=$1 AND claim_id=$2", [row.id, claim]);
      throw caught;
    }
  });
  app.post(`${base}/:id/refresh`, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    const row = await getConnection(hid, me.id, c.req.param("id"));
    limit(`plaid-refresh:${me.id}`, 8);
    c.header("Cache-Control", "no-store");
    const observedAt = nowIso();
    if (row.product === "investments") {
      const body = z.object({ offset: z.number().int().nonnegative().max(10000).default(0), start: date.optional(), end: date.optional() }).parse(await c.req.json().catch(() => ({})));
      const end = body.end ?? observedAt.slice(0, 10), start = body.start ?? addDays(end, -89);
      if (end > observedAt.slice(0, 10) || start > end || start < addDays(end, -89)) throw new ApiError(400, "Choose a history range of up to 90 days through today.");
      const holdings = body.offset ? null : await requestPlaid(row.env, "/investments/holdings/get", access(row),
        z.object({ accounts: z.array(account), securities: z.array(security), holdings: z.array(brokeragePosition) }), request);
      const activity = await requestPlaid(row.env, "/investments/transactions/get", { ...access(row), start_date: start, end_date: end, options: { count: 100, offset: body.offset } },
        z.object({ accounts: z.array(account), securities: z.array(security), investment_transactions: z.array(trade).max(100), total_investment_transactions: z.number().int().nonnegative() }), request);
      const holdingSecurities = new Map(holdings?.securities.map((security) => [security.security_id, security]));
      const activitySecurities = new Map(activity.securities.map((security) => [security.security_id, security]));
      const positions = (holdings?.holdings ?? []).map((entry) => {
        const security = holdingSecurities.get(entry.security_id);
        return { accountId: entry.account_id, symbol: security?.ticker_symbol ?? null, name: security?.name ?? "Security",
          assetClass: security?.type ?? "unclassified", cashEquivalent: security?.is_cash_equivalent ?? false, quantity: entry.quantity ?? null,
          basisMinor: entry.iso_currency_code && entry.cost_basis != null ? units(entry.cost_basis, entry.iso_currency_code) : null,
          priceMinor: entry.iso_currency_code && entry.institution_price != null ? units(entry.institution_price, entry.iso_currency_code) : null,
          valueMinor: entry.iso_currency_code && entry.institution_value != null ? units(entry.institution_value, entry.iso_currency_code) : null,
          pricedOn: entry.institution_price_as_of ?? null, currency: entry.iso_currency_code ?? null };
      });
      const cancelled = new Set(activity.investment_transactions.flatMap((entry) => entry.cancel_transaction_id ?? []));
      const trades = activity.investment_transactions.map((entry) => {
        const code = entry.iso_currency_code ?? null;
        const holdingSecurity = entry.security_id ? holdingSecurities.get(entry.security_id) : undefined;
        const activitySecurity = entry.security_id ? activitySecurities.get(entry.security_id) : undefined;
        const kind = entry.type ?? "";
        const correction = Boolean(entry.cancel_transaction_id) || kind === "cancel" || cancelled.has(entry.investment_transaction_id);
        return { accountId: entry.account_id, id: `plaid:${sha256(`${row.id}:${entry.investment_transaction_id}`)}`,
          date: entry.date, symbol: activitySecurity?.ticker_symbol ?? holdingSecurity?.ticker_symbol ?? null,
          assetClass: activitySecurity?.type ?? holdingSecurity?.type ?? null,
          cashEquivalent: activitySecurity?.is_cash_equivalent ?? holdingSecurity?.is_cash_equivalent ?? false,
          kind, subtype: entry.subtype ?? "", quantity: entry.quantity ?? null,
          amountMinor: code && entry.amount != null ? units(entry.amount, code) : null,
          feeMinor: code && entry.fees != null ? units(entry.fees, code) : null, currency: code, correction };
      });
      await getConnection(hid, me.id, row.id);
      return c.json({ observedAt, start, end, nextOffset: body.offset + 100 < activity.total_investment_transactions ? body.offset + 100 : null,
        accounts: (holdings?.accounts ?? activity.accounts).map(({ account_id, name, mask }) => ({ id: account_id, name, mask: mask ?? null })), positions, trades });
    }
    if (row.product === "liabilities") {
      const result = await requestPlaid(row.env, "/liabilities/get", access(row), z.object({ accounts: z.array(account), liabilities: z.object({
        credit: z.array(liability).nullish(), mortgage: z.array(liability).nullish(), student: z.array(liability).nullish(),
      }) }), request);
      await getConnection(hid, me.id, row.id);
      return c.json({ observedAt, liabilities: [...(result.liabilities.credit ?? []), ...(result.liabilities.mortgage ?? []), ...(result.liabilities.student ?? [])].flatMap((due) => {
        const entry = result.accounts.find((item) => item.account_id === due.account_id);
        if (!entry) return [];
        const code = entry.balances.iso_currency_code ?? null;
        return [{ name: entry.name, mask: entry.mask ?? null, currency: code, statementDate: due.last_statement_issue_date ?? null,
          statementMinor: code && due.last_statement_balance != null ? units(due.last_statement_balance, code) : null,
          minimumMinor: code && due.minimum_payment_amount != null ? units(due.minimum_payment_amount, code) : null,
          scheduledMinor: code && due.next_monthly_payment != null ? units(due.next_monthly_payment, code) : null,
          dueDate: due.next_payment_due_date ?? null }];
      }) });
    }
    const body = z.object({
      offset: z.number().int().nonnegative().max(10000).default(0),
      start: date.optional(),
      end: date.optional(),
      accountId: z.string().min(1).max(256).optional(),
    }).parse(await c.req.json().catch(() => ({})));
    const end = body.end ?? observedAt.slice(0, 10), start = body.start ?? addDays(end, -89);
    if (end > observedAt.slice(0, 10) || start > end || start < addDays(end, -89)) throw new ApiError(400, "Choose a history range of up to 90 days through today.");
    const transaction = z.object({
      transaction_id: z.string(), account_id: z.string(), date, name: z.string().max(500), amount, pending: z.boolean(),
      iso_currency_code: currency.nullish(), merchant_name: z.string().nullish(), original_description: z.string().nullish(),
      personal_finance_category: z.object({ detailed: z.string(), confidence_level: z.string().nullish() }).nullish(),
    });
    const count = body.accountId ? 500 : 100;
    const options = { count, offset: body.offset, include_original_description: true, ...(body.accountId ? { account_ids: [body.accountId] } : {}) };
    const result = await requestPlaid(row.env, "/transactions/get", { ...access(row), start_date: start, end_date: end, options },
      z.object({ accounts: z.array(account), transactions: z.array(transaction).max(count), total_transactions: z.number().int().nonnegative() }), request);
    await getConnection(hid, me.id, row.id);
    const selectedAccounts = result.accounts.filter((entry) => !body.accountId || entry.account_id === body.accountId);
    if (body.accountId && !selectedAccounts.length) throw new ApiError(400, "That Plaid account is no longer available. Refresh the connection and select it again.");
    return c.json({ observedAt, start, end, nextOffset: body.offset + count < result.total_transactions ? body.offset + count : null,
      accounts: selectedAccounts.map(({ account_id, name, mask }) => ({ id: account_id, name, mask: mask ?? null })),
      transactions: result.transactions.flatMap((txn) => txn.pending || !txn.amount || !txn.iso_currency_code || (body.accountId && txn.account_id !== body.accountId) ? [] : [{
        id: `plaid:${sha256(`${row.id}:${txn.transaction_id}`)}`, accountId: txn.account_id, date: txn.date,
        payee: txn.merchant_name?.trim().slice(0, 500) || txn.name,
        originalDescription: txn.original_description?.trim().slice(0, 1000) || txn.name,
        bankCategory: txn.personal_finance_category && ["VERY_HIGH", "HIGH"].includes(txn.personal_finance_category.confidence_level ?? "")
          ? txn.personal_finance_category.detailed : undefined,
        amountMinor: -units(txn.amount, txn.iso_currency_code), currency: txn.iso_currency_code,
      }]) });
  });
  app.delete(`${base}/:id`, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    const row = await getConnection(hid, me.id, c.req.param("id"));
    await requestPlaid(row.env, "/item/remove", access(row), z.object({ removed: z.literal(true) }), request);
    await db.query("UPDATE plaid_connections SET revoked_at=$1,secret='' WHERE id=$2 AND user_id=$3", [nowIso(), row.id, me.id]);
    await db.query("DELETE FROM plaid_sync_targets WHERE connection_id=$1",[row.id]);
    return c.json({ revoked: true });
  });
  return async()=>{if(config()&&sync)return sync.poll();return undefined;};
}
