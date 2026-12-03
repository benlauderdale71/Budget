import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { addDays, isIsoDate, type TaxLot } from "@budgetcents/domain";
import { lotHoldingPeriod, realizeFifo } from "@budgetcents/domain/lots";
import { nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, audit, loadSpace, lockHousehold, type Actor, type Loaded } from "./finance.js";

const trade = z.object({
  reference: z.string().trim().min(1).max(150),
  date: z.string().refine(isIsoDate),
  symbol: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9 .:_/^=-]{0,29}$/),
  side: z.enum(["buy", "sell"]),
  quantityMicro: z.number().int().positive().safe(),
  netMinor: z.number().int().nonnegative().max(1e13),
});
type Trade = z.infer<typeof trade>;
type Holding = { id: string; symbol: string; quantity: string; currency: string; cost_basis_minor: number | null; lot_revision: number };
type Position = { original?: Holding; id: string; symbol: string; shares: number; basis: number | null; lots: TaxLot[]; oldLots: string[]; revision: number };
const input = z.object({
  accountId: z.string().min(1).max(180),
  currency: z.string().regex(/^[A-Z]{3}$/),
  trades: z.array(trade).min(1).max(250),
  preview: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

function toMicro(value: string) {
  if (!/^\d+(\.\d{1,6})?$/.test(value)) throw new ApiError(409, "Correct holding quantities to six decimal places before importing trades.");
  const [whole, fraction = ""] = value.split(".");
  const result = Number(BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0")));
  if (!Number.isSafeInteger(result)) throw new ApiError(409, "The holding quantity is too large.");
  return result;
}
function decimal(value: number) {
  const units = BigInt(value);
  return `${units / 1_000_000n}.${String(units % 1_000_000n).padStart(6, "0")}`;
}
function investmentAccount(loaded: Loaded, accountId: string) {
  const account = loaded.input.accounts.find((row) => row.id === accountId && row.spaceId === loaded.spaceId &&
    !row.archived && loaded.visibleAccountIds.has(accountId) && ["brokerage", "retirement", "education", "crypto"].includes(row.kind));
  if (!account) throw new ApiError(404, "Investment account unavailable.");
  return account;
}

export function mountBrokerageTrades(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  const route = "/api/households/:hid/brokerage-import/trades";
  app.get(route, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const accountId = z.string().min(1).max(180).parse(c.req.query("accountId"));
    const offset = z.coerce.number().int().nonnegative().safe().parse(c.req.query("offset") ?? 0);
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const account = investmentAccount(await loadSpace(db, me, hid, c.req.query("spaceId")), accountId);
      const rows = await db.query<{ result_json: string; transaction_id: string | null }>(`SELECT t.result_json,c.transaction_id FROM brokerage_trades t
        LEFT JOIN brokerage_trade_cash c USING(account_id,reference) WHERE t.account_id=$1
        ORDER BY t.trade_date DESC,t.reference DESC LIMIT 51 OFFSET $2`, [account.id, offset]);
      return { trades: rows.slice(0, 50).map((row) => ({ ...JSON.parse(row.result_json), cashId: row.transaction_id })), hasNext: rows.length > 50 };
    }));
  });
  const cashInput = z.object({ accountId: z.string().min(1).max(180), reference: trade.shape.reference,
    action: z.enum(["preview", "link", "unlink"]), transactionId: z.string().min(1).max(180).optional() });
  app.post(`${route}/cash`, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    const body = cashInput.parse(await c.req.json());
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      if (body.action !== "preview") assertWrite(loaded.member);
      const account = investmentAccount(loaded, body.accountId);
      const [record] = await db.query<{ result_json: string }>("SELECT result_json FROM brokerage_trades WHERE account_id=$1 AND reference=$2", [account.id, body.reference]);
      if (!record) throw new ApiError(404, "Trade unavailable.");
      const saved = trade.parse(JSON.parse(record.result_json));
      const [current] = await db.query<{ transaction_id: string }>("SELECT transaction_id FROM brokerage_trade_cash WHERE account_id=$1 AND reference=$2", [account.id, body.reference]);
      const minimumDate = addDays(saved.date, -1), maximumDate = addDays(saved.date, 7);
      const compatible = loaded.input.transactions.filter((row) => row.accountId === account.id && !row.deleted && row.bankStatus === "posted" &&
        !row.counterAccountId && !row.refundOfId && row.date >= minimumDate && row.date <= maximumDate && row.currency === account.currency &&
        row.type === (saved.side === "buy" ? "expense" : "income") && row.amountMinor === (saved.side === "buy" ? -saved.netMinor : saved.netMinor));
      const used = await db.query<{ transaction_id: string }>(`SELECT transaction_id FROM brokerage_trade_cash WHERE transaction_id=ANY($1::text[])
        UNION SELECT cash_transaction_id AS transaction_id FROM corporate_actions WHERE reversed_at IS NULL AND cash_transaction_id=ANY($1::text[])`,
        [compatible.map((row) => row.id)]);
      const claimed = new Set(used.map((row) => row.transaction_id));
      const candidates = compatible.filter((row) => row.id === current?.transaction_id || !claimed.has(row.id));
      if (body.action === "preview") return { linked: current?.transaction_id ?? null, valid: compatible.some((row) => row.id === current?.transaction_id),
        candidates: candidates.map(({ id, date, payee, amountMinor }) => ({ id, date, payee, amountMinor })) };
      if (body.action === "unlink") {
        if (current && current.transaction_id !== body.transactionId) throw new ApiError(409, "The cash match changed. Reload before removing it.");
        if (current) {
          await db.query("DELETE FROM brokerage_trade_cash WHERE account_id=$1 AND reference=$2", [account.id, body.reference]);
          await audit(db, hid, me.id, "brokerage.cash.unlink", "Removed a brokerage trade cash match.", "account", account.id);
        }
        return { linked: null };
      }
      if (!body.transactionId || !candidates.some((row) => row.id === body.transactionId)) throw new ApiError(409, "Choose an unused posted entry that matches the trade.");
      if (current) {
        if (current.transaction_id !== body.transactionId) throw new ApiError(409, "Remove the existing cash match before choosing another entry.");
        return { linked: current.transaction_id };
      }
      await db.query("INSERT INTO brokerage_trade_cash(account_id,reference,transaction_id,linked_at) VALUES($1,$2,$3,$4)",
        [account.id, body.reference, body.transactionId, nowIso()]);
      await audit(db, hid, me.id, "brokerage.cash.link", "Linked existing cash to a brokerage trade.", "account", account.id);
      return { linked: body.transactionId };
    }));
  });
  app.post(route, bodyLimit({ maxSize: 120_000 }), async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const { accountId, currency, trades, preview } = input.parse(await c.req.json());
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      assertWrite(loaded.member);
      const account = investmentAccount(loaded, accountId);
      if (account.currency !== currency) throw new ApiError(400, "Use the selected investment account currency.");
      if (new Set(trades.map((row) => row.reference)).size !== trades.length) throw new ApiError(400, "Each trade in the file needs a distinct broker reference.");
      if (trades.some((row, index) => row.date > loaded.input.asOf || (index > 0 && row.date < trades[index - 1].date))) throw new ApiError(400, "List trades oldest first and use trade dates on or before today.");
      const previous = await db.query<{ reference: string; fingerprint: string }>(
        "SELECT reference,fingerprint FROM brokerage_trades WHERE account_id=$1 AND reference=ANY($2::text[])",
        [accountId, trades.map((row) => row.reference)],
      );
      const prior = new Map(previous.map((row) => [row.reference, row.fingerprint]));
      const newRows = trades.filter((row) => {
        const saved = prior.get(row.reference);
        if (!saved) return true;
        if (saved !== sha256(JSON.stringify(row))) throw new ApiError(409, `Trade ${row.reference} differs from the imported entry. Review the broker correction before importing.`);
        return false;
      });
      const duplicates = trades.length - newRows.length;
      if (!newRows.length) return { trades: [], duplicates, preview: null, imported: 0 };
      const [checkpoint] = await db.query<{ date: string | null }>(`SELECT max(date) AS date FROM (
        SELECT trade_date AS date FROM brokerage_trades WHERE account_id=$1
        UNION ALL SELECT statement_date FROM brokerage_position_dates WHERE account_id=$1
        UNION ALL SELECT s.sold_on FROM lot_sales s JOIN holdings h ON h.id=s.holding_id WHERE h.account_id=$1
        UNION ALL SELECT e.effective_date FROM corporate_actions e JOIN holdings h ON h.id=e.holding_id WHERE h.account_id=$1 AND e.kind='split' AND e.reversed_at IS NULL
      ) prior`, [accountId]);
      if (checkpoint.date && newRows[0].date <= checkpoint.date) throw new ApiError(409, `New trades must follow the recorded history through ${checkpoint.date}. Include each trading day in one batch.`);

      const holdings = await db.query<Holding>("SELECT id,symbol,quantity,currency,cost_basis_minor,lot_revision FROM holdings WHERE account_id=$1 AND upper(symbol)=ANY($2::text[]) ORDER BY id", [accountId, newRows.map((row) => row.symbol)]);
      const savedLots = await db.query<{ id: string; holding_id: string; quantity: string; cost_basis_minor: number | null; acquired: string; tax_period_start: string | null }>(
        "SELECT id,holding_id,quantity,cost_basis_minor,acquired,tax_period_start FROM lots WHERE holding_id=ANY($1::text[]) ORDER BY id", [holdings.map((row) => row.id)]);
      const taxStarts = new Map(savedLots.map((row) => [row.id, row.tax_period_start ?? undefined]));
      const signature = sha256(JSON.stringify([hid, loaded.spaceId, accountId, currency, trades, holdings, savedLots, checkpoint.date]));
      if (preview && preview !== signature) throw new ApiError(409, "The holdings or trade history changed. Preview the file again.");
      const positions = new Map<string, Position>();
      for (const original of holdings) {
        const symbol = original.symbol.toUpperCase();
        if (original.currency !== currency || positions.has(symbol)) throw new ApiError(409, `Resolve conflicting holdings for ${symbol} before importing.`);
        const rows = savedLots.filter((lot) => lot.holding_id === original.id);
        if (rows.some((lot) => lot.cost_basis_minor == null)) throw new ApiError(409, `Fill in missing lot basis for ${symbol} before importing trades.`);
        positions.set(symbol, { original, id: original.id, symbol, shares: toMicro(original.quantity), basis: original.cost_basis_minor,
          oldLots: rows.map((row) => row.id), revision: Number(original.lot_revision),
          lots: rows.map((row) => ({ id: row.id, quantityMicro: Number(row.quantity), costBasisMinor: row.cost_basis_minor!, acquired: row.acquired })) });
      }
      const results = [];
      for (const [index, row] of newRows.entries()) {
        let position = positions.get(row.symbol);
        const tradeId = sha256(JSON.stringify([accountId, row.reference]));
        if (!position) {
          position = { id: `trade-holding-${tradeId}`, symbol: row.symbol, shares: 0, basis: 0, oldLots: [], lots: [], revision: 0 };
          positions.set(row.symbol, position);
        }
        position.revision++;
        let sale;
        if (row.side === "buy") {
          position.shares += row.quantityMicro;
          if (position.basis != null) position.basis += row.netMinor;
          position.lots.push({ id: `trade-lot-${String(index).padStart(3, "0")}-${tradeId}`, quantityMicro: row.quantityMicro, costBasisMinor: row.netMinor, acquired: row.date });
        } else {
          if (row.quantityMicro > position.shares) throw new ApiError(409, `Trade ${row.reference} sells more shares than the holding contains.`);
          if (position.lots.reduce((sum, lot) => sum + lot.quantityMicro, 0) !== position.shares) throw new ApiError(409, `Record lots for every share of ${row.symbol} before importing a sale.`);
          const eligible = position.lots.filter((lot) => lot.acquired <= row.date);
          const result = realizeFifo(eligible, row.quantityMicro, row.netMinor);
          const sales = result.sales.map((line) => {
            const acquired = eligible.find((lot) => line.lotId === lot.id)!.acquired;
            const taxPeriodStart = taxStarts.get(line.lotId);
            return { ...line, acquired, taxPeriodStart, holdingPeriod: lotHoldingPeriod(taxPeriodStart ?? acquired, row.date) };
          });
          const basisMinor = sales.reduce((sum, line) => sum + line.basisMinor, 0);
          position.shares -= row.quantityMicro;
          position.basis = position.basis == null || position.basis < basisMinor ? null : position.basis - basisMinor;
          position.lots = [...position.lots.filter((lot) => lot.acquired > row.date), ...result.remaining];
          sale = { id: `trade-sale-${tradeId}`, currency, method: "fifo", quantityMicro: row.quantityMicro, proceedsMinor: row.netMinor, basisMinor, gainMinor: result.gainMinor, sales, revision: position.revision };
        }
        if (!Number.isSafeInteger(position.shares) || (position.basis != null && !Number.isSafeInteger(position.basis))) throw new ApiError(400, "The resulting holding quantity or basis is too large.");
        results.push({ row, positionId: position.id, sale });
      }
      const summary = { trades: results.map(({ row, sale }) => ({ ...row, gainMinor: sale?.gainMinor ?? null })), duplicates, preview: signature };
      if (!preview) return { ...summary, imported: 0 };

      for (const position of positions.values()) {
        if (position.original) {
          await db.query("UPDATE holdings SET quantity=$1,cost_basis_minor=$2,lot_revision=$3 WHERE id=$4", [decimal(position.shares), position.basis, position.revision, position.id]);
        } else {
          await db.query(`INSERT INTO holdings(id,household_id,account_id,symbol,name,asset_class,quantity,cost_basis_minor,currency,lot_revision)
            VALUES($1,$2,$3,$4,$4,'unclassified',$5,$6,$7,$8)`, [position.id, hid, accountId, position.symbol, decimal(position.shares), position.basis, currency, position.revision]);
        }
        await db.query("DELETE FROM lots WHERE holding_id=$1 AND id=ANY($2::text[])", [position.id, position.oldLots.filter((oldId) => !position.lots.some((lot) => lot.id === oldId))]);
        for (const lot of position.lots) {
          await db.query(`INSERT INTO lots(id,holding_id,quantity,cost_basis_minor,acquired) VALUES($1,$2,$3,$4,$5)
            ON CONFLICT(id) DO UPDATE SET quantity=EXCLUDED.quantity,cost_basis_minor=EXCLUDED.cost_basis_minor`, [lot.id, position.id, String(lot.quantityMicro), lot.costBasisMinor, lot.acquired]);
        }
      }
      for (const { row, positionId, sale } of results) {
        const fingerprint = sha256(JSON.stringify(row));
        if (sale) await db.query(`INSERT INTO lot_sales(id,household_id,holding_id,user_id,op_id,request_hash,sold_on,result_json,created_at)
          VALUES($1,$2,$3,$4,$1,$5,$6,$7,$8)`, [sale.id, hid, positionId, me.id, fingerprint, row.date, JSON.stringify(sale), nowIso()]);
        await db.query("INSERT INTO brokerage_trades(account_id,reference,trade_date,fingerprint,result_json) VALUES($1,$2,$3,$4,$5)",
          [accountId, row.reference, row.date, fingerprint, JSON.stringify({ ...row, gainMinor: sale?.gainMinor ?? null })]);
      }
      await audit(db, hid, me.id, "brokerage.trades", "Imported brokerage buys and sales.", "account", accountId);
      return { ...summary, imported: newRows.length };
    }));
  });
}
