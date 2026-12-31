import type { Hono, Context } from "hono";
import { z } from "zod";
import type { Database } from "../db.js";
import { id, nowIso, sha256 } from "../crypto.js";
import { ApiError, type Actor, assertWrite, audit, canSeeAccount, lockHousehold, requireMember } from "../finance.js";
import { claimSimplefin, simplefinTransactions, type SimplefinAccount } from "./simplefin.js";
import { providerKey, sealProviderSecret } from "./secrets.js";
import { pollBankHistory, refreshBankHistory } from "./bank-sync.js";

type Importer = (actor: Pick<Actor, "id">, householdId: string, body: Record<string, unknown>) => Promise<{ id?: string }>;
type SourceRow = ReturnType<typeof simplefinTransactions>[number];
type PostingRule = { id: string; external_account_id: string; account_id: string; payee: string; type: "expense" | "income"; starts_after: string };
const note = "Posted transactions only. Review transfers and refunds before importing. Bank balances are reference figures and do not replace your ledger balance. Missing rows are never treated as deletions.";

export function mountBankRoutes(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, insert: Importer) {
  app.get("/api/households/:hid/accounts", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      await requireMember(db, me.id, hid);
      const rows = await db.query(`SELECT a.id, a.name, a.currency, a.kind, a.visibility, a.owner_user_id, s.kind AS space_kind, s.owner_user_id AS space_owner FROM accounts a JOIN spaces s ON s.id = a.space_id AND s.household_id = a.household_id WHERE a.household_id = $1 AND a.archived = 0 ORDER BY a.display_order, a.name, a.id`, [hid]);
      return { accounts: rows.filter((row) => canSeeAccount(me.id, { visibility: String(row.visibility), owner_user_id: row.owner_user_id == null ? null : String(row.owner_user_id) }) && !(row.space_kind === "personal" && row.space_owner && row.space_owner !== me.id)).map((row) => ({ id: row.id, name: row.name, currency: row.currency, kind: row.kind })) };
    }));
  });
  async function link(userId: string, hid: string, linkId: string) {
    await requireMember(db, userId, hid);
    const rows = await db.query(`SELECT * FROM bank_links WHERE id = $1 AND household_id = $2 AND user_id = $3 AND revoked_at IS NULL`, [linkId, hid, userId]);
    if (!rows[0]) throw new ApiError(404, "Bank connection not found.");
    return rows[0];
  }
  async function target(userId: string, hid: string, accountId: string, currency: string) {
    const rows = await db.query(`SELECT * FROM accounts WHERE id = $1 AND household_id = $2 AND archived = 0`, [accountId, hid]);
    const row = rows[0];
    if (!row || !canSeeAccount(userId, { visibility: String(row.visibility), owner_user_id: row.owner_user_id == null ? null : String(row.owner_user_id) })) throw new ApiError(404, "Account not found.");
    const spaces = await db.query(`SELECT kind, owner_user_id FROM spaces WHERE id = $1 AND household_id = $2`, [row.space_id, hid]);
    if (!spaces[0] || (spaces[0].kind === "personal" && spaces[0].owner_user_id != null && spaces[0].owner_user_id !== userId)) throw new ApiError(404, "Account not found.");
    if(row.visibility==="shared"&&(await db.query(`SELECT 1 FROM encrypted_shared_ledgers WHERE household_id=$1 AND space_id=$2 AND primary_enabled`,
      [hid,row.space_id])).length) throw new ApiError(400,"Use the encrypted budget's bank sync for this account.");
    if (row.currency !== currency) throw new ApiError(400, "The bank and ledger account currencies must match.");
    return row;
  }
  async function classify(linkId: string, externalAccountId: string, row: SourceRow) {
    const saved = await db.query(`SELECT r.transaction_id, r.fingerprint FROM bank_imported_rows r JOIN bank_links previous ON previous.id = r.link_id JOIN bank_links current ON current.id = $1 WHERE previous.household_id = current.household_id AND previous.user_id = current.user_id AND r.external_account_id = $2 AND r.external_id = $3 ORDER BY previous.created_at DESC LIMIT 1`, [linkId, externalAccountId, row.externalId]);
    return saved[0] ? saved[0].fingerprint === sha256(JSON.stringify(row)) ? "imported" : "changed" : "new";
  }
  async function openingDate(hid: string, accountId: string) {
    const [opening] = await db.query<{ date: string }>("SELECT date FROM transactions WHERE household_id=$1 AND account_id=$2 AND type='opening' AND deleted=0 ORDER BY date DESC LIMIT 1", [hid, accountId]);
    return opening?.date ?? "";
  }
  async function previewAccount(userId: string, linkId: string, previewId: string, externalAccountId: string) {
    const [preview] = await db.query("SELECT payload, created_at FROM bank_previews WHERE id=$1 AND link_id=$2 AND user_id=$3", [previewId, linkId, userId]);
    if (!preview || Date.now() - Date.parse(String(preview.created_at)) > 15 * 60000) throw new ApiError(409, "This bank preview expired. Load a new preview before importing.");
    const account = (JSON.parse(String(preview.payload)).accounts as SimplefinAccount[]).find((a) => a.id === externalAccountId);
    if (!account) throw new ApiError(400, "Choose an account from this preview.");
    return account;
  }
  async function postRow(me: Pick<Actor, "id">, hid: string, linkId: string, externalAccountId: string, accountId: string, row: SourceRow, details: Record<string, unknown>) {
    const external = `simplefin:${sha256(JSON.stringify([hid, me.id, externalAccountId, row.externalId]))}`;
    const [destination] = await db.query<{space_id:string}>("SELECT space_id FROM accounts WHERE id=$1 AND household_id=$2",[accountId,hid]);
    if(!destination)throw new ApiError(404,"Account unavailable.");
    const created = await insert(me, hid, { spaceId:destination.space_id,date: row.date, accountId, amountMinor: row.amountMinor, payee: row.payee, bankStatus: "posted", providerTransactionId: external, opId: external, splits: [], ...details });
    if (!created.id) throw new ApiError(409, "This transaction could not be imported.");
    await db.query("INSERT INTO bank_imported_rows (link_id, external_account_id, external_id, transaction_id, fingerprint) VALUES ($1,$2,$3,$4,$5)", [linkId, externalAccountId, row.externalId, created.id, sha256(JSON.stringify(row))]);
  }

  app.get("/api/households/:hid/providers/simplefin", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    await requireMember(db, me.id, hid);
    const links = await db.query(`SELECT b.id,b.label,b.created_at,b.last_fetch_at,b.cache_fetched_at,b.cache_json,
      s.enabled_at AS auto_enabled_at,s.next_attempt_at,s.last_attempt_at,s.last_error
      FROM bank_links b LEFT JOIN bank_background_sync s ON s.link_id=b.id
      WHERE b.household_id=$1 AND b.user_id=$2 AND b.revoked_at IS NULL ORDER BY b.created_at`, [hid, me.id]);
    c.header("Cache-Control", "no-store");
    const rules = await db.query(`SELECT r.id,r.link_id,r.payee,r.type,r.starts_after,r.posted_count,a.name AS account_name,a.archived
      FROM bank_posting_rules r JOIN bank_links b ON b.id=r.link_id JOIN accounts a ON a.id=r.account_id
      JOIN spaces s ON s.id=a.space_id AND s.household_id=a.household_id
      WHERE b.household_id=$1 AND b.user_id=$2 AND b.revoked_at IS NULL
        AND (a.visibility<>'private' OR a.owner_user_id=$2)
        AND (s.kind<>'personal' OR s.owner_user_id IS NULL OR s.owner_user_id=$2)
      ORDER BY r.starts_after,r.id`, [hid, me.id]);
    return c.json({ configured: /^[0-9a-f]{64}$/i.test(process.env.BUDGETCENTS_PROVIDER_KEY ?? ""), links:links.map(({cache_json,...link})=>{
      let latestPosted:string|null=null, warningCount=0;
      try {
        const data=JSON.parse(String(cache_json??"{}")) as {accounts?:SimplefinAccount[];warnings?:string[]};
        warningCount=data.warnings?.length??0;
        for(const a of data.accounts??[]) for(const t of a.transactions){
          if(!t.pending && t.posted>0 && Number.isFinite(t.posted)){
            const date=new Date(t.posted*1000).toISOString().slice(0,10);
            if(!latestPosted || date>latestPosted)latestPosted=date;
          }
        }
      } catch {warningCount=1;}
      return {...link,latestPosted,warningCount};
    }), rules, note });
  });
  app.post("/api/households/:hid/providers/simplefin/:id/posting-rules", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid"); const linkId = c.req.param("id");
    const body = z.object({ previewId: z.string(), externalAccountId: z.string(), accountId: z.string(), exampleId: z.string(), type: z.enum(["income", "expense"]), consent: z.literal(true) }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      assertWrite(await requireMember(db, me.id, hid));
      await link(me.id, hid, linkId);
      if (!(await db.query("SELECT 1 FROM bank_background_sync WHERE link_id=$1", [linkId])).length) throw new ApiError(409, "Enable background refresh before adding posting rules.");
      const account = await previewAccount(me.id, linkId, body.previewId, body.externalAccountId);
      await target(me.id, hid, body.accountId, account.currency);
      const example = simplefinTransactions(account).find((row) => row.externalId === body.exampleId);
      if (!example || !example.payee.trim() || !example.amountMinor || (example.amountMinor < 0) !== (body.type === "expense")) throw new ApiError(400, "Choose a posted example with a payee and matching direction.");
      const [count] = await db.query<{ total: number }>("SELECT count(*)::int AS total FROM bank_posting_rules WHERE link_id=$1", [linkId]);
      if (count.total >= 50) throw new ApiError(400, "This feed already has 50 posting rules.");
      const startsAfter = [nowIso().slice(0, 10), example.date, await openingDate(hid, body.accountId)].sort().at(-1)!;
      const [saved] = await db.query(`INSERT INTO bank_posting_rules(id,link_id,external_account_id,account_id,payee,type,starts_after)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(link_id,external_account_id,payee,type) DO NOTHING RETURNING id`,
      [id(), linkId, account.id, body.accountId, example.payee, body.type, startsAfter]);
      if (!saved) throw new ApiError(409, "A rule already exists for this bank account, payee and direction. Remove it to change the destination.");
      return { id: saved.id, startsAfter };
    }), 201);
  });
  app.delete("/api/households/:hid/providers/simplefin/:id/posting-rules/:ruleId", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid"); const linkId = c.req.param("id");
    await db.tx(async () => {
      await lockHousehold(db, hid);
      await link(me.id, hid, linkId);
      await db.query("DELETE FROM bank_posting_rules WHERE id=$1 AND link_id=$2", [c.req.param("ruleId"), linkId]);
    });
    return c.json({ removed: true });
  });
  app.post("/api/households/:hid/providers/simplefin/:id/background", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid"); const linkId = c.req.param("id");
    const { enabled } = z.object({ enabled: z.boolean() }).parse(await c.req.json());
    await db.tx(async () => {
      await lockHousehold(db, hid);
      if (enabled) {
        assertWrite(await requireMember(db, me.id, hid));
        providerKey();
      }
      await link(me.id, hid, linkId);
      if (enabled) {
        const next = nowIso();
        await db.query("INSERT INTO bank_background_sync(link_id,enabled_at,next_attempt_at) VALUES($1,$2,$2) ON CONFLICT(link_id) DO NOTHING", [linkId, next]);
      } else await db.query("DELETE FROM bank_background_sync WHERE link_id=$1", [linkId]);
    });
    return c.json({ enabled });
  });
  app.post("/api/households/:hid/providers/simplefin/connect", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    assertWrite(await requireMember(db, me.id, hid));
    const body = z.object({ setupToken: z.string().min(20).max(2000), label: z.string().min(1).max(80), consent: z.literal(true) }).parse(await c.req.json());
    providerKey();
    const access = await claimSimplefin(body.setupToken);
    const linkId = id();
    await db.tx(async () => {
      await lockHousehold(db, hid);
      assertWrite(await requireMember(db, me.id, hid));
      await db.query(`INSERT INTO bank_links (id, household_id, user_id, label, secret, created_at) VALUES ($1,$2,$3,$4,$5,$6)`, [linkId, hid, me.id, body.label, sealProviderSecret(access, `${hid}:${me.id}:${linkId}`), nowIso()]);
      await db.query("INSERT INTO bank_background_sync(link_id,enabled_at,next_attempt_at) VALUES($1,$2,$2)",[linkId,nowIso()]);
      await audit(db, hid, me.id, "bank.connect", "Connected a bank data feed. No money moved.", "connection", linkId, { visibility: "private", ownerUserId: me.id });
    });
    return c.json({ id: linkId, note: "Connected. Preview bank history and choose a ledger account before importing." }, 201);
  });
  app.post("/api/households/:hid/providers/simplefin/:id/preview", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    const current = await link(me.id, hid, c.req.param("id"));
    const refresh = c.req.query("saved") === "1"
      ? current.cache_json && current.cache_fetched_at ? { data: JSON.parse(String(current.cache_json)) as { accounts: SimplefinAccount[]; warnings: string[] }, fetchedAt: String(current.cache_fetched_at), cached: true } : null
      : await refreshBankHistory(db, hid, me.id, String(current.id));
    if (!refresh?.data) throw new ApiError(409, "No completed bank refresh is available yet.");
    const { data, fetchedAt, cached } = refresh;
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      await link(me.id, hid, String(current.id));
      const previewId = id();
      await db.query(`INSERT INTO bank_previews (id, link_id, user_id, payload, created_at) VALUES ($1,$2,$3,$4,$5)`, [previewId, current.id, me.id, JSON.stringify(data), nowIso()]);
      const accounts = [];
      for (const account of data.accounts as SimplefinAccount[]) {
        const rows = [];
        for (const row of simplefinTransactions(account)) rows.push({ ...row, status: await classify(String(current.id), account.id, row) });
        rows.sort((a, b) => b.date.localeCompare(a.date) || a.externalId.localeCompare(b.externalId));
        accounts.push({ externalAccountId: account.id, name: account.name, currency: account.currency, referenceBalance: account.balance, balanceDate: account["balance-date"], rows });
      }
      return { previewId, accounts, warnings: data.warnings, cached, fetchedAt, note, expiresInMinutes: 15 };
    }));
  });
  app.post("/api/households/:hid/providers/simplefin/:id/import", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    const body = z.object({ previewId: z.string(), externalAccountId: z.string(), accountId: z.string(), rows: z.array(z.object({ externalId: z.string(), type: z.enum(["income", "expense", "refund", "transfer"]), counterAccountId: z.string().optional(), refundOfId: z.string().optional() })).min(1).max(5000) }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      assertWrite(await requireMember(db, me.id, hid));
      const current = await link(me.id, hid, c.req.param("id"));
      const account = await previewAccount(me.id, String(current.id), body.previewId, body.externalAccountId);
      await target(me.id, hid, body.accountId, account.currency);
      const rows = simplefinTransactions(account);
      let imported = 0; let duplicates = 0;
      if (new Set(body.rows.map((r) => r.externalId)).size !== body.rows.length) throw new ApiError(400, "Select each bank transaction once.");
      for (const selected of body.rows) {
        const row = rows.find((r) => r.externalId === selected.externalId);
        if (!row) throw new ApiError(400, "Select a transaction from this preview.");
        const status = await classify(String(current.id), account.id, row);
        if (status === "imported") { duplicates++; continue; }
        if (status === "changed") throw new ApiError(409, "The bank changed an imported transaction. Review the existing register entry; it was not overwritten.");
        if (selected.type === "transfer") {
          if (!selected.counterAccountId || selected.counterAccountId === body.accountId) throw new ApiError(400, "Choose the other account for this transfer.");
          await target(me.id, hid, selected.counterAccountId, account.currency);
        }
        if (selected.type === "refund" && !selected.refundOfId) throw new ApiError(400, "Link the refund to its original expense.");
        await postRow(me, hid, String(current.id), account.id, body.accountId, row, { type: selected.type, counterAccountId: selected.counterAccountId, refundOfId: selected.refundOfId });
        imported++;
      }
      await audit(db, hid, me.id, "bank.import", "Confirmed a bank import.", "account", body.accountId);
      return { imported, duplicates, note: "Selected posted transactions were imported once. Your opening balance was not changed." };
    }));
  });
  app.post("/api/households/:hid/providers/simplefin/:id/revoke", async (c) => {
    const me = await actor(c); const hid = c.req.param("hid");
    await db.tx(async () => {
      await lockHousehold(db, hid);
      const current = await link(me.id, hid, c.req.param("id"));
      await db.query(`UPDATE bank_links SET revoked_at = $1, secret = '', cache_json = NULL, cache_fetched_at = NULL WHERE id = $2`, [nowIso(), current.id]);
      await db.query("DELETE FROM bank_background_sync WHERE link_id=$1", [current.id]);
      await db.query(`DELETE FROM bank_previews WHERE link_id = $1`, [current.id]);
    });
    return c.json({ note: "Local bank access was removed. Revoke the token in SimpleFIN too. Imported transactions remain in your ledger." });
  });

  return (options: { now?: Date; request?: typeof fetch } = {}) => pollBankHistory(db, {
    ...options,
    async post({ hid, userId, linkId }, data, fetchedAt) {
      const rules = await db.query<PostingRule>("SELECT * FROM bank_posting_rules WHERE link_id=$1", [linkId]);
      for (const account of data.accounts) {
        const matching = rules.filter((rule) => rule.external_account_id === account.id);
        if (data.accounts.filter((source) => source.id === account.id).length !== 1) continue;
        // A prior confirmed import is authoritative; conflicting destinations are never inferred.
        const destinations = await db.query<{account_id:string}>(`SELECT DISTINCT t.account_id FROM bank_imported_rows r JOIN bank_links b ON b.id=r.link_id JOIN transactions t ON t.id=r.transaction_id WHERE b.household_id=$1 AND b.user_id=$2 AND r.external_account_id=$3 AND t.deleted=0`,[hid,userId,account.id]);
        const candidateIds = new Set(destinations.map(d=>d.account_id));
        const rows = simplefinTransactions(account);
        const ids = new Map<string, number>();
        const dailyAmounts = new Map<string, number>();
        for (const row of rows) {
          ids.set(row.externalId, (ids.get(row.externalId) ?? 0) + 1);
          const key = `${row.date}:${Math.abs(row.amountMinor)}`;
          dailyAmounts.set(key, (dailyAmounts.get(key) ?? 0) + 1);
        }
        if(candidateIds.size===1 && matching.every(rule=>candidateIds.has(rule.account_id))){
          const accountId=[...candidateIds][0];
          try{
            await target(userId,hid,accountId,account.currency);
            const opening=await openingDate(hid,accountId);
            for(const row of rows){
              if(matching.some(rule=>rule.payee===row.payee))continue;
              if(!row.externalId||ids.get(row.externalId)!==1||!row.amountMinor||row.date<=opening||row.date>fetchedAt.slice(0,10)||dailyAmounts.get(`${row.date}:${Math.abs(row.amountMinor)}`)!==1)continue;
              if(/\b(transfer|xfer|refund|reimbursement|credit card payment|card payment|loan payment|reversal)\b/i.test(row.payee))continue;
              if(row.amountMinor>0&&!/\b(payroll|salary|direct deposit)\b/i.test(row.payee))continue;
              if(await classify(linkId,account.id,row)!=="new")continue;
              if((await db.query("SELECT 1 FROM transactions WHERE household_id=$1 AND deleted=0 AND date=$2 AND ((account_id=$3 AND abs(amount_minor)=$4) OR (counter_account_id=$3 AND abs(amount_minor)=$4)) LIMIT 1",[hid,row.date,accountId,Math.abs(row.amountMinor)])).length)continue;
              await postRow({id:userId},hid,linkId,account.id,accountId,row,{type:row.amountMinor<0?"expense":"income",reviewStatus:"needs_review"});
            }
          }catch(error){if(!(error instanceof ApiError&&[400,404].includes(error.status)))throw error;}
        }
        for (const rule of matching) {
          try { await target(userId, hid, rule.account_id, account.currency); }
          catch (error) {
            if (error instanceof ApiError && [400, 404].includes(error.status)) continue;
            throw error;
          }
          const opening = await openingDate(hid, rule.account_id);
          let posted = 0;
          for (const row of rows) {
            if (!row.externalId || ids.get(row.externalId) !== 1 || !row.amountMinor || row.payee !== rule.payee ||
              (row.amountMinor < 0) !== (rule.type === "expense") || row.date <= rule.starts_after ||
              row.date <= opening || row.date > fetchedAt.slice(0, 10) ||
              dailyAmounts.get(`${row.date}:${Math.abs(row.amountMinor)}`) !== 1) continue;
            if (await classify(linkId, account.id, row) !== "new") continue;
            const possibleDuplicate = await db.query(`SELECT 1 FROM transactions WHERE household_id=$1 AND deleted=0 AND date=$2
              AND ((account_id=$3 AND abs(amount_minor)=$4) OR (counter_account_id=$3 AND abs(amount_minor)=$4))
              LIMIT 1`, [hid, row.date, rule.account_id, Math.abs(row.amountMinor)]);
            if (possibleDuplicate.length) continue;
            await postRow({ id: userId }, hid, linkId, account.id, rule.account_id, row, { type: rule.type });
            posted++;
          }
          if (posted) await db.query("UPDATE bank_posting_rules SET posted_count=posted_count+$1 WHERE id=$2", [posted, rule.id]);
        }
      }
    },
  });
}
