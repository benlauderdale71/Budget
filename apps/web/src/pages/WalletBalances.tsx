import { useState } from "react";
import { formatChainUnits, isWalletAsset, walletAssetKey, type WalletBook } from "@budgetcents/domain/operations";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Page } from "../ui.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";
import { CoinbaseWallets } from "./CoinbaseWallets.js";
import { CryptoComWallets } from "./CryptoComWallets.js";

type Wallet = WalletBook["wallets"][number];
type Balance = { unit: string; decimals: number; smallestUnits: string; pendingDelta: string | null; observedAt: string; source: string; slot?: number; block?: string };
const empty: WalletBook = { kind: "wallet-book", wallets: [] };

export function WalletBalances() {
  const s = useSession();
  return <Page title="Crypto wallet balances" lede="Check Bitcoin, Solana, and Ethereum balances and watch specific ERC-20 or SPL tokens.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="wallet-book" empty={empty} createTitle="Wallet watchlist" render={({ value, change, record, dirty }) => <><section className="card">
      <h2>Public addresses</h2>
      <p>Enter public receiving addresses and token identifiers only. Refreshing sends them to the selected public network provider.</p>
      {value.wallets.map((wallet) => <WalletEntry key={wallet.key} wallet={wallet} edit={(patch) => change({ ...value, wallets: value.wallets.map((row) => row.key === wallet.key ? { ...row, ...patch } : row) })}
        remove={() => change({ ...value, wallets: value.wallets.filter((row) => row.key !== wallet.key) })} />)}
      <button type="button" className="btn-secondary" disabled={value.wallets.length >= 25} onClick={() => change({ ...value, wallets: [...value.wallets, { key: crypto.randomUUID(), label: "", chain: "bitcoin", address: "" }] })}>Add address</button>
    </section><CoinbaseWallets key={record?.id ?? "new"} bookId={dirty ? undefined : record?.id} wallets={value.wallets} /></>} />
    <CryptoComWallets key={`${s.householdId}:${s.spaceId}`} />
  </Page>;
}

function WalletEntry({ wallet, edit, remove }: { wallet: Wallet; edit: (patch: Partial<Wallet>) => void; remove: () => void }) {
  const s = useSession();
  const [state, setState] = useState<{ key: string; balance?: Balance; error?: string }>();
  const [busy, setBusy] = useState(false);
  const key = walletAssetKey(wallet.chain, wallet.address, wallet.tokenAddress);
  const result = state?.key === key ? state.balance : undefined;

  async function refresh() {
    setBusy(true);
    setState(undefined);
    try {
      const balance = await api<Balance>(scoped(s.householdId, "/planning-workspaces/wallet-balance", s.spaceId), {
        method: "POST", body: JSON.stringify({ chain: wallet.chain, address: wallet.address, tokenAddress: wallet.tokenAddress }), cache: "no-store",
      }, { queue: false });
      setState({ key, balance });
    } catch (error) { setState({ key, error: error instanceof Error ? error.message : "Could not refresh the balance." }); }
    finally { setBusy(false); }
  }

  return <fieldset><legend>{wallet.label || "Wallet address"}</legend>
    <div className="workspace-grid">
      <Field label="Wallet label"><input value={wallet.label} maxLength={150} onChange={(event) => edit({ label: event.target.value })} /></Field>
      <Field label="Network"><select value={wallet.chain} onChange={(event) => edit({ chain: event.target.value as Wallet["chain"], address: "", tokenAddress: undefined })}><option value="bitcoin">Bitcoin mainnet</option><option value="solana">Solana mainnet</option><option value="ethereum">Ethereum mainnet</option></select></Field>
      <Field label="Public receiving address"><input type={s.user?.privacyMode ? "password" : "text"} value={wallet.address} maxLength={90} autoComplete="off" spellCheck={false} disabled={!!s.user?.privacyMode}
        onChange={(event) => {
          const text = event.target.value.trim();
          edit({ address: wallet.chain === "bitcoin" && /^BC1/.test(text) && text.toUpperCase() === text ? text.toLowerCase() : text });
        }} /></Field>
      {wallet.chain !== "bitcoin" && <Field label={wallet.chain === "ethereum" ? "ERC-20 contract address (optional)" : "SPL token mint (optional)"}>
        <input type={s.user?.privacyMode ? "password" : "text"} value={wallet.tokenAddress ?? ""} maxLength={90} autoComplete="off" spellCheck={false}
          disabled={!!s.user?.privacyMode} onChange={(event) => edit({ tokenAddress: event.target.value.trim() || undefined })} />
      </Field>}
    </div>
    {result?.block && <p>Finalized block {result.block}</p>}
    {state?.key === key && state.error && <ErrorNote message={state.error} />}
    {result && <p role="status">{s.user?.privacyMode ? "Balance hidden" : `${formatChainUnits(result.smallestUnits, result.decimals)} ${result.unit}`}
      {!s.user?.privacyMode && result.pendingDelta && result.pendingDelta !== "0" && ` · Pending change ${formatChainUnits(result.pendingDelta, result.decimals)} ${result.unit}`}
      {result.slot != null && ` · Slot ${result.slot}`} · Checked {new Date(result.observedAt).toLocaleString()} via {result.source}</p>}
    <button type="button" className="btn-secondary" disabled={busy || s.offline || !!s.user?.privacyMode || !isWalletAsset(wallet.chain, wallet.address, wallet.tokenAddress)} onClick={() => void refresh()}>{busy ? "Checking balance" : "Refresh balance"}</button>
    {!s.user?.privacyMode && !s.offline && wallet.chain!=="ethereum" && !wallet.tokenAddress && isWalletAsset(wallet.chain,wallet.address) &&
      <AddressActivity key={key} wallet={wallet}/>}
    <button type="button" className="btn-quiet" onClick={remove}>Remove address</button>
  </fieldset>;
}

type AddressPage={items:{id:string;date:string|null;status:string;height:number;delta:string|null}[];next:string|null};
function AddressActivity({wallet}:{wallet:Wallet}) {
  const s=useSession();
  const [page,setPage]=useState<AddressPage>(),[busy,setBusy]=useState(false),[error,setError]=useState("");
  async function load(after?:string) {
    setBusy(true);setError("");
    try {
      const response=await api<AddressPage>(scoped(s.householdId,"/planning-workspaces/wallet-activity",s.spaceId),
        {cache:"no-store",method:"POST",body:JSON.stringify({wallet:{chain:wallet.chain,address:wallet.address},after})},{queue:false});
      setPage(response);
    } catch {setError("Could not verify activity. Try again later.");}
    finally {setBusy(false);}
  }
  return <div>
    <button type="button" disabled={busy} className="btn-secondary" onClick={()=>void load()}>{page?"Refresh latest activity":"View address activity"}</button>
    {error && <ErrorNote message={error}/>}
    {page && <>
      <p>{wallet.chain==="bitcoin"?"Net BTC change at this address, including change outputs.":"Finalized signatures involving this address. These may include non-transfer activity."} No entries are added to your budget.</p>
      {!page.items.length && <p>No more activity returned.</p>}
      <ul className="workspace-list">{page.items.map(e=><li key={e.id}>
        {e.date?.slice(0,10)} · {e.status} · {wallet.chain==="bitcoin"?"Block":"Slot"} {e.height}
        {e.delta!==null && " · "+(e.delta.startsWith("-")?"−":"+")+formatChainUnits(e.delta.replace(/^-/,""),8)+" BTC"}
        <details><summary>Transaction ID</summary><code style={{overflowWrap:"anywhere"}}>{e.id}</code></details>
      </li>)}</ul>
      {page.next && <button type="button" className="btn-quiet" disabled={busy} onClick={()=>void load(page.next!)}>Older activity</button>}
    </>}
  </div>;
}
