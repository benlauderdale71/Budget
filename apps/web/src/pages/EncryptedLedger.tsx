import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { createVaultKey, openLedger, sealLedger, type LedgerEnvelope } from "../vault-crypto.js";
import { ErrorNote, Field, Money, Notice } from "../ui.js";
import { editPrivateLedger, mergePrivateLedgerEdits, readPrivateLedger, type LedgerEntry, type PrivateLedger } from "../private-ledger.js";
import { PrivateLedgerEditor } from "./PrivateLedgerEditor.js";

type Snapshot = {version:number;envelope:LedgerEnvelope|null;updatedAt:string|null};
type Props = {owner:string;space:string;path:string;sourcePath:string;approved:boolean;offline:boolean};

export function EncryptedLedger({owner,space,path,sourcePath,approved,offline}:Props) {
  const location=`budget-ledger:${owner}:${space}`;
  const rawCache = useRef<string | null | undefined>(undefined);
  const [cached,setCached]=useState<LedgerEnvelope|null>(()=>{
    try {
      rawCache.current = localStorage.getItem(location);
      return JSON.parse(rawCache.current ?? "null");
    } catch {return null;}
  });
  const [secret,setSecret]=useState("");
  const [showKey,setShowKey]=useState(false);
  const [ledger,setLedger]=useState<PrivateLedger>();
  const [conflicts, setConflicts] = useState(0);
  const [automatic,setAutomatic]=useState(false);
  const [newKey,setNewKey]=useState("");
  const [keySaved,setKeySaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const pending=useRef(false);
  const online=approved&&!offline;
  const run=useCallback(async (work:()=>Promise<void>)=>{
    if(pending.current) return false;
    pending.current=true;
    setBusy(true);setError("");setNotice("");
    try {await work();return true;}
    catch(caught) {setError(caught instanceof Error?caught.message:"Could not update the ledger copy.");return false;}
    finally {pending.current=false;setBusy(false);}
  },[]);
  const unlock=useCallback(async (envelope:LedgerEnvelope)=>
    readPrivateLedger(await openLedger(envelope,owner,space,secret)),[owner,space,secret]);
  const persist=useCallback((envelope:LedgerEnvelope,value:PrivateLedger,required=false)=>{
    try {
      const current=localStorage.getItem(location);
      if(current!==rawCache.current) throw new Error("This device copy changed in another tab. Reopen it before continuing.");
      const next=JSON.stringify(envelope);
      localStorage.setItem(location,next);
      rawCache.current=next;
      setCached(envelope);
    } catch (caught) {
      if(required || rawCache.current!==undefined) throw caught;
      setLedger(value);
      return false;
    }
    setLedger(value);
    return true;
  },[location]);
  const hasPending=Boolean(ledger && Object.keys(ledger.pending??{}).length);
  const sync=useCallback((background=false, resolution?:"device"|"cloud")=>run(async()=>{
    const remote=await api<Snapshot>(path,{cache:"no-store"});
    if(background&&!remote.envelope) {
      setAutomatic(false);setNotice("The cloud copy was removed. Sync manually to publish another copy.");return;
    }
    const device=ledger??(cached?await unlock(cached):undefined);
    const previous=remote.envelope?await unlock(remote.envelope):undefined;
    const source=await api<PrivateLedger>(sourcePath,{cache:"no-store"});
    const base={...source,edits:previous?.edits??device?.edits??{}};
    const merged=mergePrivateLedgerEdits(base,device,resolution==="device");
    if(merged.conflicts.length && resolution!=="cloud") {
      setConflicts(merged.conflicts.length);setAutomatic(false);return;
    }
    if(remote.envelope&&JSON.stringify(previous)===JSON.stringify(merged.ledger)) {
      setConflicts(0);
      setNotice(persist(remote.envelope,merged.ledger)?"This device is up to date.":"Cloud ledger opened. Device storage is unavailable.");return;
    }
    const envelope=await sealLedger(owner,space,merged.ledger,secret);
    await api(path,{method:"PUT",body:JSON.stringify({version:remote.version,envelope})},{queue:false});
    setConflicts(0);
    setNotice(persist(envelope,merged.ledger)?"Encrypted ledger synced.":"Cloud ledger synced. Device storage is unavailable.");
  }),[cached,ledger,path,sourcePath,owner,space,secret,run,unlock,persist]);
  async function update(id:string,entry:LedgerEntry|null) {
    return run(async()=>{
      if(!ledger) return;
      const edited=editPrivateLedger(ledger,id,entry);
      const envelope=await sealLedger(owner,space,edited,secret);
      persist(envelope,edited,true);
      setNotice(online?"Saved on this device. Sync to make the edit available to approved devices.":"Saved on this device. Sync when you’re online.");
    });
  }
  useEffect(()=>{
    if(!automatic||!ledger||!online) return;
    const refresh=()=>{if(document.visibilityState==="visible") void sync(true);};
    const timer=window.setInterval(refresh,60_000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{window.clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[automatic,Boolean(ledger),online,sync]);
  return <section className="card">
    <h2>Encrypted ledger</h2>
    <p>Review recent transactions and envelope balances, then add or edit private transactions on approved devices. Use the separate recovery key to sync. Edits here affect the encrypted ledger only.</p>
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
          if(!copy.envelope) {setNotice("No cloud ledger copy yet. Sync the encrypted ledger to create it.");return;}
          if(cached && Object.keys((await unlock(cached)).pending??{}).length) {
            setLedger(await unlock(cached));
            setNotice("This device has unsynced edits. Sync to review them against the cloud ledger.");
            return;
          }
          setNotice(persist(copy.envelope,await unlock(copy.envelope))?"Cloud copy opened and saved on this device.":"Cloud copy opened. Device storage is unavailable.");
          setShowKey(false);
        })}>Open cloud copy</button>
      </div>
    </>}
    <div className="row">
      <button type="button" className="btn-secondary" disabled={busy||!online||!secret} onClick={()=>{void sync();setShowKey(false);}}>Sync encrypted ledger</button>
      {ledger&&<button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
        setLedger(undefined);setSecret("");setAutomatic(false);setNotice("");setShowKey(false);setNewKey("");setConflicts(0);
      }}>Lock ledger copy</button>}
    </div>
    {ledger&&<>
      <p><label><input type="checkbox" checked={automatic} disabled={!online} onChange={(event)=>setAutomatic(event.target.checked)}/> Refresh every minute while open and unlocked</label></p>
      <p>Source as of {ledger.asOf}. {ledger.entries.length} of {ledger.totalEntries} source transactions copied.</p>
      {hasPending&&<Notice>Private edits are waiting to sync.</Notice>}
      {conflicts>0&&<div role="alert">
        <p>{conflicts} {conflicts===1?"transaction was":"transactions were"} also changed on another device.</p>
        <button type="button" className="btn-secondary" disabled={busy||!online} onClick={()=>void sync(false,"device")}>Keep this device’s conflicting edits</button>{" "}
        <button type="button" className="btn-quiet" disabled={busy||!online} onClick={()=>void sync(false,"cloud")}>Keep the conflicting cloud entries</button>
      </div>}
      <details><summary>Source envelope balances</summary><ul>{ledger.envelopes.map((item,index)=><li key={index}>{item.name} <Money minor={item.availableMinor} currency={ledger.currency}/></li>)}</ul></details>
      <PrivateLedgerEditor ledger={ledger} busy={busy} canEdit={approved||offline} update={update}/>
    </>}
    {online&&ledger&&(newKey?<fieldset disabled={busy}>
      <legend>Replace the ledger recovery key</legend>
      <Field label="New ledger recovery key"><input value={newKey} autoComplete="off" readOnly/></Field>
      <p>Use the new key to open the updated cloud copy on your approved devices.</p>
      <p><label><input type="checkbox" checked={keySaved} onChange={(event)=>setKeySaved(event.target.checked)}/> I saved the new key.</label></p>
      <button type="button" className="btn-secondary" disabled={!keySaved} onClick={()=>void run(async()=>{
        const remote=await api<Snapshot>(path,{cache:"no-store"});
        if(!remote.envelope) throw new Error("Sync the current ledger before replacing its cloud key.");
        if(hasPending) throw new Error("Sync this device’s edits before replacing the recovery key.");
        const current=await unlock(remote.envelope);
        const envelope=await sealLedger(owner,space,current,newKey);
        await api(path,{method:"PUT",body:JSON.stringify({version:remote.version,envelope})},{queue:false});
        setSecret(newKey);setNewKey("");setKeySaved(false);
        setNotice(persist(envelope,current)?"Ledger recovery key replaced.":"Cloud recovery key replaced. Device storage is unavailable.");
      })}>Save new key</button>{" "}
      <button type="button" className="btn-quiet" onClick={()=>setNewKey("")}>Cancel</button>
    </fieldset>:<p><button type="button" className="btn-quiet" disabled={busy||hasPending} onClick={()=>{
      setAutomatic(false);setNewKey(createVaultKey());setKeySaved(false);
    }}>Replace ledger recovery key</button></p>)}
    {cached&&<p><button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
      if(hasPending&&!window.confirm("Remove this device’s unsynced private edits?")) return;
      if(localStorage.getItem(location)!==rawCache.current) {setError("This device copy changed in another tab. Reopen it before removing it.");return;}
      localStorage.removeItem(location);rawCache.current=null;setCached(null);setLedger(undefined);setSecret("");setShowKey(false);setNewKey("");setAutomatic(false);setConflicts(0);setNotice("Removed the encrypted copy from this device.");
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
