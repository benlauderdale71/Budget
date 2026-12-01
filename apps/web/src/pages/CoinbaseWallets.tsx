import { useState } from "react";
import type { WalletBook } from "@budgetcents/domain/operations";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Notice, useFormError, useLoad } from "../ui.js";

type Amount = { amount: string; currency: string };
type Balances = { accounts: { id: string; name: string; balance: Amount }[]; next: string | null; observedAt: string };
type Activity = { activity: { id: string; type: string; status: string; amount: Amount; created_at: string; network?: { hash?: string | null } | null }[]; next: string | null };
type Connection = { connected: boolean; matches: { exchange_id: string; chain: string; hash: string; quantity: string; observed_at: string }[] };

export function CoinbaseWallets({ bookId, wallets }: { bookId?: string; wallets: WalletBook["wallets"] }) {
  const session = useSession(), { canWrite } = useAccess(), form = useFormError();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false), [note, setNote] = useState("");
  const [balances, setBalances] = useState<Balances>();
  const [activity, setActivity] = useState<Activity>();
  const [account, selectAccount] = useState("");
  const [transaction, selectTransaction] = useState("");
  const [walletKey, selectWallet] = useState("");
  const [consent, setConsent] = useState(false);
  const hidden = Boolean(session.offline || session.user?.privacyMode);
  const url = (suffix: string) => scoped(session.householdId, "/coinbase-wallet" + suffix, session.spaceId);
  const settings = useLoad(() => open && !hidden ? api<Connection>(url(""), { cache: "no-store" }) : Promise.resolve(undefined),
    [session.householdId, session.spaceId, session.tick, hidden, open]);
  if (hidden) return null;
  async function run(job: () => Promise<void>) {
    form.setError(""); setNote(""); setBusy(true);
    try { await job(); }
    catch (caught) { form.setError(caught instanceof Error ? caught.message : "Could not complete the Coinbase request."); }
    finally { setBusy(false); }
  }
  async function getBalances(after?: string) {
    await run(async () => {
      setBalances(await api<Balances>(url(`/balances${after ? "?after=" + encodeURIComponent(after) : ""}`), { cache: "no-store" }));
      selectAccount(""); setActivity(undefined); selectTransaction("");
    });
  }
  async function getActivity(id: string, after?: string) {
    await run(async () => {
      const history = await api<Activity>(url(`/activity/${encodeURIComponent(id)}${after ? "?after=" + encodeURIComponent(after) : ""}`), { cache: "no-store" });
      setActivity(history); selectAccount(id); selectTransaction(""); selectWallet(""); setConsent(false);
    });
  }
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}><summary>Coinbase balances and transfers</summary>
    {(settings.error || form.error) && <ErrorNote message={settings.error || form.error} />}
    {note && <Notice>{note}</Notice>}
    {settings.data && !settings.data.connected && canWrite && <form onSubmit={(event) => form.run(event, async () => {
      const element = event.currentTarget, fields = new FormData(element);
      await run(async () => {
        await api(url(""), { method: "POST", body: JSON.stringify({ name: fields.get("name"), pem: fields.get("pem"), consent: fields.get("consent") === "on" }) }, { queue: false });
        element.reset(); session.bump(); setNote("View-only Coinbase connection saved.");
      });
    })}>
      <p>Use an ECDSA Coinbase CDP API key with View enabled. The server verifies that Trade and Transfer are disabled.</p>
      <Field label="CDP key name"><input name="name" required maxLength={210} placeholder="organizations/…/apiKeys/…" autoComplete="off" /></Field>
      <Field label="CDP private key"><input name="pem" type="password" required maxLength={2500} autoComplete="off" placeholder="Paste the PEM or its escaped-newline value" /></Field>
      <label><input name="consent" type="checkbox" required /> Allow Budget HQ Pro to read the authorized Coinbase portfolio.</label>
      <p><button type="submit" className="btn-secondary" disabled={busy}>Connect Coinbase</button></p>
    </form>}
    {settings.data?.connected && <>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => void getBalances()}>Refresh balances</button>{" "}
      <button type="button" className="btn-quiet" disabled={busy} onClick={() => {
        if (!window.confirm("Disconnect Coinbase and remove the stored key?")) return;
        void run(async () => {
          await api(url(""), { method: "DELETE" }, { queue: false });
          setBalances(undefined); setActivity(undefined); selectTransaction(""); session.bump();
        });
      }}>Disconnect Coinbase</button>
      {balances && <>
        <p>Observed {new Date(balances.observedAt).toLocaleString()}</p>
        <ul className="workspace-list">{balances.accounts.map((row) => <li key={row.id}>
          <span>{row.name} · {row.balance.amount} {row.balance.currency}</span>
          <button type="button" className="btn-quiet" disabled={busy} onClick={() => void getActivity(row.id)}>View activity</button>
        </li>)}</ul>
        {balances.next && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void getBalances(balances.next!)}>Next balance page</button>}
      </>}
      {activity && <>
        <h3>Exchange activity</h3>
        {activity.activity.length === 0 && <p>No activity was returned.</p>}
        <ul className="workspace-list">{activity.activity.map((row) => <li key={row.id}>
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
        {activity.next && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void getActivity(account, activity.next!)}>Next activity page</button>}
      </>}
    </>}
    {settings.data?.matches.length ? <details><summary>Verified withdrawals</summary><ul className="workspace-list">{settings.data.matches.map((match) =>
      <li key={match.exchange_id}>{match.quantity} {match.chain === "bitcoin" ? "BTC" : "ETH"} · {match.hash} · {match.observed_at.slice(0, 10)}</li>)}</ul></details> : null}
  </details>;
}
