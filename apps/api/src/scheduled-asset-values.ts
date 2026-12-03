import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { id, nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, assertWrite, canWrite, lockHousehold, requireMember, type Actor } from "./finance.js";

const path = "/api/households/:hid/asset-valuation-schedule/:assetId";
const day = 86400000;
const input = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("property"), address: z.string().trim().min(12).max(250) }),
  z.object({ kind: z.literal("vehicle"), vin: z.string().trim().toUpperCase().regex(/^[A-HJ-NPR-Z0-9]{17}$/),
    zip: z.string().regex(/^\d{5}$/), miles: z.number().int().min(0).max(2000000), dealer: z.enum(["franchise", "independent"]) }),
]);
type ValuationInput = z.infer<typeof input>;
type Asset = { id: string; household_id: string; owner_user_id: string; payload_json: string; version: number };
type Schedule = { asset_id: string; generation: string; active: boolean; days: number; input_json: string; last_attempt_at: string | null; last_error: string | null; next_attempt_at: string };
const estimate = z.number().finite().positive().max(9_000_000_000);
const sources = { property: "RentCast", vehicle: "MarketCheck" };
const configured = () => ({ property: Boolean(process.env.RENTCAST_API_KEY?.trim()), vehicle: Boolean(process.env.MARKETCHECK_API_KEY?.trim()) });

export async function fetchScheduledValue(value: ValuationInput, request: typeof fetch = fetch) {
  const providerKey = (value.kind === "property" ? process.env.RENTCAST_API_KEY : process.env.MARKETCHECK_API_KEY)?.trim();
  if (!providerKey) throw new ApiError(503, `Provider needed. Configure ${sources[value.kind]} to retrieve this estimate.`);
  const headers: Record<string, string> = { accept: "application/json" };
  const url = value.kind === "property" ? new URL("https://api.rentcast.io/v1/avm/value") : new URL("https://api.marketcheck.com/v2/predict/car/us/marketcheck_price");
  if (value.kind === "property") {
    headers["X-Api-Key"] = providerKey;
    url.searchParams.set("address", value.address);
  } else url.search = new URLSearchParams({ api_key: providerKey, vin: value.vin, zip: value.zip, miles: String(value.miles), dealer_type: value.dealer }).toString();
  const response = await request(url, { headers, redirect: "error", signal: AbortSignal.timeout(12000) }).catch(() => null);
  if (!response?.ok) throw new ApiError(response?.status === 429 ? 429 : 502, `${sources[value.kind]} could not provide an estimate. Check its coverage and plan limit.`);
  const data = await response.json().catch(() => null);
  if (value.kind === "property") {
    const result = z.object({ price: estimate, priceRangeLow: estimate.nullish(), priceRangeHigh: estimate.nullish() }).safeParse(data);
    if (!result.success) throw new ApiError(502, "RentCast did not return a usable estimate for this address.");
    const { price, priceRangeLow, priceRangeHigh } = result.data;
    const validRange = priceRangeLow != null && priceRangeLow <= price && priceRangeHigh != null && price <= priceRangeHigh;
    return { amountMinor: Math.round(price * 100), lowMinor: validRange ? Math.round(priceRangeLow * 100) : null,
      highMinor: validRange ? Math.round(priceRangeHigh * 100) : null, source: sources.property };
  }
  const result = z.object({ marketcheck_price: estimate }).safeParse(data);
  if (!result.success) throw new ApiError(502, "MarketCheck did not return an exact VIN estimate.");
  return { amountMinor: Math.round(result.data.marketcheck_price * 100), lowMinor: null, highMinor: null, source: sources.vehicle };
}

function assetKind(asset: Asset) {
  const value = JSON.parse(asset.payload_json) as { category?: string; archived?: boolean; quantity?: number };
  if (value.archived || value.quantity !== 1) return null;
  if (value.category === "Real estate") return "property";
  if (value.category === "Vehicles") return "vehicle";
  return null;
}

export function mountScheduledAssetValues(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  async function owned(c: Context, write: boolean) {
    const me = await actor(c);
    const hid = c.req.param("hid")!;
    const member = await requireMember(db, me.id, hid);
    if (write) assertWrite(member);
    const [asset] = await db.query<Asset>("SELECT * FROM physical_assets WHERE id=$1 AND household_id=$2 AND owner_user_id=$3", [c.req.param("assetId"), hid, me.id]);
    if (!asset) throw new ApiError(404, "Asset unavailable.");
    return { asset, member };
  }
  app.get(path, async (c) => {
    const { asset, member } = await owned(c, false);
    const [schedule] = await db.query<Schedule>("SELECT * FROM scheduled_asset_values WHERE asset_id=$1", [asset.id]);
    const rows = await db.query<{ id: string; observed_at: string; result_json: string; generation: string }>(
      "SELECT id,observed_at,result_json,generation FROM scheduled_asset_observations WHERE asset_id=$1 ORDER BY observed_at DESC LIMIT 40", [asset.id]);
    c.header("Cache-Control", "no-store");
    return c.json({ kind: member.currency === "USD" ? assetKind(asset) : null, configured: configured(),
      schedule: schedule ? { active: schedule.active, days: schedule.days, input: JSON.parse(schedule.input_json),
        next: schedule.next_attempt_at, lastError: schedule.last_error } : null,
      observations: rows.map(({ id, observed_at, result_json, generation }) => ({ id, observedAt: observed_at, ...JSON.parse(result_json), current: generation === schedule?.generation })) });
  });
  app.put(path, bodyLimit({ maxSize: 4096 }), async (c) => {
    const body = z.discriminatedUnion("enabled", [z.object({ enabled: z.literal(false) }),
      z.object({ enabled: z.literal(true), days: z.union([z.literal(7), z.literal(30), z.literal(90)]), input, consent: z.literal(true) }),
    ]).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, c.req.param("hid"));
      const { asset, member } = await owned(c, true);
      if (!body.enabled) await db.query("UPDATE scheduled_asset_values SET active=false,generation=$1 WHERE asset_id=$2", [id(), asset.id]);
      else {
        if (member.currency !== "USD" || assetKind(asset) !== body.input.kind) throw new ApiError(400, "Choose one U.S. property or vehicle in a USD household.");
        const now = Date.now();
        await db.query(`INSERT INTO scheduled_asset_values(asset_id,generation,active,days,input_json,next_attempt_at) VALUES($1,$2,true,$3,$4,$5)
          ON CONFLICT(asset_id) DO UPDATE SET generation=EXCLUDED.generation,active=true,days=EXCLUDED.days,input_json=EXCLUDED.input_json,
          next_attempt_at=CASE WHEN scheduled_asset_values.last_attempt_at>$6 THEN greatest(scheduled_asset_values.next_attempt_at,EXCLUDED.next_attempt_at) ELSE EXCLUDED.next_attempt_at END,last_error=NULL`,
        [asset.id, id(), body.days, JSON.stringify(body.input), new Date(now).toISOString(), new Date(now - day).toISOString()]);
      }
      return { enabled: body.enabled };
    }));
  });
}

export async function revalueDueAssets(db: Database, now = new Date(), request: typeof fetch = fetch) {
  const clock = now.toISOString();
  const candidates = await db.query<{ id: string; household_id: string }>(`SELECT a.id,a.household_id FROM scheduled_asset_values s
    JOIN physical_assets a ON a.id=s.asset_id JOIN memberships m ON m.user_id=a.owner_user_id AND m.household_id=a.household_id
    JOIN users u ON u.id=a.owner_user_id AND u.deleted_at IS NULL
    WHERE s.active AND s.next_attempt_at<=$1 AND m.role IN ('owner','admin','editor','contributor')
    ORDER BY s.next_attempt_at,a.id LIMIT 6`, [clock]);
  let count = 0;
  async function current(assetId: string) {
    const [row] = await db.query<Asset & Schedule>("SELECT a.*,s.* FROM physical_assets a JOIN scheduled_asset_values s ON s.asset_id=a.id WHERE a.id=$1", [assetId]);
    return row;
  }
  for (const candidate of candidates) {
    const reserved = await db.tx(async () => {
      await lockHousehold(db, candidate.household_id);
      const row = await current(candidate.id);
      if (!row?.active || row.next_attempt_at > clock) return null;
      const details = input.parse(JSON.parse(row.input_json));
      const member = await requireMember(db, row.owner_user_id, row.household_id).catch(() => null);
      if (!member || !canWrite(member.role) || member.currency !== "USD" || details.kind !== assetKind(row)) {
        await db.query("UPDATE scheduled_asset_values SET active=false,last_error=$1 WHERE asset_id=$2", ["Asset or authorization changed.", row.id]);
        return null;
      }
      await db.query("UPDATE scheduled_asset_values SET next_attempt_at=$1,last_attempt_at=$2 WHERE asset_id=$3",
        [new Date(now.getTime() + day).toISOString(), clock, row.id]);
      return { row, details };
    });
    if (!reserved) continue;
    let value: Awaited<ReturnType<typeof fetchScheduledValue>> | undefined;
    let error: string | null = null;
    try { value = await fetchScheduledValue(reserved.details, request); }
    catch (caught) { error = caught instanceof ApiError ? caught.message : "The provider estimate was unavailable."; }
    await db.tx(async () => {
      await lockHousehold(db, candidate.household_id);
      const row = await current(candidate.id);
      if (!row?.active || row.generation !== reserved.row.generation || row.last_attempt_at !== clock || row.version !== reserved.row.version || assetKind(row) !== reserved.details.kind) return;
      const member = await requireMember(db, row.owner_user_id, row.household_id).catch(() => null);
      if (!member || !canWrite(member.role) || member.currency !== "USD") return;
      if (value) {
        await db.query("INSERT INTO scheduled_asset_observations(id,asset_id,generation,observed_at,result_json) VALUES($1,$2,$3,$4,$5)",
          [id(), row.id, row.generation, clock, JSON.stringify(value)]);
        count++;
      }
      await db.query("UPDATE scheduled_asset_values SET next_attempt_at=$1,last_error=$2 WHERE asset_id=$3",
        [new Date(now.getTime() + (value ? row.days : 1) * day).toISOString(), error, row.id]);
    });
  }
  return count;
}
