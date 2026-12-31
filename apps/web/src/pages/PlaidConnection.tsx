import { lazy, Suspense, useState } from "react";
import { Link } from "react-router-dom";
import { toCsv } from "@budgetcents/domain/importers";
import { api } from "../api.js";
import { saveTextFile } from "../device-suite.js";
import { minorToInput as decimal, todayISO } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";

const TradeImport = lazy(async () => ({ default: (await import("./BrokerageImport.js")).BrokerageTradesForm }));

type Product = "transactions" | "liabilities" | "investments";
type SyncTarget={id:string;connection_id:string;external_account_id:string;account_id:string;space_id:string;account_name:string;last_success_at:string|null;next_attempt_at:string;latest_posted:string|null;latest_pending:string|null;pending_count:number;imported_count:number;held_count:number;last_error:string|null};
type SyncResult={status:string;imported:number;held:number;pending:number;error?:string};
const syncMessage=(r:SyncResult)=>r.status==="synced"?r.imported+" new posted transactions imported · "+r.held+" need review · "+r.pending+" pending at bank.":r.error??"Sync is already running or was attempted in the last 15 minutes.";
type Connection = { id: string; institution: string; product: Product; env: string; discovery_error?:string|null };
type Debt = { name: string; mask: string | null; currency: string | null; statementDate: string | null; statementMinor: number | null;
  minimumMinor: number | null; scheduledMinor: number | null; dueDate: string | null };
type History = { start: string; end: string; nextOffset: number | null; accounts: { id: string; name: string; mask: string | null }[];
  transactions: { id: string; accountId: string; date: string; payee: string; originalDescription?: string;
    bankCategory?: string; amountMinor: number; currency: string }[] };
export type PlaidImportSource = {
  householdId: string;
  userId: string;
  spaceId: string;
  connectionId: string;
  accountId: string;
  accountLabel: string;
  start: string;
  end: string;
};

function bankCsv(rows: History["transactions"]) {
  return toCsv(rows.map((row) => ({
    Date: row.date, Payee: row.payee,
    Debit: row.amountMinor < 0 ? decimal(-row.amountMinor, row.currency) : "",
    Credit: row.amountMinor > 0 ? decimal(row.amountMinor, row.currency) : "", Currency: row.currency,
    "Transaction ID": row.id,
    "Original Description": row.originalDescription ?? "",
    "Transaction Category": row.bankCategory ?? "",
  })));
}

export async function loadPlaidImport(source: PlaidImportSource, currency: string) {
  const path = scoped(source.householdId, `/providers/plaid/${encodeURIComponent(source.connectionId)}/refresh`);
  const rows = new Map<string, History["transactions"][number]>();
  let offset = 0;
  for (let page = 0; page < 5; page++) {
    const history = await api<History>(path, {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify({ start: source.start, end: source.end, offset, accountId: source.accountId }),
    }, { queue: false });
    for (const row of history.transactions) {
      if (row.accountId !== source.accountId) continue;
      if (row.currency !== currency) throw new Error("Choose a budget account with the same currency as the Plaid transactions.");
      rows.set(row.id, row);
    }
    if (history.nextOffset == null) {
      if (!rows.size) throw new Error("Plaid returned no posted transactions for this account and date range.");
      return bankCsv([...rows.values()]);
    }
    offset = history.nextOffset;
  }
  throw new Error("This date range contains more than 2,500 bank entries. Shorten the date range and preview again.");
}

type Brokerage = Omit<History, "transactions"> & {
  positions: { accountId: string; symbol: string | null; name: string; assetClass: string; cashEquivalent: boolean; quantity: number | null; basisMinor: number | null;
    priceMinor: number | null; valueMinor: number | null; pricedOn: string | null; currency: string | null }[];
  trades: { accountId: string; id: string; date: string; symbol: string | null; kind: string; subtype: string; quantity: number | null;
    assetClass: string | null; cashEquivalent: boolean;
    amountMinor: number | null; feeMinor: number | null; currency: string | null; correction: boolean }[];
};
type Snapshot = { observedAt: string } & ({ liabilities: Debt[] } | History | Brokerage);

export function PlaidConnection({ spaceId }: { spaceId?: string }) {
  const session = useSession();
  const access = useAccess();
  const path = scoped(session.householdId, "/providers/plaid");
  const storageKey = `budget-hq-plaid:${session.householdId}`;
  const [tick, reload] = useState(0);
  const [ticket, setTicket] = useState(() => sessionStorage.getItem(storageKey) ?? "");
  const [hostedUrl, setHostedUrl] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const form = useFormError();
  const state = useLoad(() => api<{ configured: boolean; env: string | null; connections: Connection[]; syncTargets?:SyncTarget[] }>(path, { cache: "no-store" }), [path, tick]);
  return <details className="card">
    <summary>Plaid bank and credit connections</summary>
    <p>Authorize an institution in Plaid. Review and import posted transactions to see them in Activity and reports. Credit statements show what the institution reports.</p>
    {state.error && <ErrorNote message={state.error} onRetry={() => reload((value) => value + 1)} />}
    {form.error && <ErrorNote message={form.error} />}
    {note && <Notice>{note}</Notice>}
    {state.data && !state.data.configured && <Notice>Provider needed. Activate Plaid and configure the server encryption key.</Notice>}
    {state.data?.env === "sandbox" && <Notice>Plaid is in sandbox mode for test institutions.</Notice>}
    {state.data?.configured && access.canWrite && <>
      <form onSubmit={(event) => form.run(event, async () => {
        const data = new FormData(event.currentTarget);
        setBusy(true); setNote("");
        try {
          const result = await api<{ hostedUrl: string; ticket: string }>(`${path}/start`, {
            method: "POST", body: JSON.stringify({ product: data.get("product"), consent: data.get("consent") === "on" }),
          }, { queue: false });
          setTicket(result.ticket); setHostedUrl(result.hostedUrl); sessionStorage.setItem(storageKey, result.ticket);
        } finally { setBusy(false); }
      })}>
        <Field label="Data to authorize"><select name="product"><option value="transactions">Bank transaction history</option><option value="liabilities">Credit and loan statements</option><option value="investments">Brokerage holdings and activity</option></select></Field>
        <label><input name="consent" type="checkbox" required /> Allow Budget HQ Pro to read the selected data through Plaid.</label>
        <p><button className="btn-secondary" disabled={busy || session.offline}>Create Plaid authorization link</button></p>
      </form>
      {hostedUrl && <p><a className="btn" href={hostedUrl} target="_blank" rel="noreferrer">Authorize the institution on Plaid</a></p>}
      {ticket && <button className="btn-secondary" type="button" disabled={busy || session.offline} onClick={async () => {
        setBusy(true); form.setError("");
        try {
          await api(`${path}/finish`, { method: "POST", body: JSON.stringify({ ticket }) }, { queue: false });
          sessionStorage.removeItem(storageKey); setTicket(""); setHostedUrl(""); setNote("Plaid connection saved."); reload((value) => value + 1);
        } catch (error) { form.setError(error instanceof Error ? error.message : "Could not finish the Plaid connection."); }
        finally { setBusy(false); }
      }}>Finish after authorizing</button>}
    </>}
    {state.data?.connections.map((connection) => <PlaidItem key={connection.id} connection={connection} targets={(state.data?.syncTargets??[]).filter(t=>t.connection_id===connection.id)} onSync={()=>reload(v=>v+1)} path={path} spaceId={spaceId} onRemoved={() => reload((value) => value + 1)} />)}
  </details>;
}

function PlaidItem({ connection, targets, onSync, path, spaceId, onRemoved }: { connection: Connection; targets:SyncTarget[];onSync:()=>void;path: string; spaceId?: string; onRemoved: () => void }) {
  const session = useSession();
  const access = useAccess();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [destination,setDestination]=useState(""),[consent,setConsent]=useState(false),[syncNote,setSyncNote]=useState("");
  const ledger=useLoad(()=>connection.product==="transactions"&&spaceId?api<{accounts:{id:string;name:string;kind:string;archived?:boolean}[]}>(scoped(session.householdId,"/dashboard",spaceId)):Promise.resolve(null),[session.householdId,spaceId,session.tick,connection.product]);
  const [busy, setBusy] = useState(false);
  const [account, selectAccount] = useState("");
  const [error, setError] = useState("");
  const [rangeStart, setRangeStart] = useState("");
  const [rangeEnd, setRangeEnd] = useState("");
  const [firstPage, setFirstPage] = useState(true);
  const hidden = Boolean(session.user?.privacyMode);
  async function refresh(next?: History | Brokerage) {
    setBusy(true); setError("");
    try {
      setSnapshot(await api<Snapshot>(`${path}/${connection.id}/refresh`, { method: "POST", body: JSON.stringify(next ? {
        offset: next.nextOffset, start: next.start, end: next.end,
      } : { start: rangeStart || undefined, end: rangeEnd || undefined }) }, { queue: false }));
      setFirstPage(!next);
      if (!next) selectAccount("");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not refresh Plaid."); }
    finally { setBusy(false); }
  }
  const history = snapshot && "transactions" in snapshot ? snapshot : undefined;
  const brokerage = snapshot && "positions" in snapshot ? snapshot : undefined;
  const debts = snapshot && "liabilities" in snapshot ? snapshot.liabilities : undefined;
  const rows = history?.transactions.filter((row) => row.accountId === account) ?? [];
  const sourceAccount = history?.accounts.find((item) => item.id === account);
  const importSource: PlaidImportSource | null = history && sourceAccount && session.user && spaceId ? {
    householdId: session.householdId, userId: session.user.id, spaceId, connectionId: connection.id, accountId: sourceAccount.id,
    accountLabel: sourceAccount.name + (sourceAccount.mask ? ` •••• ${sourceAccount.mask}` : ""),
    start: history.start, end: history.end,
  } : null;
  const money = (minor: number | null, code: string | null) => minor == null || code == null ? "Unavailable" : <Money minor={minor} currency={code} />;
  return <section className="card"><h3>{connection.institution}</h3>
    {connection.env === "sandbox" && <p>Sandbox connection</p>}
    {error && <ErrorNote message={error} />}
    {connection.product !== "liabilities" && !hidden && <div className="row">
      <Field label="Activity from"><input type="date" value={rangeStart} max={rangeEnd || todayISO()} onChange={(event) => setRangeStart(event.target.value)} /></Field>
      <Field label="Activity through"><input type="date" value={rangeEnd} min={rangeStart} max={todayISO()} onChange={(event) => setRangeEnd(event.target.value)} /></Field>
    </div>}
    <div className="row">
      <button type="button" className="btn-secondary" disabled={busy || session.offline || hidden} onClick={() => void refresh()}>
        {connection.product === "liabilities" ? "Refresh credit and loan statements" : connection.product === "investments" ? "Preview brokerage holdings and activity" : "Preview bank history"}</button>
      <button type="button" className="btn-quiet" disabled={busy || session.offline} onClick={async () => {
        if (!window.confirm("Disconnect this institution from Plaid?")) return;
        setBusy(true); setError("");
        try { await api(`${path}/${connection.id}`, { method: "DELETE" }, { queue: false }); onRemoved(); }
        catch (caught) { setError(caught instanceof Error ? caught.message : "Could not disconnect Plaid."); }
        finally { setBusy(false); }
      }}>Disconnect</button>
    </div>
    {connection.product==="transactions"&&!hidden&&<section className="card"><h3>Automatic transaction sync</h3><p>Match the source and budget account once. Posted purchases and clear income import approximately every six hours; possible duplicates, transfers and unclear credits remain in history for review.</p>
      {syncNote&&<Notice>{syncNote}</Notice>}{connection.discovery_error&&<Notice kind="bad">{connection.discovery_error}</Notice>}
      {targets.map(t=><div key={t.id} className="card"><strong>{t.account_name}</strong><p>Last successful sync: {t.last_success_at?new Date(t.last_success_at).toLocaleString():"Not yet synced"}</p><p>Latest posted date returned: {t.latest_posted??"None"} · Pending: {t.pending_count} · Held for review: {t.held_count}</p>{Date.parse(t.next_attempt_at)<Date.now()-300000&&<Notice kind="bad">Automatic refresh is overdue. Check the connection or use Sync now.</Notice>}{t.last_error&&<Notice kind="bad">{t.last_error}</Notice>}{(!t.last_success_at||Date.now()-Date.parse(t.last_success_at)>12*3600000)&&<Notice kind="bad">Activity has not successfully synced in the last 12 hours.</Notice>}<p>Next attempt: {new Date(t.next_attempt_at).toLocaleString()}</p>{access.canWrite&&<HeldPlaidRows endpoint={path+"/"+connection.id+"/sync-targets/"+t.id+"/held"} count={t.held_count} onChange={onSync}/>}<div className="row"><button className="btn" disabled={busy||session.offline||!access.canWrite} onClick={async()=>{setBusy(true);setError("");try{const r=await api<{results:SyncResult[]}>(path+"/sync-now",{method:"POST",body:JSON.stringify({spaceId:t.space_id,targetId:t.id})},{queue:false});setSyncNote(r.results.length?syncMessage(r.results[0]):"No active sync mapping.");session.bump();onSync();}catch(e){setError(e instanceof Error?e.message:"Sync failed.");}finally{setBusy(false);}}}>Sync now</button><button className="btn-secondary" disabled={busy||session.offline} onClick={async()=>{if(!window.confirm("Disable automatic imports for this account? Existing ledger transactions stay, but its unresolved automatic-import review list will be removed."))return;setBusy(true);try{await api(path+"/"+connection.id+"/sync-targets/"+t.id,{method:"DELETE"},{queue:false});onSync();}catch(e){setError(e instanceof Error?e.message:"Unable to disable sync.");}finally{setBusy(false);}}}>Disable</button></div></div>)}
      {!sourceAccount&&<p>Preview bank history below, then select the bank account to set up automatic import.</p>}
      {sourceAccount&&spaceId&&access.canWrite&&!targets.some(t=>t.external_account_id===sourceAccount.id)&&<><p>Selected bank account: <strong>{sourceAccount.name} {sourceAccount.mask?("•••• "+sourceAccount.mask):""}</strong></p><Field label="Import automatically into"><select value={destination} onChange={e=>{setDestination(e.target.value);setConsent(false);}}><option value="">Choose the matching budget account</option>{ledger.data?.accounts.filter(a=>!a.archived&&["checking","savings","cash","credit","credit_card"].includes(a.kind)).map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></Field><label className="row"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/>I confirm these are the same bank account and authorize automatic posted imports.</label><button className="btn" disabled={!consent||!destination||busy||session.offline} onClick={async()=>{setBusy(true);setError("");try{const r=await api<SyncResult>(path+"/"+connection.id+"/sync-targets",{method:"POST",body:JSON.stringify({externalAccountId:sourceAccount.id,accountId:destination,spaceId,consent:true})},{queue:false});setSyncNote(syncMessage(r));setConsent(false);session.bump();onSync();}catch(e){setError(e instanceof Error?e.message:"Unable to enable sync.");}finally{setBusy(false);}}}>Enable automatic sync &amp; import now</button></>}
    </section>}
    {snapshot && !hidden && <p>Retrieved {new Date(snapshot.observedAt).toLocaleString()} from Plaid.</p>}
    {debts && !hidden && (debts.length ? <ul className="workspace-list">{debts.map((debt, index) => <li key={index}>
      <strong>{debt.name}{debt.mask ? ` •••• ${debt.mask}` : ""}</strong>
      <span>Statement balance {money(debt.statementMinor, debt.currency)} · Statement date {debt.statementDate ?? "Unavailable"}</span>
      <span>Minimum payment {money(debt.minimumMinor, debt.currency)} · Next scheduled loan payment {money(debt.scheduledMinor, debt.currency)} · Due {debt.dueDate ?? "Unavailable"}</span>
    </li>)}</ul> : <p>No statement data was returned for this connection.</p>)}
    {history && !hidden && <>
      <p>Posted history from {history.start} through {history.end}. Choose the source account to review it for import.</p>
      <Field label="Account to review"><select value={account} onChange={(event) => {selectAccount(event.target.value);setDestination("");setConsent(false);}}><option value="">Choose an account</option>
        {history.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}{item.mask ? ` •••• ${item.mask}` : ""}</option>)}
      </select></Field>
      {account && <p>{rows.length} posted rows on this page.</p>}
      {rows.length > 0 && <ul className="workspace-list">{rows.slice(0, 20).map((row) => <li key={row.id}>{row.date} · {row.payee} · <Money minor={row.amountMinor} currency={row.currency} /></li>)}</ul>}
      <div className="row">
        {importSource && access.canWrite && !busy && !session.offline && <Link className="btn" to="/import" state={{ plaidImport: importSource }}>Review import in budget</Link>}
        <button type="button" className="btn-secondary" disabled={!rows.length || busy} onClick={() => saveTextFile(bankCsv(rows), "plaid-posted-transactions.csv", "text/csv")}>Download CSV for selected account</button>
      </div>
      {history.nextOffset != null && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void refresh(history)}>Next history page</button>}
    </>}
    {brokerage && !hidden && <>
      <BrokeragePreview key={connection.id + ":" + brokerage.observedAt} brokerage={brokerage} completeRange={firstPage && brokerage.nextOffset == null} />
      {brokerage.nextOffset != null && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void refresh(brokerage)}>Next activity page</button>}
    </>}
  </section>;
}

function BrokeragePreview({ brokerage, completeRange }: { brokerage: Brokerage; completeRange: boolean }) {
  const [account, select] = useState("");
  const [verified, verify] = useState(false);
  const [importCsv, beginImport] = useState("");
  const positions = brokerage.positions.filter((row) => row.accountId === account);
  const tradable = positions.filter((row) => row.symbol && row.currency && !row.cashEquivalent && row.assetClass !== "derivative" && row.assetClass !== "option" &&
    row.quantity != null && row.quantity > 0 &&
    /^\d{1,9}(\.\d{1,6})?$/.test(String(row.quantity)) && (row.basisMinor == null || row.basisMinor >= 0));
  const trades = brokerage.trades.filter((row) => row.accountId === account);
  const reviewedTrades = trades.flatMap((row) => {
    if ((row.kind !== "buy" && row.kind !== "sell") || row.subtype !== row.kind || row.correction || row.cashEquivalent ||
      !row.symbol || !/^[A-Z0-9][A-Z0-9 .:_/^=-]{0,29}$/.test(row.symbol.toUpperCase()) || !row.currency ||
      !row.assetClass || !["equity", "etf", "mutual fund"].includes(row.assetClass) || row.quantity == null || row.amountMinor == null) return [];
    const direction = row.kind === "buy" ? 1 : -1;
    const quantity = row.quantity * direction, net = row.amountMinor * direction;
    if (quantity <= 0 || net <= 0 || net > 1e13 || !/^\d{1,9}(\.\d{1,6})?$/.test(String(quantity))) return [];
    return [{ Reference: row.id, Date: row.date, Symbol: row.symbol.toUpperCase(), Side: row.kind, Quantity: quantity,
      "Net Amount": decimal(net, row.currency), Currency: row.currency }];
  });
  const sideByDay = new Map<string, string>();
  const ambiguousOrder = reviewedTrades.some((row) => {
    const key = row.Date + ":" + row.Symbol;
    const earlier = sideByDay.get(key);
    sideByDay.set(key, row.Side);
    return earlier != null && earlier !== row.Side;
  });
  return <>
    <Field label="Brokerage account to review"><select value={account} onChange={(event) => { select(event.target.value); verify(false); beginImport(""); }}><option value="">Choose an account</option>
      {brokerage.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}{item.mask ? ` •••• ${item.mask}` : ""}</option>)}</select></Field>
    {positions.length > 0 && <>
      <p>Provider positions on the first activity page. Export eligible positions to review in Brokerage Imports. Cash-equivalent positions, short positions and unsupported fractional precision stay in this preview.</p>
      <ul className="workspace-list">{positions.slice(0, 20).map((row, index) => <li key={index}>
        {row.symbol ?? row.name} · {row.quantity} units{row.valueMinor != null && row.currency && <> · <Money minor={row.valueMinor} currency={row.currency} /></>}{row.pricedOn ? ` · priced ${row.pricedOn}` : ""}
      </li>)}</ul>
      <button type="button" className="btn-secondary" disabled={!tradable.length} onClick={() => saveTextFile(toCsv(tradable.map((row) => ({
        Symbol: row.symbol!, Name: row.name, Quantity: row.quantity!, "Asset Class": row.assetClass, Currency: row.currency!,
        "Cost Basis": row.basisMinor == null ? "" : decimal(row.basisMinor, row.currency!),
        Price: row.priceMinor == null || row.priceMinor < 0 || !row.pricedOn ? "" : decimal(row.priceMinor, row.currency!),
      }))), "plaid-brokerage-positions.csv", "text/csv")}>Download position import CSV</button>
    </>}
    {trades.length > 0 && <>
      <p>Brokerage activity from {brokerage.start} through {brokerage.end}. Verify cash amounts and fees against the broker before preparing a trade import.</p>
      <ul className="workspace-list">{trades.slice(0, 20).map((row) => <li key={row.id}>
        {row.date} · {row.symbol ?? "Cash"} · {row.subtype || "Activity"}
        {row.quantity != null ? ` · ${row.quantity} units` : ""}
        {row.amountMinor != null && row.currency && <> · <Money minor={row.amountMinor} currency={row.currency} /></>}
        {row.correction ? " · Correction" : ""}
      </li>)}</ul>
      <button type="button" className="btn-secondary" onClick={() => saveTextFile(toCsv(trades.map((row) => ({
        Reference: row.id, Date: row.date, Symbol: row.symbol ?? "", Type: row.kind, Subtype: row.subtype, Quantity: row.quantity ?? "",
        "Provider amount": row.amountMinor == null || !row.currency ? "" : decimal(row.amountMinor, row.currency),
        Fees: row.feeMinor == null || !row.currency ? "" : decimal(row.feeMinor, row.currency), Currency: row.currency ?? "", Correction: row.correction ? "Yes" : "",
      }))), "plaid-brokerage-activity.csv", "text/csv")}>Download activity for review</button>
      {!completeRange && <p>Choose a shorter date range to import the full set of activity without splitting a trading day across pages.</p>}
      {completeRange && ambiguousOrder && <p>Some symbols were bought and sold on the same date. Use the broker's execution order to prepare those trades in Brokerage Imports.</p>}
      {completeRange && !ambiguousOrder && reviewedTrades.length > 0 && new Set(reviewedTrades.map((trade) => trade.Currency)).size === 1 && <>
        <p>{reviewedTrades.length} supported trades can be saved in the Brokerage Imports format. Compare the quantity and complete cash amount against the broker statement. Check for corrections on other pages and only import activity after any opening positions.</p>
        <label><input type="checkbox" checked={verified} onChange={(event) => { verify(event.target.checked); beginImport(""); }} /> I verified the trades against the broker statement.</label>
        <p><button type="button" className="btn-secondary" disabled={!verified} onClick={() =>
          beginImport(toCsv([...reviewedTrades].sort((a, b) => a.Date.localeCompare(b.Date))))}>Review import into an investment account</button>{" "}
          <button type="button" className="btn-quiet" disabled={!verified} onClick={() => saveTextFile(
            toCsv([...reviewedTrades].sort((a, b) => a.Date.localeCompare(b.Date))), "plaid-brokerage-trades.csv", "text/csv")}>Download verified trade CSV</button></p>
        {importCsv && <Suspense fallback={<p>Opening trade review…</p>}><TradeImport suppliedCsv={importCsv} /></Suspense>}
      </>}
    </>}
  </>;
}


type HeldBankRow={id:string;date:string;payee:string;originalDescription:string;amountMinor:number;currency:string|null;firstSeen:string;lastSeen:string};
function HeldPlaidRows({endpoint,count,onChange}:{endpoint:string;count:number;onChange:()=>void}){
  const session=useSession();
  const [opened,setOpened]=useState(false),[offset,setOffset]=useState(0),[revision,setRevision]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const state=useLoad(async()=>opened?await api<{rows:HeldBankRow[];nextOffset:number|null}>(endpoint+"?offset="+offset,{cache:"no-store"}):{rows:[],nextOffset:null},[endpoint,opened,offset,revision]);
  return <details onToggle={e=>{setOpened(e.currentTarget.open);if(!e.currentTarget.open)setOffset(0);}}>
    <summary>Review {count} held bank transactions</summary>
    <p>These are not posted to the ledger. Review the date, merchant and amount against your transactions before marking an item resolved. This list survives later syncs.</p>
    {error&&<ErrorNote message={error}/>}
    {state.error&&<ErrorNote message={state.error}/>}
    {state.loading?<p>Loading review queue…</p>:state.data?.rows.length?<div className="table-scroll"><table><thead><tr><th>Date</th><th>Merchant</th><th>Amount</th><th>Review</th></tr></thead><tbody>
      {state.data.rows.map(r=><tr key={r.id}><td>{r.date}</td><td>{r.payee}<small>{r.originalDescription}</small></td><td>{r.currency?<Money minor={r.amountMinor} currency={r.currency}/>:"Currency unknown"}</td><td><button className="btn-secondary" disabled={busy||session.offline} onClick={async()=>{
        if(!window.confirm("Mark this item reviewed without posting or editing any ledger transaction? Only do this after checking the ledger."))return;
        setBusy(true);setError("");
        try{await api(endpoint+"/dismiss",{method:"POST",body:JSON.stringify({providerId:r.id,lastSeen:r.lastSeen,confirm:true})},{queue:false});setOffset(0);setRevision(v=>v+1);onChange();}
        catch(e){setError(e instanceof Error?e.message:"Unable to mark reviewed.");}finally{setBusy(false);}
      }}>Mark reviewed</button></td></tr>)}
    </tbody></table></div>:<p>No unresolved held transactions on this page.</p>}
    <div className="row"><button className="btn-secondary" disabled={!offset||state.loading} onClick={()=>setOffset(Math.max(0,offset-50))}>Previous</button><button className="btn-secondary" disabled={state.data?.nextOffset==null||state.loading} onClick={()=>setOffset(state.data?.nextOffset??0)}>Next</button></div>
  </details>;
}
