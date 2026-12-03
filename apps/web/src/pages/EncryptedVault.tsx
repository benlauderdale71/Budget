import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api.js";
import { encryptedHomeKey, scoped, useAccess, useSession } from "../session.js";
import { createVaultKey, openVault, sealVault, type VaultEnvelope } from "../vault-crypto.js";
import { ErrorNote, Field, Notice, Page, useFormError, useLoad } from "../ui.js";
import { EncryptedLedger, sharedLedgerLocation } from "./EncryptedLedger.js";

type Snapshot = { version: number; envelope: VaultEnvelope | null };
type Devices = { protected:boolean;current:"unrestricted"|"approved"|"unregistered"|"pending"|"revoked";sharedRegister:boolean;
  devices:{id:string;label:string;current:boolean;approved:boolean;requestedAt:string}[] };

export function EncryptedVault({budgetOnly=false}:{budgetOnly?:boolean}) {
  const s = useSession();
  return <Page title={budgetOnly?"Encrypted budget":"Encrypted vault"} lede={budgetOnly?
    "Track accounts, transactions and envelope assignments on this device. Sync an encrypted copy to approved household devices.":
    "Keep private notes available on this device and sync an encrypted copy across devices."}>
    {!budgetOnly&&<p><Link to="/encrypted-budget">Open the encrypted budget</Link></p>}
    {s.user?.id && s.spaceId && !s.user.privacyMode && <Vault key={s.user.id+":"+s.householdId+":"+s.spaceId}
      owner={s.user.id} space={s.spaceId} budgetOnly={budgetOnly} />}
    {budgetOnly&&!s.spaceId&&<p><Link to="/?standard=1">Choose a household budget space on the dashboard</Link></p>}
  </Page>;
}

function Vault({owner,space,budgetOnly}: {owner:string;space:string;budgetOnly:boolean}) {
  const s = useSession(), location = "budget-vault:"+owner+":"+space;
  const access=useAccess();
  const homeKey=encryptedHomeKey(owner,s.householdId,space);
  const [startHere,setStartHere]=useState(()=>{
    try{return localStorage.getItem(homeKey)==="yes";}catch{return false;}
  });
  const [hasLocalRegister]=useState(()=>{
    try {return Boolean(localStorage.getItem(sharedLedgerLocation(owner,s.householdId,space)));}
    catch {return false;}
  });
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
  const devicesUrl=scoped(s.householdId,"/encrypted-vault/devices",space);
  const [deviceTick,refreshDevices]=useState(0);
  const policy=useLoad(()=>s.offline ? Promise.resolve(undefined):api<Devices>(devicesUrl,{cache:"no-store"}),[devicesUrl,s.offline,deviceTick]);
  const [sharedRegister,setSharedRegister]=useState(false);
  useEffect(()=>{if(policy.data) setSharedRegister(policy.data.sharedRegister);},[policy.data]);
  const cloud=policy.data?.current==="approved"||policy.data?.current==="unrestricted";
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
  return <>
  {!s.offline&&<DeviceManagement policy={policy.data} error={policy.error} path={devicesUrl} refresh={()=>refreshDevices((n)=>n+1)} />}
  {budgetOnly&&(sharedRegister||hasLocalRegister)&&<p><label><input type="checkbox" checked={startHere} onChange={event=>{
    const enabled=event.target.checked;
    try {
      if(enabled) localStorage.setItem(homeKey,"yes"); else localStorage.removeItem(homeKey);
      setStartHere(enabled);
    } catch {setError("This browser could not save your home view.");}
  }}/> Open this encrypted budget when I visit Home on this browser</label></p>}
  {budgetOnly&&<p><Link to="/?standard=1">Open the standard dashboard</Link></p>}
  {budgetOnly&&error&&<ErrorNote message={error}/>}
  {budgetOnly&&policy.data&&!policy.data.sharedRegister&&<Notice>Choose a household space to open the encrypted budget.</Notice>}
  {!budgetOnly&&<section className="card">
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
        <button type="button" className="btn-secondary" disabled={busy||s.offline||!cloud} onClick={()=>void run(async()=>{
          const envelope=await seal();
          persist({version:local.version,envelope});
          const result=await api<{version:number}>(url,{method:"PUT",body:JSON.stringify({version:local.version,envelope})},{queue:false});
          persist({...result,envelope});setRemote(undefined);setNotice("Encrypted notes synced.");
        })}>Sync encrypted notes</button>
        <button type="button" className="btn-quiet" disabled={busy} onClick={()=>{unlock(false);setRecovery("");setText("");showKey(false);setNextKey("");}}>Lock vault</button>
      </div>
      <button type="button" className="btn-quiet" disabled={busy} onClick={()=>showKey(!exportKey)}>{exportKey?"Hide recovery key":"Show recovery key"}</button>
      {!nextKey ? <button type="button" className="btn-quiet" disabled={busy||s.offline||!cloud||!local.version}
        onClick={()=>{setNextKey(createVaultKey());setKeySaved(false);}}>Replace recovery key</button> : <fieldset>
        <legend>Replace the synced recovery key</legend>
        <Field label="New recovery key"><input value={nextKey} readOnly /></Field>
        <label><input type="checkbox" checked={keySaved} onChange={(e)=>setKeySaved(e.target.checked)} /> I saved the new key in a secure place.</label>
        <p><button type="button" className="btn-secondary" disabled={busy||s.offline||!cloud||!keySaved} onClick={()=>void run(async()=>{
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
    <p><button type="button" className="btn-quiet" disabled={busy||s.offline||!cloud} onClick={()=>void run(async()=>{
      setRemote(await api<Snapshot>(url,{cache:"no-store"}));
    })}>Check cloud copy</button></p>
    {remote && cloud && <div>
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
  </section>}
    {!budgetOnly&&<EncryptedLedger owner={owner} space={space} path={scoped(s.householdId,"/encrypted-vault/ledger",space)}
      sourcePath={scoped(s.householdId,"/encrypted-vault/ledger/source",space)} approved={policy.data?.current==="approved"} offline={s.offline}/>}
    {(sharedRegister||(s.offline&&hasLocalRegister))&&<EncryptedLedger
      owner={s.householdId} space={space} path={scoped(s.householdId,"/encrypted-vault/shared-ledger",space)}
      approved={policy.data?.current==="approved"} offline={s.offline}
      shared={{viewer:owner,currency:s.currency,canWrite:access.canWrite,canManage:access.role==="owner",
        sourcePath:scoped(s.householdId,"/encrypted-vault/shared-ledger/source",space)}}/>}
  </>;
}

function DeviceManagement({policy,error,path,refresh}:{policy?:Devices;error?:string;path:string;refresh:()=>void}) {
  const form=useFormError();
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const [newCode,setNewCode]=useState(""),[pairing,setPairing]=useState("");
  const [resetting,setResetting]=useState(false);
  const approved=policy?.current==="approved";
  async function change(body:object, message:string) {
    setBusy(true);setNotice("");
    try {
      await api(path,{method:"POST",body:JSON.stringify(body)},{queue:false});
      setNotice(message);refresh();
    } finally {setBusy(false);}
  }
  return <details className="card"><summary>Cloud vault device approval</summary>
    <p>Device approval controls which signed-in sessions can access the cloud copy. Keep your separate vault recovery key to decrypt it.</p>
    {(error||form.error)&&<ErrorNote message={error||form.error}/>}
    {notice&&<Notice>{notice}</Notice>}
    <button type="button" className="btn-quiet" onClick={refresh} disabled={busy}>Refresh device status</button>
    {policy?.current==="unrestricted"&&!newCode&&<p><button type="button" className="btn-secondary" disabled={busy} onClick={()=>setNewCode(createVaultKey())}>Set up device approval</button></p>}
    {policy?.protected&&!approved&&<>
      <p>{policy.current==="revoked"?"This session was revoked. Sign in again or use your device reset code.":policy.current==="pending"?"Approve this request from another enrolled session.":"This session needs approval to access the cloud copy."}</p>
      {policy.current!=="revoked"&&!resetting&&<form onSubmit={(event)=>form.run(event,async()=>{
        const data=new FormData(event.currentTarget),code=createVaultKey().slice(0,16);
        await change({action:"request",label:data.get("label"),pairingCode:code},"Pairing request saved.");setPairing(code);
      })}>
        <Field label="Name this device"><input name="label" maxLength={50} required disabled={busy} /></Field>
        <button className="btn-secondary" disabled={busy}>{policy.current==="pending"?"Replace pairing code":"Request device approval"}</button>
        {pairing&&<Field label="Enter this pairing code on your approved device"><input value={pairing} readOnly autoComplete="off" /></Field>}
      </form>}
      {!resetting&&<p><button type="button" className="btn-quiet" disabled={busy} onClick={()=>{setResetting(true);setNewCode(createVaultKey());}}>Recover access with a device reset code</button></p>}
    </>}
    {newCode&&(policy?.current==="unrestricted"||resetting)&&<form onSubmit={(event)=>form.run(event,async()=>{
      const data=new FormData(event.currentTarget),label=data.get("label");
      await change(resetting?{action:"reset",label,resetCode:data.get("oldCode"),newResetCode:newCode}:{action:"enable",label,resetCode:newCode},
        resetting?"This session is approved. Other vault sessions were revoked.":"Device approval is enabled.");
      setNewCode("");setResetting(false);setPairing("");
    })}>
      <Field label="Name this device"><input name="label" maxLength={50} required disabled={busy} /></Field>
      {resetting&&<Field label="Previous device reset code"><input type="password" name="oldCode" minLength={43} maxLength={43} autoComplete="off" required disabled={busy} /></Field>}
      <Field label="New device reset code"><input value={newCode} readOnly autoComplete="off" /></Field>
      <p>Save this code separately. After signing in, you can use it to replace all device approvals if you lose access to your approved sessions.</p>
      <label><input type="checkbox" required disabled={busy}/> I saved the new device reset code.</label>
      <p><button className="btn-secondary" disabled={busy}>{resetting?"Reset device access":"Enable device approval"}</button>{" "}
      <button className="btn-quiet" type="button" disabled={busy} onClick={()=>{setNewCode("");setResetting(false);}}>Cancel</button></p>
    </form>}
    {approved&&<>
      <p>Revocation blocks future cloud access. Rotate the vault recovery key if an old device had access to it.</p>
      <ul className="workspace-list">{policy.devices.map((row)=><li key={row.id}>
        <strong>{row.label} · {row.current?"This session":row.approved?"Approved":"Approval requested"}</strong>
        {!row.approved&&<form onSubmit={(event)=>form.run(event,async()=>{
          const data=new FormData(event.currentTarget);
          await change({action:"approve",sessionId:row.id,pairingCode:data.get("code")},"Device approved.");
        })}>
          <Field label="Pairing code from the other device"><input name="code" minLength={16} maxLength={16} autoComplete="off" required disabled={busy} /></Field>
          <button className="btn-secondary" disabled={busy}>Approve device</button>
        </form>}
        {!row.current&&<button className="btn-quiet" type="button" disabled={busy} onClick={()=>{
          form.setError("");void change({action:"revoke",sessionId:row.id},"Device access revoked.")
            .catch((caught)=>form.setError(caught instanceof Error?caught.message:"Could not revoke device access."));
        }}>{row.approved?"Revoke access":"Reject request"}</button>}
      </li>)}</ul>
    </>}
  </details>;
}
