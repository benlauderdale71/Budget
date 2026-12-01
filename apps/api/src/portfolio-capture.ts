import type { Context, Hono } from "hono";
import { z } from "zod";
import { addDays, displayBalance, localDate, multiplyDecimalByMinor } from "@budgetcents/domain";
import type { Database } from "./db.js";
import { ApiError, loadSpace, lockHousehold, type Actor, type Loaded } from "./finance.js";

const path = "/api/households/:hid/portfolio-captures";
const key = z.string().min(1).max(180);
const hour = 3600000;

function eligible(loaded: Loaded) {
  return loaded.input.accounts.filter((account) => account.spaceId === loaded.spaceId && !account.archived && loaded.visibleAccountIds.has(account.id) &&
    ["brokerage", "retirement", "education", "crypto"].includes(account.kind));
}

async function observe(db: Database, loaded: Loaded, hid: string, userId: string, accountId: string, includeCash: boolean, now: Date) {
  const account = eligible(loaded).find((row) => row.id === accountId);
  if (!account) throw new ApiError(404, "Investment account unavailable.");
  const date = localDate(loaded.member.timeZone, now);
  const positions = await db.query<{ symbol: string; quantity: string; currency: string }>(
    "SELECT symbol,quantity,currency FROM holdings WHERE household_id=$1 AND account_id=$2", [hid, account.id]);
  const missing = new Set<string>();
  let marketMinor = 0;
  for (const position of positions) {
    if (Number(position.quantity) === 0) continue;
    const [price] = await db.query<{ price_minor: number }>(`SELECT price_minor FROM quotes WHERE household_id=$1 AND symbol=$2 AND currency=$3
      AND as_of>=$4 AND as_of<$5 ORDER BY as_of DESC,saved_sequence DESC LIMIT 1`, [hid, position.symbol, account.currency, addDays(date, -7), addDays(date, 1)]);
    if (!price || position.currency !== account.currency) { missing.add(position.symbol); continue; }
    marketMinor += multiplyDecimalByMinor(position.quantity, price.price_minor);
  }
  if (missing.size) throw new ApiError(409, `Add a compatible quote from the last seven days for ${[...missing].slice(0, 6).join(", ")}.`);
  const cashMinor = includeCash ? displayBalance(account, loaded.balanceTransactions, date) : 0;
  if (!Number.isSafeInteger(marketMinor) || !Number.isSafeInteger(cashMinor) || marketMinor + cashMinor < 0 || marketMinor + cashMinor > 1e13) {
    throw new ApiError(409, "The observed portfolio value is outside the supported range.");
  }
  const [row] = await db.query(`INSERT INTO portfolio_captures(account_id,user_id,date,observed_at,currency,market_minor,cash_minor,include_cash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(account_id,user_id,date,include_cash) DO UPDATE SET observed_at=EXCLUDED.observed_at,
    currency=EXCLUDED.currency,market_minor=EXCLUDED.market_minor,cash_minor=EXCLUDED.cash_minor RETURNING *`,
  [account.id, userId, date, now.toISOString(), account.currency, marketMinor, cashMinor, includeCash]);
  return row;
}

export function mountPortfolioCapture(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  app.get(path, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const accounts = eligible(loaded).map(({ id, name, currency }) => ({ id, name, currency }));
    const accountId = c.req.query("accountId");
    c.header("Cache-Control", "no-store");
    if (!accountId) return c.json({ accounts, points: [], settings: null });
    if (!accounts.some((row) => row.id === accountId)) throw new ApiError(404, "Investment account unavailable.");
    const [settings] = await db.query("SELECT include_cash,next_attempt_at,last_error FROM portfolio_capture_settings WHERE account_id=$1 AND user_id=$2", [accountId, me.id]);
    const points = await db.query("SELECT date,observed_at,currency,market_minor,cash_minor,include_cash FROM portfolio_captures WHERE account_id=$1 AND user_id=$2 ORDER BY date DESC LIMIT 720", [accountId, me.id]);
    return c.json({ accounts, points, settings: settings ?? null });
  });
  app.post(path, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const body = z.object({ accountId: key, includeCash: z.boolean() }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      return observe(db, loaded, hid, me.id, body.accountId, body.includeCash, new Date());
    }));
  });
  app.put(path, async (c) => {
    const me = await actor(c);
    const hid = c.req.param("hid");
    const body = z.object({ accountId: key, enabled: z.boolean(), includeCash: z.boolean() }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      if (!eligible(loaded).some((row) => row.id === body.accountId)) throw new ApiError(404, "Investment account unavailable.");
      if (body.enabled) await db.query(`INSERT INTO portfolio_capture_settings(account_id,user_id,include_cash,next_attempt_at) VALUES($1,$2,$3,$4)
        ON CONFLICT(account_id,user_id) DO UPDATE SET include_cash=EXCLUDED.include_cash,next_attempt_at=EXCLUDED.next_attempt_at,last_error=NULL`,
      [body.accountId, me.id, body.includeCash, new Date().toISOString()]);
      else await db.query("DELETE FROM portfolio_capture_settings WHERE account_id=$1 AND user_id=$2", [body.accountId, me.id]);
      return { enabled: body.enabled };
    }));
  });
}

export async function captureDuePortfolios(db: Database, now = new Date()) {
  type Job = { account_id: string; user_id: string; household_id: string; space_id: string; include_cash: boolean };
  const clock = now.toISOString();
  const due = await db.query<Job>(`SELECT p.*,a.household_id,a.space_id FROM portfolio_capture_settings p JOIN accounts a ON a.id=p.account_id
    JOIN memberships m ON m.household_id=a.household_id AND m.user_id=p.user_id JOIN users u ON u.id=p.user_id AND u.deleted_at IS NULL
    WHERE p.next_attempt_at<=$1 AND a.archived=0 ORDER BY p.next_attempt_at,p.account_id,p.user_id LIMIT 12`, [clock]);
  let saved = 0;
  for (const job of due) {
    await db.tx(async () => {
      await lockHousehold(db, job.household_id);
      const [settings] = await db.query<Job>("SELECT include_cash FROM portfolio_capture_settings WHERE account_id=$1 AND user_id=$2 AND next_attempt_at<=$3", [job.account_id, job.user_id, clock]);
      if (!settings) return;
      const actor: Actor = { id: job.user_id, email: "", displayName: "", locale: "en-US", timeZone: "UTC", theme: "", privacyMode: false, aiEnabled: false, weekStart: 0 };
      let error: string | null = null;
      try {
        const loaded = await loadSpace(db, actor, job.household_id, job.space_id);
        await observe(db, loaded, job.household_id, job.user_id, job.account_id, settings.include_cash, now);
        saved++;
      } catch (caught) {
        if (!(caught instanceof ApiError)) throw caught;
        error = caught.message;
      }
      await db.query("UPDATE portfolio_capture_settings SET next_attempt_at=$1,last_error=$2 WHERE account_id=$3 AND user_id=$4",
        [new Date(now.getTime() + (error ? 1 : 24) * hour).toISOString(), error, job.account_id, job.user_id]);
    });
  }
  return saved;
}
