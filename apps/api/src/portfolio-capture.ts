import type { Context, Hono } from "hono";
import { z } from "zod";
import { addDays, displayBalance, isIsoDate, localDate, multiplyDecimalByMinor } from "@budgetcents/domain";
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
  app.put(`${path}/historical-closes`, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    const body = z.object({ accountId: key, currency: z.string().regex(/^[A-Z]{3}$/), quotes: z.array(z.object({
      date: z.string().refine(isIsoDate), symbol: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9 .:_/^=-]{0,29}$/),
      priceMinor: z.number().int().positive().max(1e11),
    })).min(1).max(1000) }).parse(await c.req.json());
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      const account = eligible(loaded).find((item) => item.id === body.accountId);
      if (!account) throw new ApiError(404, "Investment account unavailable.");
      if (body.currency !== account.currency || body.quotes.some((q) => q.date > loaded.input.asOf || q.date < addDays(loaded.input.asOf, -3660))) {
        throw new ApiError(400, "Use the investment account currency and dates within the last ten years.");
      }
      if (new Set(body.quotes.map((row) => `${row.symbol}|${row.date}`)).size !== body.quotes.length) {
        throw new ApiError(400, "Include exactly one price per symbol and date.");
      }
      await db.query(`INSERT INTO portfolio_historical_closes(account_id,user_id,currency,symbol,date,price_minor)
        SELECT $1,$2,$3,rows.symbol,rows.date,rows.price_minor FROM
        unnest($4::text[],$5::text[],$6::bigint[]) AS rows(symbol,date,price_minor)
        ON CONFLICT(account_id,user_id,symbol,currency,date) DO UPDATE SET price_minor=EXCLUDED.price_minor`,
      [account.id, me.id, account.currency, body.quotes.map((row) => row.symbol), body.quotes.map((row) => row.date), body.quotes.map((row) => row.priceMinor)]);
      return { saved: body.quotes.length };
    }));
  });
  app.post(`${path}/history`, async (c) => {
    const me = await actor(c), hid = c.req.param("hid");
    const body = z.object({ accountId: key, dates: z.array(z.string().refine(isIsoDate)).min(1).max(360),
      includeCash: z.boolean(), confirmedComplete: z.literal(true) }).parse(await c.req.json());
    const dates = [...new Set(body.dates)].sort().reverse();
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
      const account = eligible(loaded).find((item) => item.id === body.accountId);
      if (!account) throw new ApiError(404, "Investment account unavailable.");
      const first = dates.at(-1)!;
      if (dates[0] > loaded.input.asOf || first < addDays(loaded.input.asOf, -3653)) throw new ApiError(400, "Choose valuation dates within the last ten years.");
      const [snapshot] = await db.query<{ statement_date: string }>("SELECT statement_date FROM brokerage_position_dates WHERE account_id=$1", [account.id]);
      if (snapshot && first < snapshot.statement_date) throw new ApiError(409, "The selected dates precede the recorded opening positions.");
      const [unsupported] = await db.query(`SELECT 1 FROM lot_sales s JOIN holdings h ON h.id=s.holding_id
        WHERE h.account_id=$1 AND s.sold_on>$2 AND s.id NOT LIKE 'trade-sale-%'
        UNION ALL SELECT 1 FROM corporate_actions e JOIN holdings h ON h.id=e.holding_id
        WHERE h.account_id=$1 AND e.effective_date>$2 AND e.reversed_at IS NULL AND e.kind='split' LIMIT 1`, [account.id, first]);
      if (unsupported) throw new ApiError(409, "A split or manually recorded sale falls in this reconstruction. Use statement valuations for the affected dates.");
      const holdings = await db.query<{ symbol: string; currency: string; quantity: string }>("SELECT symbol,currency,quantity FROM holdings WHERE account_id=$1",
        [account.id]);
      const quantities = new Map<string, number>();
      for (const row of holdings) {
        const symbol = row.symbol.toUpperCase();
        const quantity = multiplyDecimalByMinor(row.quantity, 1_000_000);
        if (row.currency !== account.currency || quantities.has(symbol) || quantity < 0 || !/^\d+(\.\d{1,6})?$/.test(row.quantity)) {
          throw new ApiError(409, "Reconstruction requires unique holdings in the account currency with up to six decimal places.");
        }
        quantities.set(symbol, quantity);
      }
      const history = await db.query<{ result_json: string }>(`SELECT result_json FROM brokerage_trades WHERE account_id=$1 AND trade_date>$2
        ORDER BY trade_date DESC,reference DESC LIMIT 10001`, [account.id, first]);
      if (history.length > 10000) throw new ApiError(400, "Choose a smaller reconstruction range.");
      const trades = history.map((row) => z.object({ symbol: key, date: z.string().refine(isIsoDate), quantityMicro: z.number().int().positive(),
        side: z.enum(["buy", "sell"]) }).parse(JSON.parse(row.result_json)));
      const symbols = [...new Set([...quantities.keys(), ...trades.map((trade) => trade.symbol)])];
      if (!symbols.length || symbols.length > 100) throw new ApiError(409, "Use an account with between one and 100 holdings or traded symbols.");
      const prices = await db.query<{ symbol: string; date: string; price_minor: number }>(`SELECT DISTINCT ON (upper(symbol),left(as_of,10))
        upper(symbol) AS symbol,left(as_of,10) AS date,price_minor FROM quotes
        WHERE household_id=$1 AND currency=$2 AND upper(symbol)=ANY($3::text[]) AND as_of>=$4 AND as_of<$5
        ORDER BY upper(symbol),left(as_of,10),as_of DESC,saved_sequence DESC LIMIT 20001`,
      [hid, account.currency, symbols, addDays(first, -7), addDays(dates[0], 1)]);
      if (prices.length > 20000) throw new ApiError(400, "Choose fewer years of quote history.");
      const quotes = new Map(prices.map((row) => [`${row.symbol}|${row.date}`, row.price_minor]));
      const privateCloses = await db.query<{ symbol: string; date: string; price_minor: number }>(`SELECT symbol,date,price_minor FROM portfolio_historical_closes
        WHERE account_id=$1 AND user_id=$2 AND currency=$3 AND symbol=ANY($4::text[]) AND date BETWEEN $5 AND $6 LIMIT 20001`,
      [account.id, me.id, account.currency, symbols, addDays(first, -7), dates[0]]);
      if (privateCloses.length > 20000) throw new ApiError(400, "Choose fewer years of quote history.");
      for (const row of privateCloses) quotes.set(`${row.symbol}|${row.date}`, row.price_minor);
      const points = [], missing = [];
      const posted = loaded.balanceTransactions.filter((row) => row.bankStatus === "posted");
      let cursor = 0;
      for (const date of dates) {
        while (trades[cursor] && trades[cursor].date > date) {
          const undoDate = trades[cursor].date;
          while (trades[cursor]?.date === undoDate) {
            const trade = trades[cursor++];
            quantities.set(trade.symbol, (quantities.get(trade.symbol) ?? 0) + trade.quantityMicro * (trade.side === "buy" ? -1 : 1));
          }
          if ([...quantities.values()].some((qty) => qty < 0 || !Number.isSafeInteger(qty))) {
            throw new ApiError(409, "The trade history cannot be reconciled to current holdings.");
          }
        }
        let market = 0;
        const unknown = [];
        for (const [symbol, qty] of quantities) {
          if (!qty) continue;
          let quote: number | undefined;
          for (let i = 0; i <= 7 && quote == null; i++) quote = quotes.get(`${symbol}|${addDays(date, -i)}`);
          if (quote == null) unknown.push(symbol);
          else market += multiplyDecimalByMinor((qty / 1_000_000).toFixed(6), quote);
        }
        const cash = body.includeCash ? displayBalance(account, posted, date) : 0;
        const total = market + cash;
        if (unknown.length || !Number.isSafeInteger(total) || total < 0 || total > 1e13) missing.push({ date, symbols: unknown });
        else points.push({ date, total, market, cash });
      }
      return { points: points.reverse(), missing: missing.reverse(), currency: account.currency };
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
