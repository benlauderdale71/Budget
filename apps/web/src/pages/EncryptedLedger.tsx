import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { createVaultKey, openLedger, sealLedger, type LedgerEnvelope } from "../vault-crypto.js";
import { ErrorNote, Field, Money, Notice } from "../ui.js";

type Ledger = {
  asOf:string;
  currency:string;
  totalEntries:number;
  accounts:{id:string;name:string;currency:string}[];
  envelopes:{name:string;availableMinor:number}[];
  entries:{id:string;date:string;payee:string;amountMinor:number;currency:string;accountId:string|null;
    counterAccountId:string|null;type:string;bankStatus:string}[];
};
type Snapshot = {version:number;envelope:LedgerEnvelope|null;updatedAt:string|null};
type Props = {owner:string;space:string;path:string;sourcePath:string;approved:boolean;offline:boolean};

export function EncryptedLedger({owner,space,path,sourcePath,approved,offline}:Props) {
  const location=`budget-ledger:${owner}:${space}`;
  const [cached,setCached]=useState<LedgerEnvelope|null>(()=>{
    try {return JSON.parse(localStorage.getItem(location)??"null");} catch {return null;}
  });
  const [secret,setSecret]=useState("");
  const [showKey,setShowKey]=useState(false);
  const [ledger,setLedger]=useState<Ledger>();
  const [automatic,setAutomatic]=useState(false);
  const [newKey,setNewKey]=useState("");
  const [keySaved,setKeySaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const pending=useRef(false);
  const online=approved&&!offline;
  const run=useCallback(async (work:()=>Promise<void>)=>{
    if(pending.current) return;
    pending.current=true;
    setBusy(true);setError("");setNotice("");
    try {await work();}
    catch(caught) {setError(caught instanceof Error?caught.message:"Could not update the ledger copy.");}
    finally {pending.current=false;setBusy(false);}
  },[]);
  const unlock=useCallback(async (envelope:LedgerEnvelope)=>{
    const value=await openLedger(envelope,owner,space,secret) as Ledger;
    if(!Array.isArray(value.entries)||!Array.isArray(value.accounts)||!Array.isArray(value.envelopes)) {
      throw new Error("The ledger copy is invalid.");
    }
    return value;
  },[owner,space,secret]);
  const save=useCallback((envelope:LedgerEnvelope,value:Ledger)=>{
    setLedger(value);
    try {localStorage.setItem(location,JSON.stringify(envelope));}
    catch {return false;}
    setCached(envelope);
    return true;
  },[location]);
  const sync=useCallback((background=false)=>run(async()=>{
    const remote=await api<Snapshot>(path,{cache:"no-store"});
    if(background&&!remote.envelope) {
      setAutomatic(false);setNotice("The cloud copy was removed. Sync manually to create another copy.");return;
    }
    // Authenticate the previous copy before updating it, even on a newly paired device.
    const previous=remote.envelope?await unlock(remote.envelope):cached?await unlock(cached):null;
    const source=await api<Ledger>(sourcePath,{cache:"no-store"});
    if(remote.envelope&&JSON.stringify(previous)===JSON.stringify(source)) {
      setNotice(save(remote.envelope,source)?"This device has the current encrypted ledger copy.":"Cloud copy opened. Device storage is unavailable.");return;
    }
    const envelope=await sealLedger(owner,space,source,secret);
    await api(path,{method:"PUT",body:JSON.stringify({version:remote.version,envelope})},{queue:false});
    setNotice(save(envelope,source)?"Encrypted ledger copy synced.":"Cloud copy synced. Device storage is unavailable.");
  }),[cached,path,sourcePath,owner,space,secret,run,unlock,save]);
  useEffect(()=>{
    if(!automatic||!ledger||!online) return;
    const refresh=()=>{if(document.visibilityState==="visible") void sync(true);};
    const timer=window.setInterval(refresh,60_000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{window.clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[automatic,Boolean(ledger),online,sync]);
  const nameById=new Map(ledger?.accounts.map((account)=>[account.id,account.name]));
  return <section className="card">
    <h2>Encrypted ledger copy</h2>
    <p>Review a read-only copy of up to 1,000 recent entries and current envelope balances. Use the separate recovery key on each approved device. The regular Budget HQ ledger remains available in Activity and Budget.</p>
    {error&&<ErrorNote message={error}/>}{notice&&<Notice>{notice}</Notice>}
    {!approved&&!offline&&<Notice>Enable device approval in the vault above before syncing this copy.</Notice>}
    {!ledger&&<>
      <Field label="Ledger recovery key"><input type={showKey?"text":"password"} value={secret} maxLength={43}
        autoComplete="off" disabled={busy} onChange={(event)=>setSecret(event.target.value)}/></Field>
      <div className="row">
        {!cached&&<button type="button" className="btn-quiet" disabled={busy||!online} onClick={()=>{
          setSecret(createVaultKey());setShowKey(true);setNotice("Save this ledger recovery key before syncing your first copy.");
        }}>Create a recovery key</button>}
        {cached&&<button type="button" className="btn-secondary" disabled={busy||!secret} onClick={()=>void run(async()=>setLedger(await unlock(cached)))}>Unlock this device</button>}
        <button type="button" className="btn-secondary" disabled={busy||!online||!secret} onClick={()=>void run(async()=>{
          const copy=await api<Snapshot>(path,{cache:"no-store"});
          if(!copy.envelope) {setNotice("No cloud ledger copy yet. Sync the current ledger to create it.");return;}
          setNotice(save(copy.envelope,await unlock(copy.envelope))?"Cloud copy opened and saved on this device.":"Cloud copy opened. Device storage is unavailable.");
          setShowKey(false);
        })}>Open cloud copy</button>
      </div>
    </>}
    <div className="row">
      <button type="button" className="btn-secondary" disabled={busy||!online||!secret} onClick={()=>{void sync();setShowKey(false);}}>Sync current ledger</button>
      {ledger&&<button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
        setLedger(undefined);setSecret("");setAutomatic(false);setNotice("");setShowKey(false);setNewKey("");
      }}>Lock ledger copy</button>}
    </div>
    {ledger&&<>
      <p><label><input type="checkbox" checked={automatic} disabled={!online} onChange={(event)=>setAutomatic(event.target.checked)}/> Refresh every minute while open and unlocked</label></p>
      <p>Ledger date {ledger.asOf}. Showing {ledger.entries.length} of {ledger.totalEntries} entries.</p>
      <details><summary>Envelope balances</summary><ul>{ledger.envelopes.map((item,index)=><li key={index}>{item.name} <Money minor={item.availableMinor} currency={ledger.currency}/></li>)}</ul></details>
      <details><summary>Ledger entries</summary><ul className="workspace-list">{ledger.entries.map((entry)=><li key={entry.id}>
        <strong>{entry.payee||entry.type}</strong>
        <span>{entry.date} · {[nameById.get(entry.accountId??""),nameById.get(entry.counterAccountId??"")].filter(Boolean).join(" → ")} · {entry.bankStatus}</span>
        <Money minor={entry.amountMinor} currency={entry.currency}/>
      </li>)}</ul></details>
    </>}
    {online&&ledger&&(newKey?<fieldset disabled={busy}>
      <legend>Replace the ledger recovery key</legend>
      <Field label="New ledger recovery key"><input value={newKey} autoComplete="off" readOnly/></Field>
      <p>Use the new key to open the updated cloud copy on your approved devices.</p>
      <p><label><input type="checkbox" checked={keySaved} onChange={(event)=>setKeySaved(event.target.checked)}/> I saved the new key.</label></p>
      <button type="button" className="btn-secondary" disabled={!keySaved} onClick={()=>void run(async()=>{
        const remote=await api<Snapshot>(path,{cache:"no-store"});
        if(!remote.envelope) throw new Error("Sync the current ledger before replacing its cloud key.");
        const current=await unlock(remote.envelope);
        const envelope=await sealLedger(owner,space,current,newKey);
        await api(path,{method:"PUT",body:JSON.stringify({version:remote.version,envelope})},{queue:false});
        setSecret(newKey);setNewKey("");setKeySaved(false);
        setNotice(save(envelope,current)?"Ledger recovery key replaced.":"Cloud recovery key replaced. Device storage is unavailable.");
      })}>Save new key</button>{" "}
      <button type="button" className="btn-quiet" onClick={()=>setNewKey("")}>Cancel</button>
    </fieldset>:<p><button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
      setAutomatic(false);setNewKey(createVaultKey());setKeySaved(false);
    }}>Replace ledger recovery key</button></p>)}
    {cached&&<p><button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
      localStorage.removeItem(location);setCached(null);setLedger(undefined);setSecret("");setShowKey(false);setNewKey("");setAutomatic(false);setNotice("Removed the encrypted copy from this device.");
    }}>Remove this device's copy</button></p>}
    {online&&ledger&&<p><button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
      if(!window.confirm("Delete the encrypted copy from the cloud? Copies saved on devices will remain.")) return;
      setAutomatic(false);
      void run(async()=>{
        const remote=await api<Snapshot>(path,{cache:"no-store"});
        if(remote.envelope) {
          await unlock(remote.envelope);
          await api(path,{method:"PUT",body:JSON.stringify({version:remote.version,envelope:null})},{queue:false});
        }
        setNotice("Cloud ledger copy deleted.");
      });
    }}>Delete cloud copy</button></p>}
  </section>;
}
