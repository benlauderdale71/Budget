import { SavedWalletActivity } from "./SavedWalletActivity.js";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, useLoad } from "../ui.js";

type Kind = "crypto-app" | "crypto-exchange";
type State = { connected: boolean; lastSync: string | null; stale?:boolean; overdue?:boolean; nextSync: string | null; error: string | null; needsKey: boolean;
  snapshot: { accounts: { id: string; name: string; balance: { amount: string; currency: string } }[];
    archived?: boolean; activityError?: string;
    recent?: { id: string; date: string; label: string; amount: string | null; currency: string | null }[] } | null };

export function CryptoComWallets() {
  const session = useSession();
  const [open, setOpen] = useState(false), [kind, setKind] = useState<Kind>("crypto-app");
  if (session.offline || session.user?.privacyMode) return null;
  return <details className="card" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Crypto.com balances and activity</summary>
    {open && <>
      <Field label="Crypto.com account type"><select value={kind} onChange={event => setKind(event.target.value as Kind)}>
        <option value="crypto-app">Crypto.com App</option>
        <option value="crypto-exchange">Crypto.com Exchange</option>
      </select></Field>
      <CryptoComConnection key={JSON.stringify([session.householdId, session.spaceId, kind])} kind={kind} />
    </>}
  </details>;
}

function CryptoComConnection({ kind }: { kind: Kind }) {
  const session = useSession(), { canWrite } = useAccess();
  const [clock, setClock] = useState(0), [busy, setBusy] = useState(false);const [activityLimit,setActivityLimit]=useState(40);
  const [error, setError] = useState(""), [replace, setReplace] = useState(false);
  const url = scoped(session.householdId, "/crypto-com-wallet/" + kind, session.spaceId);
  const refreshUrl = scoped(session.householdId, "/crypto-com-wallet/" + kind + "/refresh", session.spaceId);
  const result = useLoad(() => api<State>(url, { cache: "no-store" }), [url, clock]);
  const data = result.data;
  useEffect(() => {
    const timer = window.setInterval(() => setClock(value => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  async function run(job: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await job(); setClock(value => value + 1); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "The Crypto.com request could not finish."); }
    finally { setBusy(false); }
  }
  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (data?.connected && !window.confirm("Replace this connection? This will remove its saved balances and activity history.")) return;
    const element = event.currentTarget, fields = new FormData(element);
    void run(async () => {
      await api(url, { method: "POST", body: JSON.stringify({ key: fields.get("crypto-provider-key"),
        secret: fields.get("crypto-provider-secret"), consent: fields.get("consent") === "on" }) }, { queue: false });
      element.reset(); setReplace(false);
    });
  }
  return <>
    {(error || result.error || data?.error) && <ErrorNote message={error || result.error || data?.error || ""} />}
    {!data && !result.error && <p role="status">Loading connection status.</p>}
    {data && canWrite && (!data.connected || replace || data.needsKey) && <form onSubmit={connect} autoComplete="off">
      {kind === "crypto-app" ? <p>In the Crypto.com App, open More → Agent Key. Turn off Execute trades and copy the API key and secret. The provider sets the expiration date.</p> :
        <p>In Crypto.com Exchange, open Manage Account → API Management. Create a key with Can Read enabled and trading and withdrawals disabled.</p>}
      <Field label="API key"><input name="crypto-provider-key" required minLength={12} maxLength={300} autoComplete="off" data-1p-ignore /></Field>
      <Field label="API secret"><input name="crypto-provider-secret" type="password" required minLength={12} maxLength={300} autoComplete="new-password" data-1p-ignore /></Field>
      <label><input type="checkbox" name="consent" required /> Allow Budget HQ Pro to sync balances and activity. I disabled write permissions on this key.</label>
      <p><button className="btn-secondary" type="submit" disabled={busy}>{data.connected ? "Replace key" : "Connect Crypto.com"}</button></p>
    </form>}
    {data?.connected && <>
      <p>{data.lastSync ? "Last synced " + new Date(data.lastSync).toLocaleString() : "Waiting for first sync"} · scheduled approximately every 15 minutes. {data.nextSync&&<>Next attempt {new Date(data.nextSync).toLocaleString()}.</>}</p><p className="muted">The last refresh is not the date of the last trade. Activity displayed here is an exchange history, not posted household transactions.</p>{data.overdue && <ErrorNote message="Automatic refresh is overdue. Check the connection or refresh now."/>}{data.stale&&<ErrorNote message="Wallet transaction history has not successfully synced in the last 12 hours."/>}
      {canWrite && <button type="button" className="btn-secondary" disabled={busy || data.needsKey}
        onClick={() => void run(() => api(refreshUrl, { method: "POST" }, { queue: false }))}>Refresh now</button>}
      {canWrite && !replace && !data.needsKey && <button type="button" className="btn-quiet" onClick={() => setReplace(true)}>Replace key</button>}
      <button type="button" className="btn-quiet" disabled={busy} onClick={() => {
        if (window.confirm("Disconnect this Crypto.com account and remove its saved credentials, balances and activity history?"))
          void run(() => api(url, { method: "DELETE" }, { queue: false }));
      }}>Disconnect</button>
      {data.snapshot && <>
        <ul className="workspace-list">{data.snapshot.accounts.map(row => <li key={row.id}>{row.name} · {row.balance.amount} {row.balance.currency}</li>)}</ul>
        {data.snapshot.archived && <SavedWalletActivity provider={kind}/>}
        {data.snapshot.activityError && <p role="status">{data.snapshot.activityError}</p>}
        {data.snapshot.recent?.length ? <details><summary>Recent activity</summary>
          <ul className="workspace-list">{data.snapshot.recent.slice(0, activityLimit).map(row => <li key={row.id}>
            {row.date ? row.date.slice(0, 10) + " · " : ""}{row.label}{row.amount !== null && " · " + row.amount}
            {row.currency && " " + row.currency}</li>)}</ul>{data.snapshot.recent.length>activityLimit&&<button className="btn-quiet" type="button" onClick={()=>setActivityLimit(n=>n+40)}>Show older activity</button>}
        </details> : null}
      </>}
    </>}
  </>;
}
