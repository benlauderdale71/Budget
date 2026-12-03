import assert from "node:assert/strict";
import { test } from "node:test";
import { backupForDevice,createVaultKey,openBackup,openLedger,openVault,readLedgerBackup,sealBackup,sealLedger,sealVault } from "../src/vault-crypto.ts";

test("private vault uses a fresh nonce and rejects corrupted, wrong-key and cross-space copies", async()=>{
  const secret=createVaultKey();
  const text="Private budget note 🔒";
  const first=await sealVault("owner","space",text,secret);
  const second=await sealVault("owner","space",text,secret);
  assert.notEqual(first.iv,second.iv);
  assert.notEqual(first.ciphertext,second.ciphertext);
  assert.equal(await openVault(first,"owner","space",secret),text);
  await assert.rejects(openVault(first,"owner","space",createVaultKey()));
  await assert.rejects(openVault({...first,space:"other"},"owner","other",secret));
  await assert.rejects(openVault({...first,ciphertext:(first.ciphertext[0]==="A"?"B":"A")+first.ciphertext.slice(1)},"owner","space",secret));
});

test("ledger snapshots use their own authenticated format and can be opened on another approved device",async()=>{
  const key=createVaultKey(),source={entries:[{payee:"Private fixture"}]};
  const first=await sealLedger("owner","space",source,key),second=await sealLedger("owner","space",source,key);
  assert.notEqual(first.iv,second.iv);
  assert.deepEqual(await openLedger(first,"owner","space",key),source);
  await assert.rejects(openLedger(first,"owner","space",createVaultKey()));
  await assert.rejects(openLedger({...first,space:"another"},"owner","another",key));
  await assert.rejects(openVault({...first,format:1},"owner","space",key));
  await assert.rejects(sealLedger("owner","space","a".repeat(600_000),key),/600 KB/);
  const restored=await readLedgerBackup(new Blob([JSON.stringify(first)]));
  assert.deepEqual(await openLedger(restored,"owner","space",key),source);
  await assert.rejects(readLedgerBackup(new Blob([JSON.stringify({...first,iv:"Invalid"})])),/invalid|expected size/);
  await assert.rejects(readLedgerBackup(new Blob([new Uint8Array(805_001)])),/expected size/);
});

test("large budget migrations use authenticated compression and preserve older backup format",async()=>{
  const key=createVaultKey(),source={long:"Household statement history".repeat(40_000)};
  const envelope=await sealLedger("owner","space",source,key,true);
  assert.equal(envelope.compression,"gzip");
  const restored=await readLedgerBackup(new Blob([JSON.stringify(envelope)]));
  assert.deepEqual(await openLedger(restored,"owner","space",key),source);
  await assert.rejects(openLedger({...envelope,compression:undefined},"owner","space",key));
  await assert.rejects(sealLedger("owner","space","a".repeat(16_000_001),key,true),/16 MB/);
});

test("household backups authenticate the file and use an independent key and fresh nonce",async()=>{
  const key=createVaultKey(), backup={version:3,accounts:[{name:"My household checking"}]};
  const file=await sealBackup(backup,key), second=await sealBackup(backup,key);
  assert.deepEqual(await openBackup(file,key),backup);
  assert.deepEqual(await openBackup(new Blob([await backupForDevice(file)]),key),backup);
  await assert.rejects(backupForDevice(new Blob([new Uint8Array(110_001)])),/too large/);
  assert.notEqual(await file.text(),await second.text());
  assert.ok(!(await file.text()).includes(backup.accounts[0].name));
  await assert.rejects(openBackup(file,createVaultKey()),/Could not unlock/);
  const bytes=new Uint8Array(await file.arrayBuffer());
  bytes[bytes.length-1]^=1;
  await assert.rejects(openBackup(new Blob([bytes]),key),/Could not unlock/);
});
