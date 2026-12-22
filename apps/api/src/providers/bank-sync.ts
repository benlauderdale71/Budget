import type { Database } from "../db.js";
import { ApiError, canWrite, lockHousehold, requireMember } from "../finance.js";
import { fetchSimplefin } from "./simplefin.js";
import { openProviderSecret } from "./secrets.js";

type BankData = Awaited<ReturnType<typeof fetchSimplefin>>;
type BackgroundPosting = (scope: { hid: string; userId: string; linkId: string }, data: BankData, fetchedAt: string) => Promise<void>;
type Link = { id: string; household_id: string; user_id: string; secret: string; last_fetch_at: string | null; cache_json: string | null; cache_fetched_at: string | null };
const hour = 3_600_000;

async function activeLink(db: Database, linkId: string, hid: string, userId: string) {
  const [row] = await db.query<Link>(`SELECT b.* FROM bank_links b JOIN users u ON u.id=b.user_id
    WHERE b.id=$1 AND b.household_id=$2 AND b.user_id=$3 AND b.revoked_at IS NULL AND u.deleted_at IS NULL`, [linkId, hid, userId]);
  if (!row) throw new ApiError(404, "Bank connection not found.");
  return row;
}

export async function refreshBankHistory(db: Database, hid: string, userId: string, linkId: string, options: {
  background?: boolean; now?: Date; request?: typeof fetch; post?: BackgroundPosting;
} = {}) {
  const clock = options.now?.getTime() ?? Date.now();
  const startedAt = new Date(clock).toISOString();
  const reserve = await db.tx(async () => {
    await lockHousehold(db, hid);
    const member = await requireMember(db, userId, hid);
    const link = await activeLink(db, linkId, hid, userId);
    if (options.background) {
      const [sync] = await db.query<{ enabled_at: string; next_attempt_at: string }>("SELECT enabled_at,next_attempt_at FROM bank_background_sync WHERE link_id=$1", [linkId]);
      if (!canWrite(member.role) || !sync || sync.next_attempt_at > startedAt) return null;
      const afterLastFetch = link.last_fetch_at ? Date.parse(link.last_fetch_at) + hour : clock;
      if (afterLastFetch > clock) {
        await db.query("UPDATE bank_background_sync SET next_attempt_at=$1 WHERE link_id=$2", [new Date(afterLastFetch).toISOString(), linkId]);
        return null;
      }
      await db.query("UPDATE bank_background_sync SET last_attempt_at=$1,next_attempt_at=$2 WHERE link_id=$3", [startedAt, new Date(clock + hour).toISOString(), linkId]);
      await db.query("UPDATE bank_links SET last_fetch_at=$1 WHERE id=$2", [startedAt, linkId]);
      return { link, generation: sync.enabled_at } as const;
    }
    const cacheDate = link.cache_fetched_at;
    if (link.last_fetch_at && clock - Date.parse(link.last_fetch_at) < hour) {
      if (link.cache_json && cacheDate && clock - Date.parse(cacheDate) < hour) return { data: JSON.parse(link.cache_json) as BankData, fetchedAt: cacheDate, cached: true } as const;
      throw new ApiError(429, "Bank refresh is in progress or failed recently. Try again after one hour.");
    }
    await db.query("UPDATE bank_links SET last_fetch_at=$1 WHERE id=$2", [startedAt, linkId]);
    return { link, generation: null } as const;
  });
  if (!reserve) return null;
  if ("data" in reserve) return reserve;
  try {
    const end = Math.floor(clock / 1000);
    const data = await fetchSimplefin(openProviderSecret(reserve.link.secret, `${hid}:${userId}:${linkId}`), end - 90 * 86400, end, options.request);
    return await db.tx(async () => {
      await lockHousehold(db, hid);
      const member = await requireMember(db, userId, hid);
      const current = await activeLink(db, linkId, hid, userId);
      if (current.last_fetch_at !== startedAt) return null;
      if (reserve.generation) {
        if (!canWrite(member.role)) return null;
        const updated = await db.query("UPDATE bank_background_sync SET next_attempt_at=$1,last_error=NULL WHERE link_id=$2 AND enabled_at=$3 RETURNING link_id", [new Date(clock + 6 * hour).toISOString(), linkId, reserve.generation]);
        if (!updated.length) return null;
        if (!data.warnings.length) await options.post?.({ hid, userId, linkId }, data, startedAt);
        else await db.query("UPDATE bank_background_sync SET last_error=$1,next_attempt_at=$2 WHERE link_id=$3", ["The bank reported a warning. Review the saved refresh before importing.", new Date(clock+hour).toISOString(),linkId]);
      }
      await db.query("UPDATE bank_links SET cache_json=$1,cache_fetched_at=$2 WHERE id=$3", [JSON.stringify(data), startedAt, linkId]);
      return { data, fetchedAt: startedAt, cached: false };
    });
  } catch (error) {
    if (reserve.generation) {
      const message = error instanceof ApiError ? error.message : "The background bank refresh could not finish.";
      await db.query("UPDATE bank_background_sync SET last_error=$1 WHERE link_id=$2 AND enabled_at=$3 AND last_attempt_at=$4", [message, linkId, reserve.generation, startedAt]);
    }
    throw error;
  }
}

export async function pollBankHistory(db: Database, options: { now?: Date; request?: typeof fetch; post?: BackgroundPosting } = {}) {
  const now = options.now ?? new Date();
  const links = await db.query<{ id: string; household_id: string; user_id: string }>(`
    SELECT b.id,b.household_id,b.user_id FROM bank_background_sync s JOIN bank_links b ON b.id=s.link_id
    JOIN users u ON u.id=b.user_id JOIN memberships m ON m.user_id=b.user_id AND m.household_id=b.household_id
    WHERE s.next_attempt_at<=$1 AND b.revoked_at IS NULL AND u.deleted_at IS NULL AND m.role IN ('owner','admin','editor','contributor')
    ORDER BY s.next_attempt_at,b.id LIMIT 12`, [now.toISOString()]);
  let updated = 0;
  let failures = 0;
  for (const link of links) {
    try {
      if (await refreshBankHistory(db, link.household_id, link.user_id, link.id, { ...options, background: true, now })) updated++;
    } catch { failures++; }
  }
  return { updated, failures };
}
