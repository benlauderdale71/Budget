import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { isIsoDate, type Transaction } from "@budgetcents/domain";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, audit, loadSpace, lockHousehold, type Actor } from "./finance.js";

const root = "/api/households/:hid/corporate-actions";
const token = z.string().trim().min(1).max(150);
const decimal = z.string().regex(/^\d{1,9}(\.\d{1,6})?$/);
const safe = z.number().int().safe().nonnegative();
const action = z.object({
  holdingId: token, reference: token, date: z.string().refine(isIsoDate), kind: z.enum(["split", "dividend"]),
  ratioNew: z.number().int().positive().max(10000).optional(), ratioOld: z.number().int().positive().max(10000).optional(),
  cashId: token.optional(),
  cashLots: z.array(z.object({ id: token, retained: decimal, disposedBasis: safe })).max(250).default([]),
  signature: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
type Holdings = { id: string; account_id: string; symbol: string; currency: string; quantity: string; cost_basis_minor: number | null; lot_revision: number };
type Lot = { id: string; quantity: string; acquired: string; cost_basis_minor: number | null; tax_period_start?: string | null };
type Snapshot = { quantity: string; basis: number | null; lots: Lot[]; revision: number };
type Details = { before: Snapshot; after: Snapshot; cashMinor?: number; disposedBasisMinor: number; currency: string; symbol: string };

function micro(value: string) {
  if (!decimal.safeParse(value).success) throw new ApiError(409, "Correct the holding quantity to six decimal places before applying an action.");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}
function shares(units: bigint) {
  if (units > 999_999_999_999_999n) throw new ApiError(400, "The resulting holding exceeds the supported share limit.");
  return `${units / 1_000_000n}.${String(units % 1_000_000n).padStart(6, "0")}`;
}

function splitPlan(before: Snapshot, body: z.infer<typeof action>) {
  const { ratioOld, ratioNew } = body;
  if (!ratioOld || !ratioNew || ratioOld === ratioNew) throw new ApiError(400, "Enter the new and old share counts from the broker's split notice.");
  const newUnits = BigInt(ratioNew), oldUnits = BigInt(ratioOld);
  const entitlements = micro(before.quantity) * newUnits;
  if (!entitlements) throw new ApiError(409, "A split needs an open position.");
  const adjustments = new Map(body.cashLots.map((row) => [row.id, row]));
  if (adjustments.size !== body.cashLots.length || body.cashLots.some((row) => !before.lots.some((lot) => lot.id === row.id))) throw new ApiError(400, "Select each adjusted lot once.");
  const fractional = Boolean(body.cashId);
  const tracked = before.lots.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n);
  if (tracked > micro(before.quantity) || (fractional && tracked !== micro(before.quantity))) throw new ApiError(409, "Reconcile every share and lot before recording a fractional cash settlement.");
  if (!fractional && (entitlements % oldUnits || adjustments.size)) throw new ApiError(400, "This split needs broker-reported retained shares and cash-in-lieu details.");
  let disposedBasisMinor = 0;
  let soldEntitlement = 0n;
  const lots = before.lots.map((lot) => {
    const theoretical = BigInt(lot.quantity) * newUnits;
    const adjustment = adjustments.get(lot.id);
    if (!adjustment && theoretical % oldUnits) throw new ApiError(400, "Enter broker-reported retained shares for each lot that cannot be represented exactly.");
    const retained = adjustment ? micro(adjustment.retained) : theoretical / oldUnits;
    if (adjustment) {
      const disposed = theoretical - retained * oldUnits;
      if (!fractional || disposed <= 0n || disposed >= oldUnits * 1_000_000n ||
        lot.cost_basis_minor == null || adjustment.disposedBasis > lot.cost_basis_minor ||
        (!retained && adjustment.disposedBasis !== lot.cost_basis_minor)) throw new ApiError(400, "Enter the broker-reported fractional shares and their disposed basis for this lot.");
      disposedBasisMinor += adjustment.disposedBasis;
      soldEntitlement += disposed;
    }
    return { ...lot, quantity: String(retained), cost_basis_minor: lot.cost_basis_minor == null ? null : lot.cost_basis_minor - (adjustment?.disposedBasis ?? 0) };
  });
  if (fractional && (!soldEntitlement || soldEntitlement >= oldUnits * 1_000_000n || before.basis == null || disposedBasisMinor > before.basis)) {
    throw new ApiError(400, "Attach a fractional cash settlement and record the disposed basis from the broker statement.");
  }
  const remaining = entitlements - soldEntitlement;
  if (remaining % oldUnits) throw new ApiError(400, "Reconcile the broker's retained shares to six decimal places.");
  return { after: { quantity: shares(remaining / oldUnits), basis: before.basis == null ? null : before.basis - disposedBasisMinor,
    lots: lots.filter((lot) => lot.quantity !== "0"), revision: before.revision + 1 }, disposedBasisMinor };
}

export function mountCorporateActions(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  app.use(root, bodyLimit({ maxSize: 64000 }));
  async function scope(c: Context, me: Actor, hid: string) {
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const accounts = new Set(loaded.input.accounts.filter((row) => row.spaceId === loaded.spaceId && !row.archived && loaded.visibleAccountIds.has(row.id)).map((row) => row.id));
    const holdings = await db.query<Holdings>("SELECT id,account_id,symbol,currency,quantity,cost_basis_minor,lot_revision FROM holdings WHERE household_id=$1 AND account_id=ANY($2::text[]) ORDER BY symbol,id", [hid, [...accounts]]);
    return { loaded, holdings, deposits: loaded.input.transactions.filter((row) => accounts.has(row.accountId) && row.type === "income" && !row.deleted &&
      row.bankStatus === "posted" && row.amountMinor > 0 && !row.counterAccountId && row.date <= loaded.input.asOf) };
  }
  async function snapshot(holding: Holdings): Promise<Snapshot> {
    return { quantity: holding.quantity, basis: holding.cost_basis_minor, revision: Number(holding.lot_revision),
      lots: (await db.query<Lot>("SELECT id,quantity,acquired,cost_basis_minor,tax_period_start FROM lots WHERE holding_id=$1 ORDER BY id", [holding.id]))
        .map((lot) => ({ ...lot, tax_period_start: lot.tax_period_start ?? undefined })) };
  }
  async function writePosition(holdingId: string, value: Snapshot) {
    await db.query("UPDATE holdings SET quantity=$1,cost_basis_minor=$2,lot_revision=$3 WHERE id=$4", [value.quantity, value.basis, value.revision, holdingId]);
    await db.query("DELETE FROM lots WHERE holding_id=$1 AND NOT(id=ANY($2::text[]))", [holdingId, value.lots.map((lot) => lot.id)]);
    for (const lot of value.lots) await db.query(`INSERT INTO lots(id,holding_id,quantity,cost_basis_minor,acquired,tax_period_start) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(id) DO UPDATE SET quantity=EXCLUDED.quantity,cost_basis_minor=EXCLUDED.cost_basis_minor,tax_period_start=EXCLUDED.tax_period_start`,
    [lot.id, holdingId, lot.quantity, lot.cost_basis_minor, lot.acquired, lot.tax_period_start ?? null]);
  }
  function deposit(deposits: Transaction[], body: z.infer<typeof action>, holding: Holdings) {
    const cash = deposits.find((txn) => txn.id === body.cashId && txn.currency === holding.currency && txn.date >= body.date);
    if (!cash) throw new ApiError(400, "Choose a visible posted income transaction on or after the event date in the holding currency.");
    return cash;
  }
  app.get(root, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const { holdings, deposits } = await scope(c, me, hid);
    c.header("Cache-Control", "no-store");
    const history = await db.query<{ details_json: string; reversed_at: string | null }>(`SELECT id,holding_id,kind,effective_date,statement_reference,details_json,reversed_at FROM corporate_actions
      WHERE household_id=$1 AND holding_id=ANY($2::text[]) ORDER BY effective_date DESC,id LIMIT 250`, [hid, holdings.map((holding) => holding.id)]);
    const snapshots = await Promise.all(holdings.map(async (holding) => ({ ...holding, lots: (await snapshot(holding)).lots })));
    return c.json({ holdings: snapshots, cash: deposits.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 300).map(({ id, date, payee, amountMinor, currency }) => ({ id, date, payee, amountMinor, currency })),
      history: history.map(({ details_json, ...row }) => {
        const { currency, symbol, cashMinor, disposedBasisMinor } = JSON.parse(details_json) as Details;
        return { ...row, currency, symbol, cashMinor, disposedBasisMinor };
      }) });
  });
  app.post(root, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const { signature, ...body } = action.parse(await c.req.json());
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { loaded, holdings, deposits } = await scope(c, me, hid);
      assertWrite(loaded.member);
      const holding = holdings.find((row) => row.id === body.holdingId);
      if (!holding) throw new ApiError(404, "Holding unavailable.");
      if (body.date > loaded.input.asOf) throw new ApiError(400, "Use an event date on or before today.");
      const fingerprint = sha256(JSON.stringify(body));
      const [prior] = await db.query<{ id: string; fingerprint: string; reversed_at: string | null }>("SELECT id,fingerprint,reversed_at FROM corporate_actions WHERE holding_id=$1 AND statement_reference=$2", [holding.id, body.reference]);
      if (prior) {
        if (signature && fingerprint === prior.fingerprint && !prior.reversed_at) return { id: prior.id, duplicate: true };
        throw new ApiError(409, "This statement reference already exists. Use a different reference for a correction after reversing the original.");
      }
      const before = await snapshot(holding);
      if (body.kind === "split") {
        const [checkpoint] = await db.query<{ date: string | null }>(`SELECT max(date) AS date FROM (
          SELECT sold_on AS date FROM lot_sales WHERE holding_id=$1
          UNION ALL SELECT trade_date FROM brokerage_trades WHERE account_id=$2 AND result_json::jsonb->>'symbol'=$3
          UNION ALL SELECT statement_date FROM brokerage_position_dates WHERE account_id=$2
          UNION ALL SELECT effective_date FROM corporate_actions WHERE holding_id=$1 AND kind='split' AND reversed_at IS NULL
        ) history`, [holding.id, holding.account_id, holding.symbol.toUpperCase()]);
        if ((checkpoint.date && body.date <= checkpoint.date) || before.lots.some((lot) => lot.acquired > body.date)) throw new ApiError(409, "A split must follow the recorded position, trades and splits. Review the statement chronology.");
      }
      const cash = body.cashId ? deposit(deposits, body, holding) : undefined;
      if (body.kind === "dividend" && (!cash || body.ratioNew || body.ratioOld || body.cashLots.length)) throw new ApiError(400, "Cash dividends require a posted income transaction and no split adjustments.");
      if (cash && (await db.query("SELECT id FROM corporate_actions WHERE cash_transaction_id=$1 AND reversed_at IS NULL", [cash.id])).length) throw new ApiError(409, "This deposit already belongs to an active corporate action.");
      const result = body.kind === "split" ? splitPlan(before, body) : { after: before, disposedBasisMinor: 0 };
      const details: Details = { before, ...result, cashMinor: cash?.amountMinor, currency: holding.currency, symbol: holding.symbol };
      const planned = sha256(JSON.stringify([fingerprint, details, cash?.id]));
      if (!signature) return { signature: planned, before: before.quantity, after: result.after.quantity, remainingBasis: result.after.basis,
        cashMinor: cash?.amountMinor, disposedBasisMinor: result.disposedBasisMinor, currency: holding.currency };
      if (signature !== planned) throw new ApiError(409, "Holdings or cash changed. Preview this action again.");
      const actionId = id();
      if (body.kind === "split") await writePosition(holding.id, result.after);
      await db.query(`INSERT INTO corporate_actions(id,household_id,holding_id,statement_reference,effective_date,kind,cash_transaction_id,fingerprint,details_json)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [actionId, hid, holding.id, body.reference, body.date, body.kind, cash?.id ?? null, fingerprint, JSON.stringify(details)]);
      await audit(db, hid, me.id, "holding.corporate-action", "Recorded a broker corporate action.", "account", holding.account_id);
      return { id: actionId, duplicate: false };
    }));
  });
  app.post(`${root}/:id/reverse`, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { loaded, holdings } = await scope(c, me, hid);
      assertWrite(loaded.member);
      const [entry] = await db.query<{ id: string; holding_id: string; kind: string; details_json: string; reversed_at: string | null }>(
        "SELECT id,holding_id,kind,details_json,reversed_at FROM corporate_actions WHERE id=$1 AND household_id=$2", [c.req.param("id"), hid]);
      const holding = holdings.find((row) => row.id === entry?.holding_id);
      if (!holding) throw new ApiError(404, "Corporate action unavailable.");
      if (entry.reversed_at) return { reversed: true };
      if (entry.kind === "split") {
        const { before, after } = JSON.parse(entry.details_json) as Details;
        const current = await snapshot(holding);
        if (current.revision !== after.revision || micro(current.quantity) !== micro(after.quantity) || current.basis !== after.basis ||
          JSON.stringify(current.lots) !== JSON.stringify(after.lots)) throw new ApiError(409, "The position or its lots changed after this split. Reconcile subsequent activity before correcting it.");
        await writePosition(holding.id, { ...before, revision: current.revision + 1 });
      }
      await db.query("UPDATE corporate_actions SET reversed_at=$1 WHERE id=$2", [nowIso(), entry.id]);
      await audit(db, hid, me.id, "holding.corporate-action.reverse", "Reversed a broker corporate action.", "account", holding.account_id);
      return { reversed: true };
    }));
  });
}
