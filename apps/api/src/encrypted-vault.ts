import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError, loadSpace, lockHousehold, type Actor } from "./finance.js";

export function mountEncryptedVault(app: Hono, db: Database, actor: (c: Context) => Promise<Actor>) {
  const route = "/api/households/:hid/encrypted-vault";
  const envelope = z.object({ format: z.literal(1), owner: z.string().uuid(), space: z.string().uuid(), iv: z.string().regex(/^[\w-]{16}$/),
    ciphertext: z.string().min(23).max(900000).regex(/^[\w-]+$/) });
  app.use(route, bodyLimit({ maxSize: 920000 }));
  async function scope(c: Context) {
    const me = await actor(c);
    const hid = c.req.param("hid")!;
    const loaded = await loadSpace(db, me, hid, c.req.query("spaceId"));
    c.header("Cache-Control", "no-store");
    return { hid, me, loaded, key: [me.id, hid, loaded.spaceId] };
  }
  app.get(route, async (c) => {
    const access = await scope(c);
    const [row] = await db.query<{ version: number; envelope: string | null; updated_at: string }>(
      "SELECT version,envelope,updated_at FROM encrypted_workspace_vaults WHERE user_id=$1 AND household_id=$2 AND space_id=$3", access.key);
    return c.json({ version: row?.version ?? 0, envelope: row?.envelope ? JSON.parse(row.envelope) : null, updatedAt: row?.updated_at ?? null });
  });
  app.put(route, async (c) => {
    const body = z.object({ version: z.number().int().min(0).max(2147483646), envelope: envelope.nullable() }).parse(await c.req.json());
    return c.json(await db.tx(async () => {
      const { hid, me, loaded, key } = await scope(c);
      await lockHousehold(db,hid);
      await loadSpace(db,me,hid,loaded.spaceId);
      if (body.envelope && (body.envelope.owner !== me.id || body.envelope.space !== loaded.spaceId)) {
        throw new ApiError(400,"The encrypted vault belongs to another budget space or user.");
      }
      const [prior] = await db.query<{ version: number }>("SELECT version FROM encrypted_workspace_vaults WHERE user_id=$1 AND household_id=$2 AND space_id=$3",key);
      if ((prior?.version ?? 0) !== body.version) throw new ApiError(409,"The cloud vault changed on another device. Load its current version before saving.");
      const [stored] = await db.query<{ version: number }>(`INSERT INTO encrypted_workspace_vaults(user_id,household_id,space_id,version,envelope,updated_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,household_id,space_id) DO UPDATE SET version=EXCLUDED.version,envelope=EXCLUDED.envelope,
        updated_at=EXCLUDED.updated_at RETURNING version`, [...key,body.version+1,body.envelope ? JSON.stringify(body.envelope) : null,nowIso()]);
      return stored;
    }));
  });
}
