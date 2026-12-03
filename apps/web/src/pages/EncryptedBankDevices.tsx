import { useState } from "react";
import { api } from "../api.js";
import { useSession } from "../session.js";
import { ErrorNote, Field, useFormError, useLoad } from "../ui.js";

type BankDevice={id:string;label:string;expires_at:string};

export function EncryptedBankDevices({path}:{path:string}) {
  const [revision,refresh]=useState(0),[busy,setBusy]=useState(false);
  const [token,setToken]=useState("");
  const form=useFormError();
  const url=new URL(path,window.location.origin);
  url.pathname+="/bank-devices";
  const endpoint=url.pathname+url.search;
  const devices=useLoad(()=>api<BankDevice[]>(endpoint,{cache:"no-store"}),[endpoint,revision]);
  const errors=devices.error||form.error;
  return <details className="card"><summary>Encrypted bank sync devices</summary>
    <p>Authorize the Windows helper for this encrypted budget, then configure it on your PC. The device token expires after 30 days or when the approving session ends.</p>
    {errors&&<ErrorNote message={errors}/>}
    <form onSubmit={event=>form.run(event,async()=>{
      const element=event.currentTarget as HTMLFormElement,fields=new FormData(element);
      setBusy(true);setToken("");
      try {
        const result=await api<{token:string}>(endpoint,{method:"POST",body:JSON.stringify({action:"create",label:fields.get("label")})},{queue:false});
        setToken(result.token);refresh(value=>value+1);element.reset();
      } finally {setBusy(false);}
    })}>
      <Field label="Windows device name"><input name="label" maxLength={50} required disabled={busy}/></Field>
      <button className="btn-secondary" disabled={busy}>Create bank sync token</button>
    </form>
    {token&&<p><label>New device token <input value={token} type="password" autoComplete="off" readOnly
      onFocus={event=>event.currentTarget.select()}/></label>{" "}
      <button type="button" className="btn-quiet" onClick={async()=>{
        try {await navigator.clipboard.writeText(token);setToken("");}
        catch {form.setError("Could not copy the token. Select the token field and copy it manually.");}
      }}>Copy and close</button></p>}
    {devices.data?.length?<ul className="workspace-list">{devices.data.map(device=><li key={device.id}>
      {device.label} · expires {new Date(device.expires_at).toLocaleDateString()}{" "}
      <button type="button" className="btn-quiet" disabled={busy} onClick={async()=>{
        setBusy(true);setToken("");form.setError("");
        try {
          await api(endpoint,{method:"POST",body:JSON.stringify({action:"revoke",deviceId:device.id})},{queue:false});
          refresh(value=>value+1);
        } catch(error) {form.setError(error instanceof Error?error.message:"Could not revoke this device.");}
        finally {setBusy(false);}
      }}>Revoke</button>
    </li>)}</ul>:null}
  </details>;
}

export function EncryptedPrimarySetting({path}:{path:string}) {
  const session=useSession();
  const url=new URL(path,window.location.origin);
  url.pathname+="/primary";
  const endpoint=url.pathname+url.search;
  const state=useLoad(()=>api<{enabled:boolean;migrated:boolean}>(endpoint,{cache:"no-store"}),[endpoint,session.tick]);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  return <section className="card">
    <h3>Household primary budget</h3>
    <p>Choose the budget that opens on Home for this household space. Selecting the encrypted budget suspends standard SimpleFIN posting to its accounts.</p>
    {(error||state.error)&&<ErrorNote message={error||state.error||""}/>}
    {!state.loading&&state.data&&!state.data.migrated&&<p>Migrate the shared standard budget to enable this choice.</p>}
    {state.data?.migrated&&<label><input type="checkbox" checked={state.data.enabled} disabled={busy||state.loading} onChange={async(event)=>{
      const enabled=event.target.checked;
      setBusy(true);setError("");
      try {await api(endpoint,{method:"PUT",body:JSON.stringify({enabled})},{queue:false});session.bump();}
      catch(error) {setError(error instanceof Error?error.message:"Could not change the household primary budget.");}
      finally {setBusy(false);}
    }}/> Use the encrypted budget as Home for this household space</label>}
  </section>;
}
