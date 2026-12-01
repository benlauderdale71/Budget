import { useState } from "react";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { createVaultKey, openVault, sealVault, type VaultEnvelope } from "../vault-crypto.js";
import { ErrorNote, Field, Notice, Page } from "../ui.js";

type Snapshot = { version: number; envelope: VaultEnvelope | null };

export function EncryptedVault() {
  const s = useSession();
  return <Page title="Encrypted vault" lede="Keep private notes available on this device and sync an encrypted copy across devices.">
    {s.user?.id && s.spaceId && !s.user.privacyMode && <Vault key={s.user.id+":"+s.householdId+":"+s.spaceId} owner={s.user.id} space={s.spaceId} />}
  </Page>;
}

function Vault({owner,space}: {owner:string;space:string}) {
  const s = useSession(), location = "budget-vault:"+owner+":"+space;
  const [local,setLocal] = useState<Snapshot>(() => {
    try { return JSON.parse(localStorage.getItem(location) ?? "null") ?? {version:0,envelope:null}; }
    catch { return {version:0,envelope:null}; }
  });
  const [remote,setRemote] = useState<Snapshot>();
  const [recovery,setRecovery] = useState("");
  const [text,setText] = useState("");
  const [unlocked,unlock] = useState(false);
  const [exportKey,showKey] = useState(false);
  const [nextKey,setNextKey] = useState("");
  const [keySaved,setKeySaved] = useState(false);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState(false);
  const url = scoped(s.householdId,"/encrypted-vault",space);
  function persist(next:Snapshot) {
    localStorage.setItem(location,JSON.stringify(next));
    setLocal(next);
  }
  async function run(work:()=>Promise<void>) {
    if (busy) return;
    setBusy(true); setError("");setNotice("");
    try { await work(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Could not update the vault."); }
    finally { setBusy(false); }
  }
  const seal = () => sealVault(owner,space,text,recovery);
  return <section className="card">
    <p>Save your recovery key securely. You’ll need it to open your notes on another device. The server keeps an encrypted copy when you sync.</p>
    {error && <ErrorNote message={error} />}{notice && <Notice>{notice}</Notice>}
    {!unlocked && <Field label="Recovery key"><input type="password" autoComplete="off" value={recovery} maxLength={43} onChange={(e)=>setRecovery(e.target.value)} /></Field>}
    {!unlocked && <div className="row">
      {local.envelope && <button type="button" className="btn-secondary" disabled={busy || !recovery}
        onClick={()=>void run(async()=>{setText(await openVault(local.envelope!,owner,space,recovery));unlock(true);})}>Unlock this device</button>}
      {!local.envelope && <button type="button" className="btn-secondary" disabled={busy} onClick={()=>{
        setRecovery(createVaultKey()); showKey(true);setText("");unlock(true);
      }}>Create a new vault</button>}
    </div>}
    {unlocked && <>
      <Field label="Private notes"><textarea maxLength={300000} rows={12} value={text} disabled={busy} onChange={(e)=>setText(e.target.value)} /></Field>
      <div className="row">
        <button type="button" className="btn-secondary" disabled={busy} onClick={()=>void run(async()=>{
          persist({version:local.version,envelope:await seal()});setNotice("Encrypted copy saved on this device.");
        })}>Save on this device</button>
        <button type="button" className="btn-secondary" disabled={busy||s.offline} onClick={()=>void run(async()=>{
          const envelope=await seal();
          persist({version:local.version,envelope});
          const result=await api<{version:number}>(url,{method:"PUT",body:JSON.stringify({version:local.version,envelope})},{queue:false});
          persist({...result,envelope});setRemote(undefined);setNotice("Encrypted notes synced.");
        })}>Sync encrypted notes</button>
        <button type="button" className="btn-quiet" disabled={busy} onClick={()=>{unlock(false);setRecovery("");setText("");showKey(false);setNextKey("");}}>Lock vault</button>
      </div>
      <button type="button" className="btn-quiet" disabled={busy} onClick={()=>showKey(!exportKey)}>{exportKey?"Hide recovery key":"Show recovery key"}</button>
      {!nextKey ? <button type="button" className="btn-quiet" disabled={busy||s.offline||!local.version}
        onClick={()=>{setNextKey(createVaultKey());setKeySaved(false);}}>Replace recovery key</button> : <fieldset>
        <legend>Replace the synced recovery key</legend>
        <Field label="New recovery key"><input value={nextKey} readOnly /></Field>
        <label><input type="checkbox" checked={keySaved} onChange={(e)=>setKeySaved(e.target.checked)} /> I saved the new key in a secure place.</label>
        <p><button type="button" className="btn-secondary" disabled={busy||s.offline||!keySaved} onClick={()=>void run(async()=>{
          const envelope=await sealVault(owner,space,text,nextKey);
          const result=await api<{version:number}>(url,{method:"PUT",body:JSON.stringify({version:local.version,envelope})},{queue:false});
          setRecovery(nextKey);showKey(true);setRemote(undefined);setNextKey("");
          persist({...result,envelope});
          setNotice("Recovery key replaced. Other devices will need the new key for the updated cloud copy.");
        })}>Sync with the new key</button>{" "}
        <button type="button" className="btn-quiet" disabled={busy} onClick={()=>setNextKey("")}>Cancel</button></p>
      </fieldset>}
      {exportKey && <Field label="Recovery key to keep offline"><input value={recovery} readOnly /></Field>}
    </>}
    <p><button type="button" className="btn-quiet" disabled={busy||s.offline} onClick={()=>void run(async()=>{
      setRemote(await api<Snapshot>(url,{cache:"no-store"}));
    })}>Check cloud copy</button></p>
    {remote && <div>
      <p>{remote.envelope?`Encrypted cloud copy · version ${remote.version}`:"There are no encrypted notes in the cloud."}</p>
      {remote.envelope && <button type="button" className="btn-secondary" disabled={busy||!recovery} onClick={()=>{
        if ((local.envelope || text) && !window.confirm("Replace the notes on this device with the encrypted cloud copy?")) return;
        void run(async()=>{const decrypted=await openVault(remote.envelope!,owner,space,recovery);persist(remote);setText(decrypted);unlock(true);setRemote(undefined);});
      }}>Unlock and restore cloud copy</button>}
      {unlocked && remote.version !== local.version && <button type="button" className="btn-quiet" disabled={busy||s.offline} onClick={()=>{
        if (!window.confirm("Replace the current cloud version with the notes on this device?")) return;
        void run(async()=>{const envelope=await seal();
          const result=await api<{version:number}>(url,{method:"PUT",body:JSON.stringify({version:remote.version,envelope})},{queue:false});
          persist({...result,envelope});setRemote(undefined);setNotice("This device’s notes replaced the previous cloud version.");
        });
      }}>Keep this device’s notes</button>}
      {remote.envelope && unlocked && <button type="button" className="btn-quiet" disabled={busy||s.offline} onClick={()=>{
        if (!window.confirm("Delete the cloud copy? This device will keep its current encrypted copy.")) return;
        void run(async()=>{await openVault(remote.envelope!,owner,space,recovery);const result=await api<{version:number}>(url,
          {method:"PUT",body:JSON.stringify({version:remote.version,envelope:null})},{queue:false});
          persist({...result,envelope:local.envelope});setRemote(undefined);setNotice("Cloud copy deleted.");
        });
      }}>Delete cloud copy</button>}
    </div>}
  </section>;
}
