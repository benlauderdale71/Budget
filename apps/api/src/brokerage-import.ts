import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { isIsoDate } from "@budgetcents/domain";
import { id, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, audit, loadSpace, lockHousehold, type Actor } from "./finance.js";
import { mountBrokerageTrades } from "./brokerage-trades.js";

const money = z.number().int().min(0).max(1e13);
const iso = z.string().refine(isIsoDate);
const position = z.object({
  symbol: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9 .:_/^=-]{0,29}$/),
  name: z.string().trim().min(1).max(150),
  assetClass: z.string().trim().min(1).max(50),
  quantity: z.string().regex(/^\d{1,9}(\.\d{1,6})?$/).refine((value) => Number(value) > 0, "Enter positive shares with up to six decimals."),
  basisMinor: money.nullable(), priceMinor: money.nullable(), acquired: iso.nullable(),
});
const input = z.object({
  accountId: z.string().min(1).max(180),
  currency: z.string().regex(/^[A-Z]{3}$/),
  statementDate: iso, positions: z.array(position).min(1).max(250),
  opId: z.string().min(8).max(100),
});

export function mountBrokerageImports(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  const route = "/api/households/:hid/brokerage-import";
  mountBrokerageTrades(app, db, actor);
  function investmentAccount(kind: string) { return ["brokerage", "retirement", "education", "crypto"].includes(kind); }
  app.get(route, async (c) => {
    const me = await actor(c);
    const loaded = await loadSpace(db, me, c.req.param("hid"), c.req.query("spaceId"));
    const accounts = loaded.input.accounts.filter((row) => row.spaceId === loaded.spaceId && !row.archived && loaded.visibleAccountIds.has(row.id) && investmentAccount(row.kind));
    c.header("Cache-Control", "no-store");
    return c.json({ asOf: loaded.input.asOf, accounts: accounts.map(({ id, name, currency }) => ({ id, name, currency })) });
  });
  app.post(route, bodyLimit({ maxSize: 120_000 }), async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    const body = input.parse(await c.req.json());
    const fingerprint = sha256(JSON.stringify(body));
    const result = await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      assertWrite(loaded.member);
      const account = loaded.input.accounts.find((row) => row.id === body.accountId && row.spaceId === loaded.spaceId && !row.archived && loaded.visibleAccountIds.has(row.id) && investmentAccount(row.kind));
      if (!account) throw new ApiError(404, "Investment account unavailable.");
      if (account.currency !== body.currency) throw new ApiError(400, "Use the selected investment account currency.");
      const [previous] = await db.query<{ fingerprint: string; result_json: string }>("SELECT fingerprint,result_json FROM brokerage_imports WHERE household_id=$1 AND user_id=$2 AND op_id=$3", [hid, me.id, body.opId]);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new ApiError(409, "This import request was already used for a different statement.");
        return { ...JSON.parse(previous.result_json), duplicate: true };
      }
      if (body.statementDate > loaded.input.asOf || body.positions.some((row) => row.acquired && row.acquired > body.statementDate)) throw new ApiError(400, "Use acquisition dates on or before a statement date that has already passed.");
      if (new Set(body.positions.map((row) => row.symbol)).size !== body.positions.length) throw new ApiError(400, "Combine repeated symbols into one position per statement.");
      const existing = await db.query<{ symbol: string }>("SELECT DISTINCT UPPER(symbol) AS symbol FROM holdings WHERE account_id=$1 AND UPPER(symbol)=ANY($2::text[])", [account.id, body.positions.map((row) => row.symbol)]);
      if (existing.length) throw new ApiError(409, `Holdings already exist for ${existing.map((row) => row.symbol).join(", ")}. Remove those rows from the import to avoid duplicate shares.`);
      let lots = 0;
      for (const row of body.positions) {
        const holdingId = id();
        await db.query(`INSERT INTO holdings(id,household_id,account_id,symbol,name,asset_class,quantity,cost_basis_minor,currency,lot_revision)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [holdingId, hid, account.id, row.symbol, row.name, row.assetClass, row.quantity, row.basisMinor, body.currency, row.acquired ? 1 : 0]);
        if (row.acquired) {
          const [whole, fraction = ""] = row.quantity.split(".");
          const micros = (BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"))).toString();
          await db.query("INSERT INTO lots(id,holding_id,quantity,cost_basis_minor,acquired) VALUES($1,$2,$3,$4,$5)", [id(), holdingId, micros, row.basisMinor, row.acquired]);
          lots++;
        }
        if (row.priceMinor != null) await db.query(`INSERT INTO quotes(id,household_id,symbol,price_minor,as_of,source,delayed,currency)
          VALUES($1,$2,$3,$4,$5,'manual',1,$6)`, [id(), hid, row.symbol, row.priceMinor, body.statementDate, body.currency]);
      }
      const summary = { holdings: body.positions.length, lots, duplicate: false };
      await db.query("INSERT INTO brokerage_imports(household_id,user_id,op_id,fingerprint,result_json) VALUES($1,$2,$3,$4,$5)", [hid, me.id, body.opId, fingerprint, JSON.stringify(summary)]);
      await db.query(`INSERT INTO brokerage_position_dates(account_id,statement_date) VALUES($1,$2)
        ON CONFLICT(account_id) DO UPDATE SET statement_date=greatest(brokerage_position_dates.statement_date,EXCLUDED.statement_date)`, [account.id, body.statementDate]);
      await audit(db, hid, me.id, "holding.import", "Imported positions from a brokerage statement.", "account", account.id);
      return summary;
    });
    return c.json(result, result.duplicate ? 200 : 201);
  });
}
