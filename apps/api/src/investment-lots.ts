import type { Context, Hono } from "hono";
import { z } from "zod";
import { addDays, daysBetween, toCsv, type TaxLot } from "@budgetcents/domain";
import { lotHoldingPeriod, realizeLots, type LotMethod, type LotSale } from "@budgetcents/domain/lots";
import type { Database } from "./db.js";
import { num, str } from "./db.js";
import { id, nowIso, sha256 } from "./crypto.js";
import { ApiError, type Actor, assertWrite, audit, canSeeAccount, lockHousehold, requireMember } from "./finance.js";
import { mountCorporateActions } from "./corporate-actions.js";

const integer = z.number().int().safe().nonnegative();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v, "Enter a valid date.");
function shares(value: string) {
  if (!/^\d+(\.\d{1,6})?$/.test(value)) throw new ApiError(409, "The holding quantity must have at most six decimal places.");
  const [whole, fraction = ""] = value.split(".");
  const result = Number(BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0")));
  if (!Number.isSafeInteger(result)) throw new ApiError(409, "The holding quantity is too large.");
  return result;
}
function quantity(value: number) { return `${Math.floor(value / 1000000)}.${String(value % 1000000).padStart(6, "0")}`; }

export function mountInvestmentLots(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  mountCorporateActions(app, db, actor);
  async function visible(userId: string, hid: string) {
    await requireMember(db, userId, hid);
    return (await db.query(`SELECT h.*, a.visibility, a.owner_user_id, s.kind AS space_kind, s.owner_user_id AS space_owner FROM holdings h JOIN accounts a ON a.id = h.account_id JOIN spaces s ON s.id = a.space_id WHERE h.household_id = $1 AND a.household_id = $1`, [hid])).filter((h) => canSeeAccount(userId, { visibility: String(h.visibility), owner_user_id: str(h.owner_user_id) ?? null }) && !(h.space_kind === "personal" && h.space_owner && h.space_owner !== userId));
  }
  async function holding(userId: string, hid: string, holdingId: string) {
    const row = (await visible(userId, hid)).find((h) => h.id === holdingId);
    if (!row) throw new ApiError(404, "Holding not found.");
    return row;
  }
  async function write(userId: string, hid: string) { await lockHousehold(db, hid); assertWrite(await requireMember(db, userId, hid)); }
  async function increment(holdingId: string) { await db.query(`UPDATE holdings SET lot_revision = lot_revision + 1 WHERE id = $1`, [holdingId]); }
  type TaxAdjustment = { sale_id: string; lot_id: string; revision: number; disallowed_minor: number; reference: string };
  async function adjustments(saleIds: string[]) {
    return db.query<TaxAdjustment>(`SELECT DISTINCT ON (sale_id,lot_id) sale_id,lot_id,revision,disallowed_minor,reference FROM lot_tax_adjustments
      WHERE sale_id=ANY($1::text[]) ORDER BY sale_id,lot_id,revision DESC`, [saleIds]);
  }
  app.get("/api/households/:hid/lots/gains", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    const year = z.coerce.number().int().min(1900).max(2200).parse(c.req.query("year"));
    const ids = new Map((await visible(me.id, hid)).map((h) => [String(h.id), h]));
    const saved = await db.query(`SELECT * FROM lot_sales WHERE household_id=$1 AND sold_on BETWEEN $2 AND $3 ORDER BY sold_on,id`, [hid, `${year}-01-01`, `${year}-12-31`]);
    const tax = await adjustments(saved.filter((row) => ids.has(String(row.holding_id))).map((row) => String(row.id)));
    const rows = saved.flatMap((row) => {
      const h = ids.get(String(row.holding_id));
      if (!h) return [];
      const result = JSON.parse(String(row.result_json)) as { currency?: string; method?: LotMethod; sales?: Array<LotSale & { acquired?: string; taxPeriodStart?: string }> };
      return (result.sales ?? []).map((item) => {
        const adjustment = tax.find((line) => line.sale_id === row.id && line.lot_id === item.lotId);
        return {
        Symbol: String(h.symbol), "Sale ID": String(row.id), "Lot ID": item.lotId, Acquired: item.acquired ?? "", Sold: String(row.sold_on),
        Method: result.method ?? "fifo", "Holding period": lotHoldingPeriod(item.taxPeriodStart ?? item.acquired ?? "", String(row.sold_on)), "Quantity in millionths": item.quantityMicro,
        Currency: result.currency ?? String(h.currency), "Proceeds in minor units": item.proceedsMinor, "Basis in minor units": item.basisMinor, "Gain in minor units": item.gainMinor,
          "Broker-reported disallowed loss in minor units": adjustment?.disallowed_minor ?? "",
          "Gain after recorded adjustment in minor units": item.gainMinor + (adjustment?.disallowed_minor ?? 0),
          "Adjustment reference": adjustment?.reference ?? "",
        };
      });
    });
    return c.body(toCsv(rows), 200, { "Cache-Control": "no-store", "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="realized-gains-${year}.csv"` });
  });
  app.get("/api/households/:hid/lots", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    return c.json(await db.tx(async () => {
      const holdings = await visible(me.id, hid); const ids = new Map(holdings.map((h) => [String(h.id), h]));
      const rows = await db.query(`SELECT l.* FROM lots l JOIN holdings h ON h.id = l.holding_id WHERE h.household_id = $1 ORDER BY l.acquired, l.id`, [hid]);
      const lots = rows.filter((l) => ids.has(String(l.holding_id))).map((l) => ({ id: l.id, holdingId: l.holding_id, symbol: ids.get(String(l.holding_id))!.symbol, currency: ids.get(String(l.holding_id))!.currency, quantityMicro: Number(l.quantity), costBasisMinor: l.cost_basis_minor == null ? null : num(l.cost_basis_minor), acquired: l.acquired, revision: Number(ids.get(String(l.holding_id))!.lot_revision) }));
      const saved = await db.query(`SELECT * FROM lot_sales WHERE household_id = $1 ORDER BY sold_on DESC, created_at DESC`, [hid]);
      const visibleSales = saved.filter((sale) => ids.has(String(sale.holding_id)));
      const taxAdjustments = await adjustments(visibleSales.map((sale) => String(sale.id)));
      return { lots, revisions: Object.fromEntries(holdings.map((h) => [String(h.id), Number(h.lot_revision)])), missingBasis: lots.filter((l) => l.costBasisMinor == null).length, sales: visibleSales.map((s) => ({ id: s.id, holdingId: s.holding_id, symbol: ids.get(String(s.holding_id))!.symbol, soldOn: s.sold_on, ...JSON.parse(String(s.result_json)) })), taxAdjustments, note: "Lots describe the holding already recorded. Adding a lot does not add shares. A recorded sale reduces the holding and retains its realized-gain history; it does not post the sale proceeds to your cash account." };
    }));
  });
  app.post("/api/households/:hid/lots/sales/:id/tax-adjustment", async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    const saleId = c.req.param("id");
    const body = z.object({ lotId: z.string().max(180), expectedRevision: integer, disallowedMinor: integer,
      reference: z.string().trim().min(1).max(240) }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await write(me.id, hid);
      const [sale] = await db.query<{ holding_id: string; result_json: string }>("SELECT holding_id,result_json FROM lot_sales WHERE household_id=$1 AND id=$2", [hid, saleId]);
      if (!sale) throw new ApiError(404, "Sale unavailable.");
      const h = await holding(me.id, hid, sale.holding_id);
      const result = JSON.parse(sale.result_json) as { sales?: LotSale[] };
      const sold = result.sales?.find((row) => row.lotId === body.lotId);
      if (!sold || sold.gainMinor >= 0 || body.disallowedMinor > -sold.gainMinor) throw new ApiError(400, "Enter a broker-reported disallowed amount up to the loss for this sold lot.");
      const previous = (await adjustments([saleId])).find((row) => row.lot_id === body.lotId);
      const [replacement] = await db.query("SELECT 1 FROM wash_sale_replacements WHERE sale_id=$1 AND sold_lot_id=$2 AND reversed_at IS NULL", [saleId, body.lotId]);
      if (replacement) throw new ApiError(409, "Reverse the linked replacement adjustment before making a manual correction.");
      if ((previous?.revision ?? 0) !== body.expectedRevision) throw new ApiError(409, "The adjustment changed. Reload the sale before changing it.");
      const revision = body.expectedRevision + 1;
      await db.query(`INSERT INTO lot_tax_adjustments(sale_id,lot_id,revision,disallowed_minor,reference,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [saleId, body.lotId, revision, body.disallowedMinor, body.reference, me.id, nowIso()]);
      await audit(db, hid, me.id, "lot.tax.adjustment", "Recorded a broker-reported disallowed loss for a sold lot.", "account", String(h.account_id));
      return { revision };
    }));
  });
  app.post("/api/households/:hid/lots/sales/:id/wash", async (c) => {
    const me = await actor(c), hid = c.req.param("hid"), saleId = c.req.param("id");
    const body = z.object({ lotId: z.string().min(1).max(180), action: z.enum(["preview", "apply", "reverse"]),
      replacement: z.string().max(180).optional(), signature: z.string().length(64).optional(),
      reference: z.string().trim().min(1).max(240).optional() }).parse(await c.req.json());
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      if (body.action !== "preview") await write(me.id, hid);
      const [sale] = await db.query<{ holding_id: string; sold_on: string; result_json: string }>(
        "SELECT holding_id,sold_on,result_json FROM lot_sales WHERE household_id=$1 AND id=$2", [hid, saleId]);
      if (!sale) throw new ApiError(404, "Sale unavailable.");
      const h = await holding(me.id, hid, sale.holding_id);
      const [account] = await db.query<{ kind: string }>("SELECT kind FROM accounts WHERE id=$1", [h.account_id]);
      const result = JSON.parse(sale.result_json) as { sales?: Array<LotSale & { acquired?: string; taxPeriodStart?: string }> };
      const line = result.sales?.find((item) => item.lotId === body.lotId);
      if (!line?.acquired || line.gainMinor >= 0 || account?.kind !== "brokerage" || h.currency !== "USD" ||
        !["equity", "fund", "etf"].includes(String(h.asset_class))) throw new ApiError(400, "Choose a loss on stock or a fund in a USD brokerage account.");
      const previous = (await adjustments([saleId])).find((item) => item.lot_id === body.lotId);
      const [active] = await db.query<{ replacement_lot_id: string; revision: number; basis_before_minor: number; quantity: string; tax_period_start: string }>(
        "SELECT replacement_lot_id,revision,basis_before_minor,quantity,tax_period_start FROM wash_sale_replacements WHERE sale_id=$1 AND sold_lot_id=$2 AND reversed_at IS NULL",
        [saleId, body.lotId]);
      const entries = await db.query<{ id: string; acquired: string; quantity: string; cost_basis_minor: number | null; tax_period_start: string | null }>(
        `SELECT id,acquired,quantity,cost_basis_minor,tax_period_start FROM lots WHERE holding_id=$1 AND acquired>$2 AND acquired<=$3 AND id<>$4 ORDER BY acquired,id`,
        [h.id, addDays(sale.sold_on, -31), addDays(sale.sold_on, 30), body.lotId]);
      const candidates = entries.length !== 1 ? [] : entries.flatMap((entry) => {
        if (entry.acquired <= sale.sold_on || Number(entry.quantity) !== line.quantityMicro ||
          entry.cost_basis_minor == null || entry.tax_period_start || previous?.disallowed_minor) return [];
        const basis = entry.cost_basis_minor + -line.gainMinor;
        if (!Number.isSafeInteger(basis)) return [];
        return [{ id: entry.id, acquired: entry.acquired, basisBefore: entry.cost_basis_minor, basis,
          taxPeriodStart: addDays(entry.acquired, -daysBetween(line.taxPeriodStart ?? line.acquired!, sale.sold_on)) }];
      });
      const signature = sha256(JSON.stringify([saleId, body.lotId, Number(h.lot_revision), previous?.revision ?? 0, active, candidates]));
      if (body.action === "preview") return { candidates, signature, active: active?.replacement_lot_id ?? null, alreadyReported: Boolean(previous?.disallowed_minor) };
      if (body.signature !== signature) throw new ApiError(409, "The matching lots changed. Load a new preview.");
      if (h.cost_basis_minor == null || !body.reference) throw new ApiError(400, "Enter the broker statement reference and verify the holding's basis.");
      const revision = (previous?.revision ?? 0) + 1;
      let disallowed = 0;
      let basisChange = 0;
      if (body.action === "apply") {
        const candidate = candidates[0];
        if (candidates.length !== 1 || !candidate || candidate.id !== body.replacement || active) {
          throw new ApiError(409, "Apply only one unambiguous same-quantity replacement. Record other broker adjustments manually.");
        }
        disallowed = -line.gainMinor;
        basisChange = disallowed;
        await db.query("UPDATE lots SET cost_basis_minor=$1,tax_period_start=$2 WHERE id=$3", [candidate.basis, candidate.taxPeriodStart, candidate.id]);
        await db.query(`INSERT INTO wash_sale_replacements(sale_id,sold_lot_id,replacement_lot_id,revision,basis_before_minor,quantity,tax_period_start)
          VALUES($1,$2,$3,$4,$5,$6,$7)`, [saleId, body.lotId, candidate.id, revision, candidate.basisBefore, String(line.quantityMicro), candidate.taxPeriodStart]);
      } else {
        const replacement = entries.find((entry) => entry.id === active?.replacement_lot_id);
        if (!active || !previous || previous.revision !== active.revision || !replacement || Number(replacement.quantity) !== Number(active.quantity) ||
          replacement.tax_period_start !== active.tax_period_start || replacement.cost_basis_minor !== active.basis_before_minor + previous.disallowed_minor) {
          throw new ApiError(409, "The replacement lot was sold or changed. Use the broker correction when reviewing the subsequent sale.");
        }
        basisChange = -previous.disallowed_minor;
        await db.query("UPDATE lots SET cost_basis_minor=$1,tax_period_start=NULL WHERE id=$2", [active.basis_before_minor, active.replacement_lot_id]);
        await db.query("UPDATE wash_sale_replacements SET reversed_at=$1 WHERE sale_id=$2 AND sold_lot_id=$3 AND revision=$4", [nowIso(), saleId, body.lotId, active.revision]);
      }
      const aggregate = num(h.cost_basis_minor) + basisChange;
      if (!Number.isSafeInteger(aggregate) || aggregate < 0) throw new ApiError(409, "Reconcile the holding's total basis before changing this adjustment.");
      await db.query("UPDATE holdings SET cost_basis_minor=$1,lot_revision=lot_revision+1 WHERE id=$2", [aggregate, h.id]);
      await db.query(`INSERT INTO lot_tax_adjustments(sale_id,lot_id,revision,disallowed_minor,reference,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [saleId, body.lotId, revision, disallowed, body.reference, me.id, nowIso()]);
      await audit(db, hid, me.id, `lot.wash.${body.action}`, "Updated a broker-confirmed replacement lot and realized loss.", "account", String(h.account_id));
      return { revision };
    }));
  });
  app.post("/api/households/:hid/lots", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    const body = z.object({ holdingId: z.string(), quantityMicro: integer.positive(), costBasisMinor: integer.nullable(), acquired: date, opId: z.string().min(1).max(100) }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await write(me.id, hid); const h = await holding(me.id, hid, body.holdingId);
      const hash = sha256(JSON.stringify(body));
      const previous = (await db.query(`SELECT request_hash, result_json FROM lot_create_operations WHERE household_id = $1 AND user_id = $2 AND op_id = $3`, [hid, me.id, body.opId]))[0];
      if (previous) {
        if (previous.request_hash !== hash) throw new ApiError(409, "This operation was already used for another lot.");
        return { ...JSON.parse(String(previous.result_json)), duplicate: true };
      }
      const lots = await db.query(`SELECT quantity FROM lots WHERE holding_id = $1`, [h.id]);
      if (lots.reduce((n, l) => n + BigInt(String(l.quantity)), BigInt(body.quantityMicro)) > BigInt(shares(String(h.quantity)))) throw new ApiError(409, "These lots would exceed the shares in the holding. Correct the holding first.");
      const lotId = id();
      await db.query(`INSERT INTO lots (id, holding_id, quantity, cost_basis_minor, acquired) VALUES ($1,$2,$3,$4,$5)`, [lotId, h.id, String(body.quantityMicro), body.costBasisMinor, body.acquired]);
      await increment(String(h.id));
      await audit(db, hid, me.id, "lot.create", "Added a tax lot. The register was not changed.", "account", String(h.account_id));
      const result = { id: lotId, revision: Number(h.lot_revision) + 1 };
      await db.query(`INSERT INTO lot_create_operations (household_id,user_id,op_id,request_hash,result_json) VALUES ($1,$2,$3,$4,$5)`, [hid, me.id, body.opId, hash, JSON.stringify(result)]);
      return { ...result, duplicate: false };
    }), 201);
  });
  app.patch("/api/households/:hid/lots/:id", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    const body = z.object({ costBasisMinor: integer.nullable(), expectedRevision: integer }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await write(me.id, hid);
      const lot = (await db.query(`SELECT * FROM lots WHERE id = $1`, [c.req.param("id")]))[0];
      if (!lot) throw new ApiError(404, "Lot not found.");
      const h = await holding(me.id, hid, String(lot.holding_id));
      if (Number(h.lot_revision) !== body.expectedRevision) throw new ApiError(409, "The lots changed. Reload them before changing the basis.");
      if (lot.tax_period_start) throw new ApiError(409, "Reverse the linked wash-sale adjustment before editing this lot's basis.");
      await db.query(`UPDATE lots SET cost_basis_minor = $1 WHERE id = $2`, [body.costBasisMinor, lot.id]);
      await increment(String(h.id));
      await audit(db, hid, me.id, "lot.basis", "Updated a lot's basis. The register was not changed.", "account", String(h.account_id));
      return { ok: true, revision: body.expectedRevision + 1 };
    }));
  });
  for (const operation of ["preview", "sell"] as const) app.post(`/api/households/:hid/lots/${operation}`, async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    const body = z.object({ holdingId: z.string(), quantityMicro: integer.positive(), proceedsMinor: integer, soldOn: date, expectedRevision: integer, opId: z.string().min(1).max(100),
      method: z.enum(["fifo", "lifo", "highest-basis", "specific"]).optional(), lotIds: z.array(z.string().min(1).max(180)).max(100).optional(),
    }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await write(me.id, hid); const h = await holding(me.id, hid, body.holdingId);
      const hash = sha256(JSON.stringify(body));
      const previous = (await db.query(`SELECT request_hash, result_json FROM lot_sales WHERE household_id = $1 AND user_id = $2 AND op_id = $3`, [hid, me.id, body.opId]))[0];
      if (previous) {
        if (previous.request_hash !== hash) throw new ApiError(409, "This operation was already used for a different sale.");
        return { ...JSON.parse(String(previous.result_json)), duplicate: true };
      }
      if (Number(h.lot_revision) !== body.expectedRevision) throw new ApiError(409, "The lots changed. Reload and review this sale again.");
      const [laterSplit] = await db.query("SELECT id FROM corporate_actions WHERE holding_id=$1 AND kind='split' AND reversed_at IS NULL AND effective_date>$2 LIMIT 1", [h.id, body.soldOn]);
      if (laterSplit) throw new ApiError(409, "The split changed the recorded shares after this sale date. Reconcile the earlier sale first.");
      const rows = await db.query(`SELECT * FROM lots WHERE holding_id = $1 ORDER BY acquired, id`, [h.id]);
      if (body.quantityMicro > shares(String(h.quantity))) throw new ApiError(409, "The sale exceeds the holding's shares.");
      const method = body.method ?? "fifo";
      const eligible = rows.filter((row) => String(row.acquired) <= body.soldOn && (method !== "specific" || body.lotIds?.includes(String(row.id))));
      if (method === "specific" && (!body.lotIds?.length || eligible.length !== body.lotIds.length)) throw new ApiError(400, "Choose distinct lots acquired on or before the sale date.");
      if (eligible.some((r) => r.cost_basis_minor == null)) throw new ApiError(400, "Add the missing cost basis before recording this sale. Missing basis is not zero.");
      const lots: TaxLot[] = eligible.map((r) => ({ id: String(r.id), quantityMicro: Number(r.quantity), costBasisMinor: num(r.cost_basis_minor), acquired: String(r.acquired) }));
      const result = realizeLots(lots, body.quantityMicro, body.proceedsMinor, method, body.lotIds);
      const sales = result.sales.map((line) => {
        const acquired = lots.find((lot) => lot.id === line.lotId)!.acquired;
        const taxPeriodStart = str(eligible.find((lot) => lot.id === line.lotId)?.tax_period_start);
        return { ...line, acquired, taxPeriodStart, holdingPeriod: lotHoldingPeriod(taxPeriodStart ?? acquired, body.soldOn) };
      });
      const basis = result.sales.reduce((n, s) => n + s.basisMinor, 0);
      if (operation === "preview") return { gainMinor: result.gainMinor, basisMinor: basis, currency: String(h.currency), sales, method, note: "Preview only. No holding, lot, or cash transaction was changed." };
      const remaining = new Map(result.remaining.map((l) => [l.id, l]));
      for (const lot of lots) {
        const rest = remaining.get(lot.id);
        if (rest) await db.query(`UPDATE lots SET quantity = $1, cost_basis_minor = $2 WHERE id = $3`, [String(rest.quantityMicro), rest.costBasisMinor, rest.id]);
        else await db.query(`DELETE FROM lots WHERE id = $1`, [lot.id]);
      }
      const holdingBasis = h.cost_basis_minor == null || num(h.cost_basis_minor) < basis ? null : num(h.cost_basis_minor) - basis;
      await db.query(`UPDATE holdings SET quantity = $1, cost_basis_minor = $2, lot_revision = lot_revision + 1 WHERE id = $3`, [quantity(shares(String(h.quantity)) - body.quantityMicro), holdingBasis, h.id]);
      const saleId = id();
      const saved = { id: saleId, currency: String(h.currency), gainMinor: result.gainMinor, proceedsMinor: body.proceedsMinor, basisMinor: basis, quantityMicro: body.quantityMicro, sales, method, revision: Number(h.lot_revision) + 1, note: "Sale history saved and holding reduced. Record the matching proceeds once in the cash ledger separately. This is not a tax return." };
      await db.query(`INSERT INTO lot_sales (id, household_id, holding_id, user_id, op_id, request_hash, sold_on, result_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [saleId, hid, h.id, me.id, body.opId, hash, body.soldOn, JSON.stringify(saved), nowIso()]);
      await audit(db, hid, me.id, "lot.sell", "Recorded a lot sale. No cash transaction was created.", "account", String(h.account_id));
      return { ...saved, duplicate: false };
    }));
  });
}
