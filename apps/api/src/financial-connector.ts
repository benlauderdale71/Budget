import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { addDays, displayBalance } from "@budgetcents/domain";
import { z } from "zod";
import { id, nowIso, sha256 } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, audit, loadSpace, lockHousehold, type Actor } from "./finance.js";

const management = "/api/households/:hid/financial-read-keys";
const dataPath = "/api/v1/financial-data";
const mcpPath = "/api/v1/mcp";
const scopes = z.enum(["balances", "cash_flow"]);
type Scope = z.infer<typeof scopes>;
const describe: Record<Scope, string> = {
  balances: "Read book balances of visible accounts in the authorized budget space.",
  cash_flow: "Read the last 90 days of posted income and expenses as monthly totals by currency.",
};
const versions = new Set(["2025-11-25", "2025-06-18"]);
const rpc = z.object({ jsonrpc: z.literal("2.0"), method: z.string().max(100), id: z.union([z.string().max(180), z.number().finite()]).optional(), params: z.record(z.string(), z.unknown()).optional() });
type Key = { id: string; household_id: string; space_id: string; owner_id: string; scopes_json: string };

export function mountFinancialConnector(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>, limit: (key: string, max: number) => void) {
  async function owner(c: Context, hid: string) {
    const me = await actor(c);
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    const [user] = await db.query("SELECT id FROM users WHERE id=$1 AND email_verified_at IS NOT NULL AND deleted_at IS NULL", [me.id]);
    if (!user) throw new ApiError(403, "Verify your email before managing financial connectors.");
    return { me, space: loaded.spaceId };
  }
  app.get(management, async (c) => {
    const hid = c.req.param("hid");
    const { me, space } = await owner(c, hid);
    c.header("Cache-Control", "no-store");
    const entries = await db.query<{ scopes_json: string }>(`SELECT id,label,scopes_json,created_at,expires_at,last_used_at FROM financial_read_keys
      WHERE household_id=$1 AND owner_id=$2 AND space_id=$3 AND expires_at>$4 ORDER BY created_at DESC`, [hid, me.id, space, nowIso()]);
    return c.json({ dataPath, mcpPath, entries: entries.map(({ scopes_json, ...key }) => ({ ...key, scopes: JSON.parse(scopes_json) })) });
  });
  app.post(management, bodyLimit({ maxSize: 4096 }), async (c) => {
    const hid = c.req.param("hid");
    const body = z.object({ label: z.string().trim().min(1).max(70), scopes: z.array(scopes).min(1).max(2),
      days: z.number().int().min(1).max(30), consent: z.literal(true),
    }).parse(await c.req.json());
    c.header("Cache-Control", "no-store");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { me, space } = await owner(c, hid);
      const now = nowIso();
      await db.query("DELETE FROM financial_read_keys WHERE household_id=$1 AND owner_id=$2 AND expires_at<=$3", [hid, me.id, now]);
      const [count] = await db.query<{ total: number }>("SELECT count(*)::int AS total FROM financial_read_keys WHERE household_id=$1 AND owner_id=$2", [hid, me.id]);
      if (count.total >= 10) throw new ApiError(409, "Revoke an existing key before creating another.");
      const key = `bhq_data_${randomBytes(32).toString("base64url")}`;
      const keyId = id();
      const expiresAt = new Date(Date.parse(now) + body.days * 86400000).toISOString();
      await db.query(`INSERT INTO financial_read_keys(id,household_id,space_id,owner_id,token_hash,label,scopes_json,expires_at,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [keyId, hid, space, me.id, sha256(key), body.label, JSON.stringify([...new Set(body.scopes)]), expiresAt, now]);
      await audit(db, hid, me.id, "connector.key.issue", "Issued a scoped financial connector key.", "space", space, { visibility: "private", ownerUserId: me.id });
      return { key, expiresAt, dataPath, mcpPath };
    }), 201);
  });
  app.delete(`${management}/:id`, async (c) => {
    const hid = c.req.param("hid");
    return c.json(await db.tx(async () => {
      await lockHousehold(db, hid);
      const { me, space } = await owner(c, hid);
      await db.query("DELETE FROM financial_read_keys WHERE id=$1 AND household_id=$2 AND owner_id=$3 AND space_id=$4", [c.req.param("id"), hid, me.id, space]);
      return { revoked: true };
    }));
  });

  async function useKey<T>(c: Context, work: (key: Key, allowed: Scope[]) => Promise<T>) {
    const raw = c.req.header("Authorization")?.match(/^Bearer (bhq_data_[A-Za-z0-9_-]{43})$/i)?.[1];
    const invalid = () => new ApiError(401, "A valid financial connector key is required.");
    c.header("Cache-Control", "no-store");
    c.header("Vary", "Authorization");
    if (!raw) throw invalid();
    const hash = sha256(raw);
    const [hint] = await db.query<{ household_id: string }>("SELECT household_id FROM financial_read_keys WHERE token_hash=$1", [hash]);
    if (!hint) throw invalid();
    return db.tx(async () => {
      await lockHousehold(db, hint.household_id);
      const [key] = await db.query<Key>(`SELECT k.* FROM financial_read_keys k
        JOIN users u ON u.id=k.owner_id AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
        JOIN memberships m ON m.user_id=k.owner_id AND m.household_id=k.household_id
        JOIN spaces s ON s.id=k.space_id AND s.household_id=k.household_id
        WHERE k.token_hash=$1 AND k.expires_at>$2 AND (s.kind<>'personal' OR s.owner_user_id IS NULL OR s.owner_user_id=k.owner_id)`, [hash, nowIso()]);
      if (!key) throw invalid();
      limit(`financial-read-key:${key.id}`, 30);
      const result = await work(key, z.array(scopes).parse(JSON.parse(key.scopes_json)));
      await db.query("UPDATE financial_read_keys SET last_used_at=$1 WHERE id=$2", [nowIso(), key.id]);
      return result;
    });
  }
  async function read(key: Key, scope: Scope) {
    const reader: Actor = { id: key.owner_id, email: "", displayName: "", locale: "en-US", timeZone: "UTC", theme: "", privacyMode: false, aiEnabled: false, weekStart: 0 };
    const loaded = await loadSpace(db, reader, key.household_id, key.space_id);
    const accounts = loaded.input.accounts.filter((row) => row.spaceId === loaded.spaceId && !row.archived && loaded.visibleAccountIds.has(row.id));
    const asOf = loaded.input.asOf;
    if (scope === "balances") return { asOf, accounts: accounts.map((account) => ({ name: account.name, kind: account.kind, currency: account.currency,
      balanceMinor: displayBalance(account, loaded.balanceTransactions, asOf),
    })) };
    const start = addDays(asOf, -89);
    const visible = new Set(accounts.map((row) => row.id));
    const totals = new Map<string, { month: string; currency: string; incomeMinor: number; expenseMinor: number }>();
    for (const txn of loaded.input.transactions) {
      if (txn.deleted || txn.bankStatus !== "posted" || txn.excludeFromReports || !visible.has(txn.accountId) ||
        (txn.type !== "income" && txn.type !== "expense" && txn.type !== "refund" && txn.type !== "reimbursement") || txn.date < start || txn.date > asOf) continue;
      const month = txn.date.slice(0, 7);
      const group = `${month}:${txn.currency}`;
      const totalsRow = totals.get(group) ?? { month, currency: txn.currency, incomeMinor: 0, expenseMinor: 0 };
      if (txn.type === "income") totalsRow.incomeMinor += txn.amountMinor;
      else totalsRow.expenseMinor -= txn.amountMinor;
      totals.set(group, totalsRow);
    }
    return { start, asOf, months: [...totals.values()].sort((a, b) => a.month.localeCompare(b.month) || a.currency.localeCompare(b.currency)) };
  }
  app.get(`${dataPath}/:scope`, async (c) => {
    const scope = scopes.parse(c.req.param("scope"));
    return c.json(await useKey(c, (key, allowed) => {
      if (!allowed.includes(scope)) throw new ApiError(403, "This key does not authorize that data.");
      return read(key, scope);
    }));
  });
  app.get(mcpPath, (c) => c.body(null, 405, { Allow: "POST" }));
  app.post(mcpPath, bodyLimit({ maxSize: 16000 }), async (c) => {
    const origin = c.req.header("Origin");
    const configured = process.env.BUDGETCENTS_PUBLIC_URL;
    if (origin && (!configured || !URL.canParse(configured) || origin !== new URL(configured).origin)) throw new ApiError(403, "This connector does not accept that origin.");
    const version = c.req.header("MCP-Protocol-Version");
    if (version && !versions.has(version)) throw new ApiError(400, "Unsupported MCP protocol version.");
    const raw = await c.req.json().catch(() => null);
    const parsed = rpc.safeParse(raw);
    if (!parsed.success) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }, 400);
    const { method, params, id: requestId } = parsed.data;
    return useKey(c, async (key, allowed) => {
      if (requestId === undefined) return c.body(null, 202);
      const result = (value: unknown) => c.json({ jsonrpc: "2.0", id: requestId, result: value });
      const error = (code: number, message: string) => c.json({ jsonrpc: "2.0", id: requestId, error: { code, message } });
      if (method === "initialize") return result({ protocolVersion: typeof params?.protocolVersion === "string" && versions.has(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
        capabilities: { tools: {} }, serverInfo: { name: "budget-hq-pro", version: "1.0.0" } });
      if (method === "ping") return result({});
      if (method === "tools/list") return result({ tools: allowed.map((name) => ({
        name, description: describe[name], inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      })) });
      if (method !== "tools/call") return error(-32601, "Method unavailable");
      const tool = scopes.safeParse(params?.name);
      const args = z.object({}).strict().safeParse(params?.arguments ?? {});
      if (!tool.success || !allowed.includes(tool.data) || !args.success) return error(-32602, "This key cannot call that tool with those arguments.");
      const data = await read(key, tool.data);
      return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    });
  });
}
