import { useCallback, useEffect, useRef, useState } from "react";
import { api, downloadBlob } from "../api.js";
import { createVaultKey, openLedger, readLedgerBackup, sealLedger, type LedgerEnvelope } from "../vault-crypto.js";
import { ErrorNote, Field, Money, Notice } from "../ui.js";
import { todayISO } from "../format.js";
import { editLedgerBudget, editPrivateLedger, ledgerHasPending, mergePrivateLedgerEdits, migrateSharedLedger, privateLedgerEntries, readPrivateLedger,
  type BudgetRecord, type LedgerConflictChoice, type LedgerEntry, type PrivateLedger } from "../private-ledger.js";
import { PrivateLedgerEditor } from "./PrivateLedgerEditor.js";
import { EncryptedBudget } from "./EncryptedBudget.js";
import { saveEncryptedStatement } from "../encrypted-budget.js";
import { EncryptedBankDevices, EncryptedPrimarySetting } from "./EncryptedBankDevices.js";
import { useSession } from "../session.js";

type Snapshot = {version:number;envelope:LedgerEnvelope|null;updatedAt:string|null};
type Props = {owner:string;space:string;path:string;sourcePath?:string;approved:boolean;offline:boolean;
  shared?:{viewer:string;currency:string;canWrite:boolean;canManage:boolean;sourcePath:string}};
type ConflictReview = {
  version:number;
  entries:{id:string;device?:LedgerEntry|BudgetRecord;cloud?:LedgerEntry|BudgetRecord}[];
};
type Resolution = {version:number;choices:ReadonlyMap<string,LedgerConflictChoice>};
type SourceCopy = {source:PrivateLedger;sourceProof:string};

function LedgerConflicts({review,busy,onResolve}:{review:ConflictReview;busy:boolean;onResolve:(value:Resolution)=>void}) {
  const [choices,setChoices]=useState(new Map<string,LedgerConflictChoice>());
  const describe=(entry?:LedgerEntry|BudgetRecord)=>{
    if(!entry) return "Entry removed";
    if("date" in entry) return <>{entry.date} · {entry.payee || entry.type} · <Money minor={entry.amountMinor} currency={entry.currency}/></>;
    if(entry.kind==="assignment") return `${entry.month} assignment of ${entry.amountMinor} minor units`;
    return entry.name;
  };
  return <form onSubmit={(event)=>{
    event.preventDefault();
    if(review.entries.every(({id})=>choices.has(id))) onResolve({version:review.version,choices});
  }}>
    <fieldset disabled={busy}>
      <legend>Resolve changes from another device</legend>
      {review.entries.map(({id,device,cloud})=><fieldset key={id}>
        <legend>{device&&"payee" in device?device.payee:cloud&&"payee" in cloud?cloud.payee:"Budget record"}</legend>
        {([["device",device,"This device"],["cloud",cloud,"Cloud"]] as const).map(([choice,entry,label])=>
          <p key={choice}><label><input type="radio" name={id} required checked={choices.get(id)===choice}
            onChange={()=>setChoices((saved)=>new Map(saved).set(id,choice))}/> {label} · {describe(entry)}</label></p>)}
      </fieldset>)}
      <button className="btn-secondary" disabled={choices.size!==review.entries.length}>Sync resolved changes</button>
    </fieldset>
  </form>;
}

export function EncryptedLedger({owner,space,path,sourcePath,approved,offline,shared}:Props) {
  const {bump}=useSession();
  const large=!!shared;
  const location=shared?sharedLedgerLocation(shared.viewer,owner,space):`budget-ledger:${owner}:${space}`;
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
  const [conflicts,setConflicts]=useState<ConflictReview>();
  const [automatic,setAutomatic]=useState(false);
  const [newKey,setNewKey]=useState("");
  const [keySaved,setKeySaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [initialCopy,setInitialCopy]=useState<SourceCopy>();
  const pending=useRef(false);
  const online=approved&&!offline;
  const canWrite=shared?.canWrite??true;
  const canManage=shared?.canManage??true;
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
  const hasPending=Boolean(ledger && ledgerHasPending(ledger));
  const sync=useCallback((background=false,resolution?:Resolution,initial?:SourceCopy)=>run(async()=>{
    const remote=await api<Snapshot>(path,{cache:"no-store"});
    if(initial&&!canManage) throw new Error("Only the household owner can migrate a shared budget.");
    if(background&&!remote.envelope) {
      setAutomatic(false);setNotice("The cloud copy was removed. Sync manually to publish another copy.");return;
    }
    const device=ledger??(cached?await unlock(cached):undefined);
    const previous=remote.envelope?await unlock(remote.envelope):undefined;
    if(!canWrite||(!previous&&!canManage)) throw new Error("Open the current shared copy or ask the household owner to initialize it.");
    const source=sourcePath?await api<PrivateLedger>(sourcePath,{cache:"no-store"}):
      (initial?migrateSharedLedger(initial.source,previous??device):previous??device)??{
      asOf:todayISO(),currency:shared?.currency??"USD",totalEntries:0,accounts:[],envelopes:[],entries:[],
    };
    const base={...source,edits:previous?.edits??device?.edits??{},pending:undefined,budgetPending:undefined};
    const merged=mergePrivateLedgerEdits(base,device,resolution?.version===remote.version?resolution.choices:undefined);
    if(merged.conflicts.length) {
      const localEntries=new Map(device?privateLedgerEntries(device).map((entry)=>[entry.id,entry]):[]);
      const remoteEntries=new Map(privateLedgerEntries(base).map((entry)=>[entry.id,entry]));
      setConflicts({version:remote.version,entries:merged.conflicts.map((id)=>({
        id,device:device?.budgetPending?.[id]?.entry??localEntries.get(id),cloud:base.budgetEdits?.[id]?.entry??remoteEntries.get(id),
      }))});
      setAutomatic(false);
      if(device) setLedger(device);
      if(resolution&&resolution.version!==remote.version) setNotice("The cloud ledger changed again. Review the updated entries.");
      return;
    }
    if(remote.envelope&&JSON.stringify(previous)===JSON.stringify(merged.ledger)) {
      setConflicts(undefined);
      setNotice(persist(remote.envelope,merged.ledger)?"This device is up to date.":"Cloud ledger opened. Device storage is unavailable.");return;
    }
    const envelope=await sealLedger(owner,space,merged.ledger,secret,large);
    await api(path,{method:"PUT",body:JSON.stringify({version:remote.version,envelope,sourceProof:initial?.sourceProof})},{queue:false});
    if(initial) bump();
    setInitialCopy(undefined);
    setConflicts(undefined);
    setNotice(persist(envelope,merged.ledger)?"Encrypted ledger synced.":"Cloud ledger synced. Device storage is unavailable.");
  }),[cached,ledger,path,sourcePath,owner,space,secret,run,unlock,persist,canWrite,canManage,shared?.currency,large,bump]);
  async function saveLocally(change:(current:PrivateLedger)=>PrivateLedger) {
    return run(async()=>{
      if(!ledger) return;
      const edited=change(ledger);
      const envelope=await sealLedger(owner,space,edited,secret,!!shared);
      persist(envelope,edited,true);
      setNotice(online?"Saved on this device. Sync to make the edit available to approved devices.":"Saved on this device. Sync when you’re online.");
    });
  }
  const canEdit=canWrite&&!conflicts&&(approved||offline);
  async function previewMigration() {
    if(!shared) return;
    await run(async()=>{
      const preview=await api<SourceCopy>(shared.sourcePath,{cache:"no-store"});
      setInitialCopy({...preview,source:readPrivateLedger(preview.source)});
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
    <h2>{shared?"Shared encrypted budget":"Encrypted ledger"}</h2>
    <p>{shared?"Use the household recovery key on approved devices to share accounts, transactions, monthly envelopes and reports. Import a bank statement or authorize a Windows device to refresh SimpleFIN and sync ciphertext.":"Review recent transactions and envelope balances, then add or edit private transactions on approved devices. Use the separate recovery key to sync. Edits here affect the encrypted ledger only."}</p>
    {error&&<ErrorNote message={error}/>}{notice&&<Notice>{notice}</Notice>}
    {!approved&&!offline&&<Notice>Enable device approval in the vault above before syncing this copy.</Notice>}
    {!ledger&&<>
      <Field label="Ledger recovery key"><input type={showKey?"text":"password"} value={secret} maxLength={43}
        autoComplete="off" disabled={busy} onChange={(event)=>setSecret(event.target.value)}/></Field>
      <div className="row">
        {!cached&&canManage&&<button type="button" className="btn-quiet" disabled={busy||!online} onClick={()=>{
          setSecret(createVaultKey());setShowKey(true);setNotice("Save this ledger recovery key before syncing your first copy.");
        }}>Create a recovery key</button>}
        {cached&&<button type="button" className="btn-secondary" disabled={busy||!secret} onClick={()=>void run(async()=>setLedger(await unlock(cached)))}>Unlock this device</button>}
        <button type="button" className="btn-secondary" disabled={busy||!online||!secret} onClick={()=>void run(async()=>{
          const copy=await api<Snapshot>(path,{cache:"no-store"});
          if(!copy.envelope) {setNotice("No cloud ledger copy yet. Sync the encrypted ledger to create it.");return;}
          if(cached && ledgerHasPending(await unlock(cached))) {
            setLedger(await unlock(cached));
            setNotice("This device has unsynced edits. Sync to review them against the cloud ledger.");
            return;
          }
          setNotice(persist(copy.envelope,await unlock(copy.envelope))?"Cloud copy opened and saved on this device.":"Cloud copy opened. Device storage is unavailable.");
          setShowKey(false);
        })}>Open cloud copy</button>
      </div>
      {!cached&&(approved||offline)&&<Field label="Restore an encrypted ledger backup to this device">
        <input type="file" accept=".bhqledger,application/json" disabled={busy||!secret} onChange={(event)=>{
          const file=event.currentTarget.files?.[0];
          event.currentTarget.value="";
          if(!file) return;
          void run(async()=>{
            const envelope=await readLedgerBackup(file);
            const restored=await unlock(envelope);
            persist(envelope,restored,true);
            setShowKey(false);
            setNotice("Restored to this device. Review the entries before syncing.");
          });
        }}/>
      </Field>}
    </>}
    {shared?.canManage&&online&&secret&&<div>
      {initialCopy?<div>
        <p>Copy {initialCopy.source.entries.length} eligible transactions, {initialCopy.source.accounts.length} shared accounts and their envelope plan as of {initialCopy.source.asOf}. Existing encrypted edits take precedence.</p>
        <button type="button" className="btn-secondary" disabled={busy} onClick={()=>void sync(false,undefined,initialCopy)}>Encrypt and migrate shared history</button>{" "}
        <button type="button" className="btn-quiet" disabled={busy} onClick={()=>setInitialCopy(undefined)}>Cancel</button>
      </div>:<button type="button" className="btn-quiet" disabled={busy} onClick={()=>void previewMigration()}>Review standard budget migration</button>}
    </div>}
    <div className="row">
      {canWrite&&<button type="button" className="btn-secondary" disabled={busy||!online||!secret} onClick={()=>{void sync();setShowKey(false);}}>Sync encrypted ledger</button>}
      {ledger&&<button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
        setLedger(undefined);setSecret("");setAutomatic(false);setNotice("");setShowKey(false);setNewKey("");setConflicts(undefined);setInitialCopy(undefined);
      }}>Lock ledger copy</button>}
    </div>
    {ledger&&<>
      {canWrite&&<p><label><input type="checkbox" checked={automatic} disabled={!online} onChange={(event)=>setAutomatic(event.target.checked)}/> Refresh every minute while open and unlocked</label></p>}
      {shared&&!canWrite&&<button type="button" className="btn-quiet" disabled={!online||busy} onClick={()=>void run(async()=>{
        const copy=await api<Snapshot>(path,{cache:"no-store"});
        if(!copy.envelope) throw new Error("The shared register is unavailable.");
        persist(copy.envelope,await unlock(copy.envelope));
      })}>Refresh shared register</button>}
      {!shared&&<p>Source as of {ledger.asOf}. {ledger.entries.length} of {ledger.totalEntries} source transactions copied.</p>}
      <button type="button" className="btn-quiet" disabled={busy} onClick={()=>void run(async()=>{
        const envelope=await sealLedger(owner,space,ledger,secret,!!shared);
        downloadBlob(new Blob([JSON.stringify(envelope)],{type:"application/json"}),"budget-hq-pro-backup.bhqledger");
        setNotice("Encrypted backup downloaded. Keep its recovery key in a separate place.");
      })}>Download encrypted ledger backup</button>
      {hasPending&&<Notice>Edits are waiting to sync.</Notice>}
      {conflicts&&<LedgerConflicts key={conflicts.version} review={conflicts} busy={busy||!online} onResolve={(value)=>void sync(false,value)}/>}
      {!shared&&<details><summary>Source envelope balances</summary><ul>{ledger.envelopes.map((item,index)=><li key={index}>{item.name} <Money minor={item.availableMinor} currency={ledger.currency}/></li>)}</ul></details>}
      {shared&&<EncryptedBudget ledger={ledger} busy={busy} canEdit={canEdit}
        change={(record)=>saveLocally(current=>editLedgerBudget(current,record))}
        importEntries={(entries)=>saveLocally(current=>saveEncryptedStatement(current,entries))}/>}
      {shared?.canManage&&online&&<><EncryptedPrimarySetting path={path}/><EncryptedBankDevices path={path}/></>}
      <PrivateLedgerEditor ledger={ledger} busy={busy} canEdit={canEdit}
        update={(id,entry)=>saveLocally(current=>editPrivateLedger(current,id,entry))} shared={!!shared}/>
    </>}
    {canManage&&online&&ledger&&(newKey?<fieldset disabled={busy}>
      <legend>Replace the ledger recovery key</legend>
      <Field label="New ledger recovery key"><input value={newKey} autoComplete="off" readOnly/></Field>
      <p>Use the new key to open the updated cloud copy on your approved devices.</p>
      <p><label><input type="checkbox" checked={keySaved} onChange={(event)=>setKeySaved(event.target.checked)}/> I saved the new key.</label></p>
      <button type="button" className="btn-secondary" disabled={!keySaved} onClick={()=>void run(async()=>{
        const remote=await api<Snapshot>(path,{cache:"no-store"});
        if(!remote.envelope) throw new Error("Sync the current ledger before replacing its cloud key.");
        if(hasPending) throw new Error("Sync this device’s edits before replacing the recovery key.");
        const current=await unlock(remote.envelope);
        const envelope=await sealLedger(owner,space,current,newKey,!!shared);
        await api(path,{method:"PUT",body:JSON.stringify({version:remote.version,envelope,...(shared?{rotate:true}:{})})},{queue:false});
        setSecret(newKey);setNewKey("");setKeySaved(false);
        setNotice(persist(envelope,current)?"Ledger recovery key replaced.":"Cloud recovery key replaced. Device storage is unavailable.");
      })}>Save new key</button>{" "}
      <button type="button" className="btn-quiet" onClick={()=>setNewKey("")}>Cancel</button>
    </fieldset>:<p><button type="button" className="btn-quiet" disabled={busy||hasPending} onClick={()=>{
      setAutomatic(false);setNewKey(createVaultKey());setKeySaved(false);
    }}>Replace ledger recovery key</button></p>)}
    {cached&&<p><button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
      if(!window.confirm("Remove this device's encrypted copy? This also removes any unsynced private edits saved on this device.")) return;
      if(localStorage.getItem(location)!==rawCache.current) {setError("This device copy changed in another tab. Reopen it before removing it.");return;}
      localStorage.removeItem(location);rawCache.current=null;setCached(null);setLedger(undefined);setSecret("");setShowKey(false);setNewKey("");setAutomatic(false);setConflicts(undefined);setNotice("Removed the encrypted copy from this device.");
    }}>Remove this device's copy</button></p>}
    {canManage&&online&&ledger&&<p><button type="button" className="btn-quiet" disabled={busy} onClick={()=>{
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

export function sharedLedgerLocation(viewer:string,owner:string,space:string) {
  return `budget-shared-ledger:${viewer}:${owner}:${space}`;
}
