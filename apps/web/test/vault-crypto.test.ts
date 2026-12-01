import assert from "node:assert/strict";
import { test } from "node:test";
import { backupForDevice,createVaultKey,openBackup,openVault,sealBackup,sealVault } from "../src/vault-crypto.ts";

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
