import { SavedWalletActivity } from "./SavedWalletActivity.js";
import { useEffect, useRef, useState } from "react";
import type { WalletBook } from "@budgetcents/domain/operations";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Notice, useFormError, useLoad } from "../ui.js";

type Amount = { amount: string; currency: string };
type Balances = { accounts: { id: string; name: string; balance: Amount }[]; next: string | null; observedAt: string };
type Activity = { activity: { id: string; type: string; status: string; amount: Amount; created_at: string; network?: { hash?: string | null } | null }[]; next: string | null };
type Connection = { connected: boolean; snapshot: (Balances & { archived?: boolean; coinbaseActivity?: Record<string, Activity> }) | null; lastSync: string | null; stale?:boolean; overdue?:boolean; nextSync: string | null; error: string | null;
  needsKey: boolean; matches: { exchange_id: string; chain: string; hash: string; quantity: string; observed_at: string }[] };

export function CoinbaseWallets({ bookId, wallets }: { bookId?: string; wallets: WalletBook["wallets"] }) {
  const session = useSession(), { canWrite } = useAccess(), form = useFormError();
  const [open, setOpen] = useState(false);
  const [clock, setClock] = useState(0), [replace, setReplace] = useState(false);
  const keyNameField = useRef<HTMLInputElement>(null), keyField = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false), [note, setNote] = useState("");
  const [balances, setBalances] = useState<Balances>();
  const [activity, setActivity] = useState<Activity>();
  const [useSavedActivity, setUseSavedActivity] = useState(false);
  const [account, selectAccount] = useState("");
  const [transaction, selectTransaction] = useState("");
  const [walletKey, selectWallet] = useState("");
  const [consent, setConsent] = useState(false);
  const hidden = Boolean(session.offline || session.user?.privacyMode);
  const url = (suffix: string) => scoped(session.householdId, "/coinbase-wallet" + suffix, session.spaceId);
  const settings = useLoad(() => open && !hidden ? api<Connection>(url(""), { cache: "no-store" }) : Promise.resolve(undefined),
    [session.householdId, session.spaceId, session.tick, hidden, open, clock]);
  useEffect(() => {
    if (!open || hidden) return;
    const timer = window.setInterval(() => setClock(value => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [open, hidden]);
  useEffect(() => {
    setBalances(undefined); setActivity(undefined); selectAccount(""); selectTransaction(""); setReplace(false);
  }, [session.householdId, session.spaceId]);
  const shownBalances = balances ?? settings.data?.snapshot;
  const shownActivity = useSavedActivity ? settings.data?.snapshot?.coinbaseActivity?.[account] ?? activity : activity;
  if (hidden) return null;
  async function run(job: () => Promise<void>) {
    form.setError(""); setNote(""); setBusy(true);
    try { await job(); }
    catch (caught) { form.setError(caught instanceof Error ? caught.message : "Could not complete the Coinbase request."); }
    finally { setBusy(false); }
  }
  async function getBalances(after?: string) {
    await run(async () => {
      if (after) setBalances(await api<Balances>(url(`/balances?after=${encodeURIComponent(after)}`), { cache: "no-store" }));
      else {
        await api<Connection>(url("/refresh"), { method: "POST" }, { queue: false });
        setBalances(undefined); setClock(value => value + 1);
      }
      selectAccount(""); setActivity(undefined); selectTransaction("");
    });
  }
  async function getActivity(id: string, after?: string) {
    await run(async () => {
      const cached = after ? undefined : settings.data?.snapshot?.coinbaseActivity?.[id];
      const history = cached ?? await api<Activity>(url(`/activity/${encodeURIComponent(id)}${after ? "?after=" + encodeURIComponent(after) : ""}`), { cache: "no-store" });
      setUseSavedActivity(Boolean(cached));
      setActivity(history); selectAccount(id); selectTransaction(""); selectWallet(""); setConsent(false);
    });
  }
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}><summary>Coinbase balances and transfers</summary>
    {(settings.error || form.error) && <ErrorNote message={settings.error || form.error} />}
    {settings.data?.error && <ErrorNote message={settings.data.error} />}
    {note && <Notice>{note}</Notice>}
    {settings.data && (!settings.data.connected || replace || settings.data.needsKey) && canWrite && <form autoComplete="off" onSubmit={(event) => form.run(event, async () => {
      if (settings.data?.connected && !window.confirm("Replace this connection? This will remove its saved balances and activity history.")) return;
      const element = event.currentTarget, fields = new FormData(element);
      await run(async () => {
        await api(url(""), { method: "POST", body: JSON.stringify({ name: fields.get("cdp-key-name"), pem: fields.get("cdp-key-pem"), consent: fields.get("consent") === "on" }) }, { queue: false });
        element.reset(); setReplace(false); setBalances(undefined); setActivity(undefined);
        session.bump(); setNote("View-only Coinbase connection saved.");
      });
    })}>
      <p>Create an ECDSA key in the <a href="https://portal.cdp.coinbase.com/" target="_blank" rel="noreferrer">Coinbase Developer Platform</a> with View enabled and Trade and Transfer disabled. Copy the key name and private key from Coinbase.</p>
      <Field label="Load Coinbase key JSON (optional)"><input type="file" accept=".json,application/json" onChange={(event) => {
        const selected = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (!selected) return;
        void run(async () => {
          if (selected.size > 10_000) throw new Error("Choose the small JSON key file downloaded from Coinbase.");
          let data: { name?: unknown; privateKey?: unknown } | null;
          try { data = JSON.parse(await selected.text()); }
          catch { throw new Error("The Coinbase key file could not be read as JSON."); }
          if (typeof data?.name !== "string" || !data.name.startsWith("organizations/") || typeof data.privateKey !== "string")
            throw new Error("Choose the Coinbase key JSON containing name and privateKey.");
          if (keyNameField.current && keyField.current) {
            keyNameField.current.value = data.name;
            keyField.current.value = data.privateKey.trim().replace(/\r?\n/g, "\\n");
          }
        });
      }} /></Field>
      <Field label="CDP key name"><input ref={keyNameField} name="cdp-key-name" required maxLength={210} placeholder="organizations/…/apiKeys/…" autoComplete="off" data-1p-ignore /></Field>
      <Field label="CDP private key"><input ref={keyField} name="cdp-key-pem" type="password" required maxLength={2500} autoComplete="new-password" data-1p-ignore
        placeholder="-----BEGIN EC PRIVATE KEY-----" onPaste={(event) => {
          const pasted = event.clipboardData.getData("text");
          if (/\r?\n/.test(pasted)) { event.preventDefault(); event.currentTarget.value = pasted.trim().replace(/\r?\n/g, "\\n"); }
        }} /></Field>
      <label><input name="consent" type="checkbox" required /> Allow Budget HQ Pro to read the authorized Coinbase portfolio.</label>
      <p><button type="submit" className="btn-secondary" disabled={busy}>{settings.data.connected ? "Replace Coinbase key" : "Connect Coinbase"}</button></p>
    </form>}
    {settings.data?.connected && <>
      <p>{settings.data.lastSync ? "Last synced " + new Date(settings.data.lastSync).toLocaleString() : "Waiting for first sync"} · scheduled approximately every 15 minutes. {settings.data.nextSync&&<>Next attempt {new Date(settings.data.nextSync).toLocaleString()}.</>}</p><p className="muted">The last refresh is not the date of the last trade. Activity displayed here is an exchange history, not posted household transactions.</p>{settings.data.overdue && <ErrorNote message="Automatic refresh is overdue. Check the connection or refresh now."/>}{settings.data.stale&&<ErrorNote message="Wallet transaction history has not successfully synced in the last 12 hours."/>}
      <button type="button" className="btn-secondary" disabled={busy || !canWrite || settings.data.needsKey} onClick={() => void getBalances()}>Refresh balances</button>{" "}
      {canWrite && !replace && !settings.data.needsKey && <button type="button" className="btn-quiet" onClick={() => setReplace(true)}>Replace key</button>}
      <button type="button" className="btn-quiet" disabled={busy} onClick={() => {
        if (!window.confirm("Disconnect Coinbase and remove the stored key and all saved Coinbase history?")) return;
        void run(async () => {
          await api(url(""), { method: "DELETE" }, { queue: false });
          setBalances(undefined); setActivity(undefined); selectTransaction(""); setReplace(false); session.bump();
        });
      }}>Disconnect Coinbase</button>
      {shownBalances && <>
        <p>Observed {new Date(shownBalances.observedAt).toLocaleString()}</p>
        <ul className="workspace-list">{shownBalances.accounts.map((row) => <li key={row.id}>
          <span>{row.name} · {row.balance.amount} {row.balance.currency}</span>
          <button type="button" className="btn-quiet" disabled={busy} onClick={() => void getActivity(row.id)}>View activity</button>
        </li>)}</ul>
        {shownBalances.next && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void getBalances(shownBalances.next!)}>Next balance page</button>}
      </>}
      {shownActivity && <>
        <h3>Exchange activity</h3>
        {settings.data?.snapshot?.archived && <SavedWalletActivity key={account} provider="coinbase" account={account}/>}
        {shownActivity.activity.length === 0 && <p>No activity was returned.</p>}
        <ul className="workspace-list">{shownActivity.activity.map((row) => <li key={row.id}>
          <span>{row.created_at.slice(0, 10)} · {row.type} · {row.status} · {row.amount.amount} {row.amount.currency}</span>
          {settings.data?.matches.some((match) => match.exchange_id === row.id) ? <span>Matched to a public wallet</span> :
            row.type === "send" && row.status === "completed" && row.network?.hash && row.amount.amount.startsWith("-") &&
            ["BTC", "ETH"].includes(row.amount.currency) && <button type="button" className="btn-quiet" disabled={!canWrite || busy || !bookId}
              onClick={() => { selectTransaction(row.id); selectWallet(""); setConsent(false); }}>Verify withdrawal</button>}
        </li>)}</ul>
        {!bookId && <p>Save the wallet watchlist before reconciling a withdrawal.</p>}
        {transaction && <form onSubmit={(event) => form.run(event, async () => run(async () => {
          await api(url("/match"), { method: "POST", body: JSON.stringify({ account, transactionId: transaction, bookId, walletKey, consent }) }, { queue: false });
          selectTransaction(""); setNote("The withdrawal matched the public address and exact on-chain amount."); session.bump();
        }))}>
          <Field label="Receiving wallet"><select value={walletKey} required onChange={(event) => selectWallet(event.target.value)}>
            <option value="">Choose a saved address</option>{wallets.filter((wallet) => !wallet.tokenAddress && ["bitcoin", "ethereum"].includes(wallet.chain))
              .map((wallet) => <option key={wallet.key} value={wallet.key}>{wallet.label || wallet.address}</option>)}
          </select></Field>
          <label><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} /> Check the public transaction and address on the selected network.</label>
          <p><button type="submit" className="btn-secondary" disabled={!consent || !walletKey || busy || !bookId || !canWrite}>Verify and save withdrawal match</button></p>
        </form>}
        {shownActivity.next && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void getActivity(account, shownActivity.next!)}>Next activity page</button>}
      </>}
    </>}
    {settings.data?.matches.length ? <details><summary>Verified withdrawals</summary><ul className="workspace-list">{settings.data.matches.map((match) =>
      <li key={match.exchange_id}>{match.quantity} {match.chain === "bitcoin" ? "BTC" : "ETH"} · {match.hash} · {match.observed_at.slice(0, 10)}</li>)}</ul></details> : null}
  </details>;
}
