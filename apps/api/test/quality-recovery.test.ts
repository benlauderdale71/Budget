import { PGlite } from "@electric-sql/pglite";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { migrate, wrapPglite, type Database } from "../src/db.js";
import { ensureDemo } from "../src/seed.js";

const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
async function ledger(db:Database) {
  return db.query("SELECT account_id, currency, count(*)::int AS n, sum(amount_minor)::text AS total FROM transactions WHERE deleted=0 GROUP BY account_id,currency ORDER BY account_id,currency");
}
it("restores a disposable database and receipt, preserving ledger totals and detecting changed receipt bytes",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"bhq-restore-"));
  const pg=new PGlite();
  let db=wrapPglite(pg);
  try {
    await pg.waitReady;
    await migrate(db);
    await ensureDemo(db);
    const receipt=Buffer.from("Fictional sample receipt");
    await writeFile(join(dir,"receipt"),receipt);
    await db.query("INSERT INTO attachments(id,household_id,filename,mime,size_bytes,storage_key,created_by,created_at) SELECT 'fixture',household_id,'receipt.txt','text/plain',$1,'receipt',user_id,'2026-12-25' FROM memberships LIMIT 1",[receipt.length]);
    await db.query("INSERT INTO receipt_drafts(id,household_id,attachment_id,status,content_sha256,created_at,updated_at) SELECT 'draft',household_id,id,'ready',$1,'2026-12-25','2026-12-25' FROM attachments WHERE id='fixture'",[digest(receipt)]);
    const before=await ledger(db);
    expect(before.length).toBeGreaterThan(0);
    await db.exec("DROP TABLE wallet_activity_history");
    const backup=await pg.dumpDataDir("none");
    await copyFile(join(dir,"receipt"),join(dir,"backup"));
    await db.close();
    const restored=new PGlite({loadDataDir:backup});
    db=wrapPglite(restored);
    await restored.waitReady;
    await migrate(db);
    await migrate(db);
    expect(await ledger(db)).toEqual(before);
    expect(await db.query("SELECT 1 FROM wallet_activity_history")).toEqual([]);
    const [draft]=await db.query("SELECT content_sha256 FROM receipt_drafts WHERE id='draft'");
    await copyFile(join(dir,"backup"),join(dir,"restored"));
    expect(digest(await readFile(join(dir,"restored")))).toBe(draft.content_sha256);
    expect(digest(Buffer.from("changed receipt"))).not.toBe(draft.content_sha256);
  } finally {
    await db.close();
    await rm(dir,{recursive:true,force:true});
  }
},60000);
