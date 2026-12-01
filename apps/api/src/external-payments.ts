import type { Context, Hono } from "hono";
import { z } from "zod";
import { addDays, isIsoDate } from "@budgetcents/domain";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { DwollaFailure, dwollaConfig, openDwolla, type Funding, type DwollaMode } from "./providers/dwolla.js";

const route = "/api/households/:hid/external-payments";
type Row = { id: string; household_id: string; space_id: string; user_id: string; amount_minor: number; environment: DwollaMode;
  kind: "goal" | "bill"; source_key: string; destination_key: string; binding_hash: string; bank_labels_json: string;
  goal_id: string | null; due_date: string; description: string; status: string; provider_id: string | null;
  cash_transaction_id: string | null; dispatch_at: string | null; checked_at: string | null; issue: string | null; fingerprint: string };
const bankHash = (a: Funding, b: Funding) => sha256(JSON.stringify([a, b]));
const view = (row: Row) => ({ id: row.id, kind: row.kind, amountMinor: row.amount_minor, environment: row.environment,
  labels: JSON.parse(row.bank_labels_json) as string[], goalId: row.goal_id, dueDate: row.due_date, description: row.description, status: row.status,
  checkedAt: row.checked_at, cashId: row.cash_transaction_id, issue: row.issue });
const prepare = z.object({ kind: z.enum(["goal", "bill"]), goalId: z.string().uuid().optional(), source: z.string().max(60),
  destination: z.string().max(60), opId: z.string().uuid(), amountMinor: z.number().int().min(100).max(1_000_000),
  description: z.string().trim().min(1).max(140), dueDate: z.string().refine(isIsoDate), consent: z.literal(true) });
const action = z.object({ action: z.enum(["send", "refresh", "cancel", "reconcile", "unlink"]), cashId: z.string().uuid().optional() });

export function mountExternalPayments(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void,
  request: typeof fetch = (...args) => fetch(...args)) {
  async function scope(c: Context) {
    const me = await actor(c), hid = c.req.param("hid")!;
    if (me.privacyMode) throw new ApiError(403, "Show amounts before opening bank payments.");
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const config = dwollaConfig();
    const accounts = config?.bindings.find((entry) => entry.householdId === hid && entry.spaceId === loaded.spaceId && entry.userId === me.id)?.accounts ?? [];
    c.header("Cache-Control", "no-store");
    return { me, hid, loaded, config, accounts, key: [hid, loaded.spaceId, me.id] };
  }
  async function read(c: Context, state: Awaited<ReturnType<typeof scope>>) {
    const [row] = await db.query<Row>("SELECT * FROM external_bank_payments WHERE household_id=$1 AND space_id=$2 AND user_id=$3 AND id=$4",
      [...state.key, c.req.param("payment")]);
    if (!row) throw new ApiError(404, "Bank payment unavailable.");
    return row;
  }
  async function changed(row: Row, status: string, issue: string | null = null, provider = row.provider_id) {
    const [saved] = await db.query<Row>(`UPDATE external_bank_payments SET status=$1,issue=$2,provider_id=$3,checked_at=$4,lease_until=NULL
      WHERE id=$5 RETURNING *`, [status, issue, provider, nowIso(), row.id]);
    if (status !== row.status) await db.query("INSERT INTO external_bank_payment_events(id,payment_id,status,created_at) VALUES($1,$2,$3,$4)",
      [id(), row.id, status, nowIso()]);
    return saved;
  }
  const matching = (state: Awaited<ReturnType<typeof scope>>, row: Row) => {
    const from = state.accounts.find((item) => item.key === row.source_key);
    const to = state.accounts.find((item) => item.key === row.destination_key);
    if (row.environment !== "live" || row.status !== "processed" || !from?.ledgerId || !to || bankHash(from, to) !== row.binding_hash ||
      !state.loaded.visibleAccountIds.has(from.ledgerId)) return [];
    return state.loaded.input.transactions.filter((txn) => txn.accountId === from.ledgerId && !txn.deleted && txn.bankStatus === "posted" &&
      txn.currency === "USD" && txn.amountMinor === -row.amount_minor && txn.date >= row.due_date && txn.date <= addDays(row.due_date, 10) &&
      (row.kind === "bill" ? txn.type === "expense" && !txn.counterAccountId :
        txn.type === "transfer" && !!to.ledgerId && state.loaded.visibleAccountIds.has(to.ledgerId) && txn.counterAccountId === to.ledgerId));
  };
  app.get(route, async (c) => {
    const state = await scope(c);
    const goals = await db.query("SELECT id,name FROM goals WHERE household_id=$1 AND space_id=$2 AND archived=0 ORDER BY name", state.key.slice(0,2));
    const rows = await db.query<Row>(`SELECT * FROM external_bank_payments WHERE household_id=$1 AND space_id=$2 AND user_id=$3
      ORDER BY authorized_at DESC LIMIT 100`, state.key);
    return c.json({ environment: state.config?.environment ?? null, today: state.loaded.input.asOf, goals,
      banks: state.accounts.map(({ key, label, role }) => ({ key, label, role })), payments: rows.map(view) });
  });
  app.post(route, async (c) => {
    const body = prepare.parse(await c.req.json());
    return c.json(await db.tx(async () => {
      const state = await scope(c);
      await lockHousehold(db, state.hid);
      assertWrite((await loadSpace(db, state.me, state.hid, state.loaded.spaceId)).member);
      const [identity] = await db.query("SELECT id FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL", [state.me.id]);
      if (!identity) throw new ApiError(403, "Verify your email before authorizing bank payments.");
      const fingerprint = sha256(JSON.stringify(body));
      const [prior] = await db.query<Row>("SELECT * FROM external_bank_payments WHERE user_id=$1 AND household_id=$2 AND op_id=$3",
        [state.me.id, state.hid, body.opId]);
      if (prior) {
        if (prior.space_id !== state.loaded.spaceId || prior.fingerprint !== fingerprint) throw new ApiError(409, "This payment operation is already in use.");
        return view(prior);
      }
      const from = state.accounts.find((item) => item.key === body.source && item.role === "checking");
      const to = state.accounts.find((item) => item.key === body.destination && item.role === (body.kind === "goal" ? "savings" : "payee"));
      if (!state.config || !from || !to || from.fundingId === to.fundingId || state.loaded.member.currency !== "USD" ||
        (body.kind === "goal" && from.customerId !== to.customerId)) {
        throw new ApiError(409, "Choose two different enrolled USD bank accounts for this payment.");
      }
      if (body.dueDate < state.loaded.input.asOf || body.dueDate > addDays(state.loaded.input.asOf, 90)) throw new ApiError(400, "Choose a date within the next 90 days.");
      if (body.kind === "goal") {
        const [goal] = await db.query("SELECT id FROM goals WHERE id=$1 AND household_id=$2 AND space_id=$3 AND archived=0", [body.goalId ?? "", ...state.key.slice(0,2)]);
        if (!goal) throw new ApiError(404, "Choose an active goal in this budget space.");
      }
      const [row] = await db.query<Row>(`INSERT INTO external_bank_payments(id,household_id,space_id,user_id,op_id,fingerprint,environment,kind,
        goal_id,source_key,destination_key,binding_hash,bank_labels_json,amount_minor,due_date,description,authorized_at,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'authorized') RETURNING *`,
      [id(), ...state.key, body.opId, fingerprint, state.config.environment, body.kind, body.goalId ?? null, from.key, to.key, bankHash(from,to),
        JSON.stringify([from.label,to.label]), body.amountMinor, body.dueDate, body.description, nowIso()]);
      await db.query("INSERT INTO external_bank_payment_events(id,payment_id,status,created_at) VALUES($1,$2,$3,$4)", [id(), row.id, row.status, nowIso()]);
      return view(row);
    }), 201);
  });
  app.get(`${route}/:payment`, async (c) => {
    const state = await scope(c), row = await read(c, state);
    const events = await db.query("SELECT status,created_at FROM external_bank_payment_events WHERE payment_id=$1 ORDER BY created_at,id", [row.id]);
    const candidates = matching(state, row).map(({ id, date, payee }) => ({ id, date, payee }));
    return c.json({ payment: view(row), events, candidates });
  });
  app.post(`${route}/:payment`, async (c) => {
    const body = action.parse(await c.req.json()), initial = await scope(c);
    limit(`payment-action:${initial.me.id}`, 16);
    const claim = await db.tx(async () => {
      await lockHousehold(db, initial.hid);
      const state = await scope(c), row = await read(c, state);
      assertWrite(state.loaded.member);
      if (body.action === "unlink") {
        if (row.cash_transaction_id !== body.cashId) throw new ApiError(409, "The linked cash entry changed. Refresh before removing it.");
        await db.query("UPDATE external_bank_payments SET cash_transaction_id=NULL WHERE id=$1", [row.id]);
        return { finished: view({ ...row, cash_transaction_id: null }) };
      }
      if (body.action === "reconcile") {
        if (row.cash_transaction_id && row.cash_transaction_id !== body.cashId) throw new ApiError(409, "Remove the previous link before selecting a new entry.");
        if (!matching(state,row).some((txn) => txn.id === body.cashId)) throw new ApiError(409, "Choose a posted matching cash movement.");
        const [used] = await db.query("SELECT id FROM external_bank_payments WHERE cash_transaction_id=$1 AND id<>$2", [body.cashId,row.id]);
        if (used) throw new ApiError(409, "The entry is already linked to another payment.");
        await db.query("UPDATE external_bank_payments SET cash_transaction_id=$1 WHERE id=$2", [body.cashId,row.id]);
        return { finished: view({ ...row, cash_transaction_id: body.cashId! }) };
      }
      if (body.action === "cancel" && row.status === "authorized") return { finished: view(await changed(row,"cancelled")) };
      const from = state.accounts.find((item) => item.key === row.source_key), to = state.accounts.find((item) => item.key === row.destination_key);
      if (!state.config || state.config.environment !== row.environment || !from || !to || bankHash(from,to) !== row.binding_hash) {
        throw new ApiError(409, "The verified provider enrollment changed. Review this payment with its provider.");
      }
      if (body.action === "send" && (row.due_date > state.loaded.input.asOf || row.due_date < addDays(state.loaded.input.asOf,-7))) {
        throw new ApiError(409, "Submit payments from the authorized date through seven days afterward.");
      }
      if (body.action === "send" && !["authorized","dispatching","retry-review"].includes(row.status)) return { finished: view(row) };
      if (body.action !== "send" && !row.provider_id) throw new ApiError(409, "There is no confirmed provider reference to refresh.");
      if (row.dispatch_at && Date.now()-Date.parse(row.dispatch_at) >= 12 * 3600000 && body.action === "send") {
        throw new ApiError(409, "The provider status is uncertain. Check with the provider before authorizing another payment.");
      }
      const clock = nowIso();
      const lease = new Date(Date.now()+120000).toISOString();
      const [claimed] = await db.query<Row>(`UPDATE external_bank_payments SET lease_until=$1,dispatch_at=CASE WHEN $2='send' THEN COALESCE(dispatch_at,$3) ELSE dispatch_at END,
        status=CASE WHEN $2='send' THEN 'dispatching' ELSE status END WHERE id=$4 AND (lease_until IS NULL OR lease_until<$3) RETURNING *`,
      [lease,body.action,clock,row.id]);
      if (!claimed) throw new ApiError(409, "Another request is checking this payment. Refresh shortly.");
      return { row: claimed, from, to, config: state.config, lease, retrying: row.dispatch_at !== null };
    });
    if ("finished" in claim) return c.json(claim.finished);
    const { row, from, to, config, lease, retrying } = claim;
    let status = row.status, issue: string | null = null, providerId = row.provider_id;
    let submitted = false;
    try {
      const provider = await openDwolla(config, request);
      if (body.action === "send") {
        await provider.verifiedBank(from); await provider.verifiedBank(to);
        const state = await scope(c);
        assertWrite(state.loaded.member);
        const [verified] = await db.query("SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL",[state.me.id]);
        const currentFrom = state.accounts.find((item)=>item.key===from.key), currentTo=state.accounts.find((item)=>item.key===to.key);
        if (!verified || state.config?.environment!==config.environment || !currentFrom || !currentTo || bankHash(currentFrom,currentTo)!==row.binding_hash) {
          throw new ApiError(409,"The payment authorization or enrollment changed before submission.");
        }
        submitted = true;
        providerId = await provider.create(from,to,row.amount_minor,row.id);
        status = "pending";
      } else {
        const result = await provider.transfer(providerId!);
        if (result.correlationId !== row.id || result.amount.value !== (row.amount_minor/100).toFixed(2)) {
          throw new ApiError(409, "Provider payment evidence does not match the original authorization.");
        }
        status = result.status;
        if (body.action === "cancel" && result.status === "pending" && result._links?.cancel) {
          await provider.cancel(providerId!);
          status = (await provider.transfer(providerId!)).status;
        }
      }
    } catch (caught) {
      issue = caught instanceof ApiError || caught instanceof DwollaFailure ? caught.message : "The payment provider could not complete this request.";
      if (body.action === "send") {
        status = retrying || (submitted && (!(caught instanceof DwollaFailure) || caught.uncertain)) ? "retry-review" :
          submitted ? "failed" : "authorized";
      }
    }
    const saved = await db.tx(async () => {
      await lockHousehold(db,row.household_id);
      const [current] = await db.query<Row>("SELECT * FROM external_bank_payments WHERE id=$1 AND lease_until=$2", [row.id,lease]);
      if (!current) throw new ApiError(409,"Refresh the payment before continuing.");
      if (status === "authorized" && !submitted && !retrying) {
        await db.query("UPDATE external_bank_payments SET dispatch_at=NULL WHERE id=$1",[row.id]);
      }
      return changed(current,status,issue,providerId);
    });
    return c.json(view(saved));
  });
}
