import assert from "node:assert/strict";
import { test } from "node:test";
import { createVaultKey,openVault,sealVault } from "../src/vault-crypto.ts";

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
