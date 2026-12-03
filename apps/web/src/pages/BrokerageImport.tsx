import { useState } from "react";
import { Link } from "react-router-dom";
import { parseCsv } from "@budgetcents/domain/importers";
import { api } from "../api.js";
import { parseAmount, todayISO } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, useLoad } from "../ui.js";

type Position = { symbol: string; name: string; assetClass: string; quantity: string; basisMinor: number | null; priceMinor: number | null; acquired: string | null };
type Endpoint = { asOf: string; accounts: Array<{ id: string; name: string; currency: string }> };
type Trade = { reference: string; date: string; symbol: string; side: "buy" | "sell"; quantityMicro: number; netMinor: number };
type TradePreview = { trades: Array<Trade & { gainMinor: number | null; cashId?: string | null }>; duplicates: number; preview: string | null; imported: number };
const csvTemplate = "Symbol,Name,Quantity,Asset Class,Cost Basis,Price,Acquired\nEXAMPLE,Example holding,2.50,Equity,250.00,110.00,2025-10-01";
const tradesTemplate = "Reference,Date,Symbol,Side,Quantity,Net Amount\n1234,2025-10-01,EXAMPLE,Buy,2.50,250.00\n1235,2025-10-05,EXAMPLE,Sell,1,110.00";

function decodeTrades(text: string, currency: string): Trade[] {
  const [headers, ...data] = parseCsv(text.trim());
  const names = headers?.map((name) => name.toLowerCase().replace(/[^a-z0-9]/g, "")) ?? [];
  const [reference, date, symbol, side, quantity, net, code] = ["reference", "date", "symbol", "side", "quantity", "netamount", "currency"].map((name) => names.indexOf(name));
  if ([reference, date, symbol, side, quantity, net].some((index) => index < 0)) throw new Error("Use the six columns in the trade CSV template.");
  const rows = data.filter((row) => row.some((cell) => cell.trim()));
  if (!rows.length || rows.length > 250) throw new Error("Import 1 to 250 trades at a time.");
  return rows.map((row, index) => {
    try {
      const action = row[side]?.trim().toLowerCase();
      if (action !== "buy" && action !== "sell") throw new Error("Side must be Buy or Sell.");
      if (row[code]?.trim() && row[code].trim().toUpperCase() !== currency) throw new Error(`Use the account currency (${currency}).`);
      const units = row[quantity]?.trim();
      if (!units || !/^\d{1,9}(\.\d{1,6})?$/.test(units)) throw new Error("Enter positive shares with up to six decimal places.");
      const [whole, fraction = ""] = units.split(".");
      if (!row[net]?.trim()) throw new Error("Enter the net cash amount.");
      const netMinor = parseAmount(row[net], currency);
      if (netMinor < 0) throw new Error("Use a positive cash amount and indicate direction in Side.");
      return { reference: row[reference]?.trim() ?? "", date: row[date]?.trim() ?? "", symbol: row[symbol]?.trim().toUpperCase() ?? "",
        side: action, quantityMicro: Number(BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"))), netMinor };
    } catch (error) { throw new Error(`Trade ${index + 1}. ${error instanceof Error ? error.message : "Invalid row."}`); }
  });
}

function decodePositions(text: string, currency: string) {
  const [headers, ...data] = parseCsv(text.trim());
  if (!headers) throw new Error("Choose a CSV with a header row.");
  const normalized = headers.map((value) => value.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const find = (names: string[]) => names.map((name) => normalized.indexOf(name)).find((i) => i >= 0) ?? -1;
  const symbol = find(["symbol", "ticker", "instrument"]);
  const quantity = find(["quantity", "shares", "units"]);
  if (symbol < 0 || quantity < 0) throw new Error("Include Symbol and Quantity columns.");
  const name = find(["name", "description", "securityname"]);
  const asset = find(["assetclass", "securitytype"]);
  const cost = find(["costbasis", "totalcostbasis", "totalcost"]);
  const price = find(["price", "lastprice", "pricepershare"]);
  const acquired = find(["acquired", "acquisitiondate", "purchasedate"]);
  const currencyIndex = find(["currency", "currencycode"]);
  const rows = data.filter((row) => row.some((cell) => cell.trim()));
  if (!rows.length || rows.length > 250) throw new Error("Import 1 to 250 positions at a time.");
  return rows.map((row, index): Position => {
    try {
      const code = row[currencyIndex]?.trim().toUpperCase();
      if (code && code !== currency) throw new Error(`A row uses ${code} while this account uses ${currency}.`);
      const ticker = row[symbol]?.trim().toUpperCase() ?? "";
      const units = row[quantity]?.trim().replace(/,/g, "") ?? "";
      if (!/^[A-Z0-9][A-Z0-9 .:_/^=-]{0,29}$/.test(ticker) || !/^\d{1,9}(\.\d{1,6})?$/.test(units) || Number(units) <= 0) throw new Error("Enter a symbol and positive quantity with up to six decimals.");
      const value = (column: number) => row[column]?.trim() ? parseAmount(row[column], currency) : null;
      const basisMinor = value(cost), priceMinor = value(price);
      if ((basisMinor ?? 0) < 0 || (priceMinor ?? 0) < 0) throw new Error("Cost basis and price must be nonnegative.");
      const acquiredOn = row[acquired]?.trim() || null;
      if (acquiredOn && !/^\d{4}-\d{2}-\d{2}$/.test(acquiredOn)) throw new Error("Use YYYY-MM-DD for acquisition dates.");
      return { symbol: ticker, quantity: units, name: row[name]?.trim() || ticker, assetClass: row[asset]?.trim() || "unclassified", basisMinor, priceMinor, acquired: acquiredOn };
    } catch (error) { throw new Error(`Position ${index + 1}: ${error instanceof Error ? error.message : "Invalid row."}`); }
  });
}

export function BrokerageImport() {
  const s = useSession();
  const [mode, setMode] = useState<"positions" | "trades">("positions");
  const key = `${s.householdId}:${s.spaceId}`;
  return <>
    <div className="row" aria-label="Brokerage import type">
      <button type="button" className={mode === "positions" ? "btn" : "btn-secondary"} aria-pressed={mode === "positions"} onClick={() => setMode("positions")}>Positions</button>
      <button type="button" className={mode === "trades" ? "btn" : "btn-secondary"} aria-pressed={mode === "trades"} onClick={() => setMode("trades")}>Trade history</button>
    </div>
    {mode === "positions" ? <BrokerageImportForm key={key} /> : <BrokerageTradesForm key={key} />}
  </>;
}

export function BrokerageTradesForm({ suppliedCsv = "" }: { suppliedCsv?: string }) {
  const session = useSession();
  const access = useAccess();
  const accountsUrl = scoped(session.householdId, "/brokerage-import", session.spaceId);
  const tradesUrl = scoped(session.householdId, "/brokerage-import/trades", session.spaceId);
  const accounts = useLoad(() => api<Endpoint>(accountsUrl, { cache: "no-store" }), [accountsUrl]);
  const [selection, setSelection] = useState("");
  const [csv, setCsv] = useState(suppliedCsv);
  const [review, setReview] = useState<{ input: Trade[]; result: TradePreview } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const account = accounts.data?.accounts.find((item) => item.id === selection);
  const disabled = busy || session.offline || !access.canWrite || Boolean(session.user?.privacyMode);
  async function submit(confirm: boolean) {
    if (!account) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const trades = confirm && review ? review.input : decodeTrades(csv, account.currency);
      const result = await api<TradePreview>(tradesUrl, { method: "POST", body: JSON.stringify({ accountId: account.id, currency: account.currency, trades,
        preview: confirm ? review?.result.preview : undefined }), cache: "no-store" }, { queue: false });
      if (confirm) {
        setReview(null); setCsv("");
        setNotice(`Imported ${result.imported} trades. ${result.duplicates} were already imported.`);
        session.bump();
      } else setReview({ input: trades, result });
    } catch (error) {
      if (!confirm) setReview(null);
      setError(error instanceof Error ? error.message : "Could not import the trade history.");
    } finally { setBusy(false); }
  }
  return <Page title="Import brokerage trades" lede="Preview buys and sales from a broker CSV, then apply the trades to an investment account.">
    <section className="card">
      {accounts.error && <ErrorNote message={accounts.error} />}
      {error && <ErrorNote message={error} />}
      {notice && <Notice>{notice}</Notice>}
      <Field label="Investment account"><select value={selection} disabled={busy} onChange={(event) => { setSelection(event.target.value); setReview(null); }}><option value="">Choose an account</option>
        {accounts.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.currency}</option>)}
      </select></Field>
      <Field label="Upload trade CSV"><input type="file" accept=".csv,text/csv" disabled={disabled} onChange={async (event) => {
        const file = event.target.files?.[0]; event.target.value = "";
        if (!file) return;
        setReview(null); setError(""); setBusy(true);
        try {
          if (file.size > 100_000) throw new Error("Choose a CSV under 100 KB.");
          setCsv(await file.text());
        } catch (error) { setError(error instanceof Error ? error.message : "Could not read the CSV."); }
        finally { setBusy(false); }
      }} /></Field>
      <Field label="Or paste trade CSV"><textarea value={session.user?.privacyMode ? "" : csv} placeholder={tradesTemplate} maxLength={100_000} disabled={disabled}
        onChange={(event) => { setCsv(event.target.value); setReview(null); }} /></Field>
      <p><a download="brokerage-trades-template.csv" href={`data:text/csv;charset=utf-8,${encodeURIComponent(tradesTemplate)}`}>Download trade CSV template</a></p>
      <p>Use the broker’s unique references and list trades oldest first. Include fees in purchase cost and subtract them from sale proceeds. Import only trades that follow your recorded holdings. Include all trades for a date in one batch.</p>
      <p>Sales use FIFO. Confirm the lot order against your broker before importing. Afterward, match cash to an existing posted entry.</p>
      <button className="btn-secondary" type="button" disabled={disabled || !account || !csv.trim()} onClick={() => void submit(false)}>Preview trades</button>
    </section>
    {account && review && !session.user?.privacyMode && <section className="card">
      <h2>Review {review.result.trades.length} new trades</h2>
      <p>{review.result.duplicates} already imported.</p>
      <TradeList trades={review.result.trades} currency={account.currency} />
      <button className="btn" type="button" disabled={disabled || !review.result.preview} onClick={() => void submit(true)}>Confirm trade import</button>
    </section>}
    {account && !session.user?.privacyMode && <SavedTrades key={account.id} account={account} />}
    <p><Link to="/investments">Open Investments</Link></p>
  </Page>;
}

function TradeList({ trades, currency, reviewCash }: { trades: TradePreview["trades"]; currency: string; reviewCash?: (reference: string) => void }) {
  return <ul className="workspace-list">{trades.map((row) => <li key={row.reference}>
    <strong>{row.date} · {row.symbol} · {row.side} {row.quantityMicro / 1_000_000} · {row.reference}</strong>
    <span>Net <Money minor={row.netMinor} currency={currency} />{row.gainMinor != null && <> · FIFO gain <Money minor={row.gainMinor} currency={currency} /></>}</span>
    {reviewCash && <button type="button" className="btn-quiet" onClick={() => reviewCash(row.reference)}>
      {row.cashId ? "Review cash match" : "Match posted cash"}</button>}
  </li>)}</ul>;
}

function SavedTrades({ account }: { account: Endpoint["accounts"][number] }) {
  const session = useSession();
  const [page, setPage] = useState(0);
  const [reference, selectReference] = useState("");
  const query = new URLSearchParams({ accountId: account.id, offset: String(page * 50) });
  const url = scoped(session.householdId, `/brokerage-import/trades?${query}`, session.spaceId);
  const history = useLoad(() => api<{ trades: TradePreview["trades"]; hasNext: boolean }>(url, { cache: "no-store" }), [url, session.tick, session.incomingRevision]);
  return <section className="card">
    <h2>Imported trades</h2>
    {history.error && <ErrorNote message={history.error} onRetry={session.bump} />}
    {history.data && (history.data.trades.length ? <TradeList trades={history.data.trades} currency={account.currency} reviewCash={selectReference} /> : <p>No imported trades are recorded for this account.</p>)}
    {reference && <BrokerageCashMatch key={reference} account={account} reference={reference} close={() => selectReference("")} />}
    <button type="button" className="btn-quiet" disabled={page === 0} onClick={() => { selectReference(""); setPage((value) => value - 1); }}>Previous trades</button>
    <button type="button" className="btn-quiet" disabled={!history.data?.hasNext} onClick={() => { selectReference(""); setPage((value) => value + 1); }}>Next trades</button>
  </section>;
}

function BrokerageCashMatch({ account, reference, close }: { account: Endpoint["accounts"][number]; reference: string; close: () => void }) {
  const session = useSession();
  const { canWrite } = useAccess();
  const [candidate, select] = useState("");
  const [doing, setDoing] = useState(false);
  const [error, setError] = useState("");
  const url = scoped(session.householdId, "/brokerage-import/trades/cash", session.spaceId);
  type Matches = { linked: string | null; valid: boolean; candidates: { id: string; date: string; payee: string; amountMinor: number }[] };
  const request = <T,>(action: string, transactionId?: string) => api<T>(url, { method: "POST", body: JSON.stringify({
    accountId: account.id, reference, action, transactionId,
  }), cache: "no-store" }, { queue: false });
  const state = useLoad(() => request<Matches>("preview"), [url, account.id, reference, session.tick]);
  const match = state.data;
  async function save(action: "link" | "unlink", transactionId: string) {
    setDoing(true); setError("");
    try { await request(action, transactionId); select(""); session.bump(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Could not save the cash match."); }
    finally { setDoing(false); }
  }
  return <fieldset className="card">
    <legend>Posted cash for {reference}</legend>
    {(state.error || error) && <ErrorNote message={state.error || error} />}
    {match?.linked && <>
      <p>{match.valid ? "Linked to a posted transaction." : "The linked transaction changed. Remove the match and review the register."}</p>
      {!session.offline && canWrite && <button className="btn-quiet" type="button" disabled={doing} onClick={() => void save("unlink", match.linked!)}>Remove cash match</button>}
    </>}
    {match && !match.linked && (match.candidates.length ? <>
      <Field label="Posted transaction"><select value={candidate} onChange={(event) => select(event.target.value)}>
        <option value="">Choose a matching entry</option>
        {match.candidates.map((row) => <option key={row.id} value={row.id}>{row.date} · {row.payee}</option>)}
      </select></Field>
      <button type="button" className="btn-secondary" disabled={!candidate || doing || session.offline || !canWrite} onClick={() => void save("link", candidate)}>Link posted entry</button>
    </> : <p>No unused entry matches this amount and settlement window in the account register.</p>)}
    <button type="button" className="btn-quiet" disabled={doing} onClick={close}>Close match</button>
  </fieldset>;
}

function BrokerageImportForm() {
  const s = useSession();
  const access = useAccess();
  const url = scoped(s.householdId, "/brokerage-import", s.spaceId);
  const accounts = useLoad(() => api<Endpoint>(url, { cache: "no-store" }), [url, s.tick]);
  const [selection, setSelection] = useState("");
  const [text, setText] = useState("");
  const [date, setDate] = useState(todayISO);
  const [positions, setPositions] = useState<Position[]>([]);
  const [opId, setOpId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const account = accounts.data?.accounts.find((row) => row.id === selection);

  function preview() {
    setError(""); setNote(""); setPositions([]);
    if (!account) return;
    try {
      const result = decodePositions(text, account.currency);
      if (new Set(result.map((row) => row.symbol)).size !== result.length) throw new Error("Combine repeated symbols into one row before importing.");
      setPositions(result); setOpId(crypto.randomUUID());
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not read the positions."); }
  }

  return <Page title="Import brokerage positions" lede="Preview a statement snapshot before adding new holdings. Include acquisition dates only for positions that represent one lot.">
    <section className="card">
      {accounts.error && <ErrorNote message={accounts.error} onRetry={s.bump} />}
      {error && <ErrorNote message={error} />}
      {note && <Notice>{note}</Notice>}
      <div className="workspace-grid">
        <Field label="Investment account"><select value={selection} disabled={busy} onChange={(event) => { setSelection(event.target.value); setPositions([]); }}><option value="">Choose an account</option>
          {accounts.data?.accounts.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.currency}</option>)}
        </select></Field>
        <Field label="Statement date"><input type="date" value={date} max={accounts.data?.asOf ?? todayISO()} disabled={busy} onChange={(event) => { setDate(event.target.value); setPositions([]); }} /></Field>
        <Field label="Upload positions CSV"><input type="file" accept=".csv,text/csv" disabled={busy} onChange={async (event) => {
          const file = event.target.files?.[0]; event.target.value = "";
          if (!file) return;
          setPositions([]); setError("");
          try {
            if (file.size > 100000) throw new Error("Choose a CSV under 100 KB.");
            setText(await file.text());
          } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not open the CSV."); }
        }} /></Field>
      </div>
      <Field label="Or paste CSV"><textarea value={text} maxLength={100000} placeholder={csvTemplate} disabled={busy || !!s.user?.privacyMode} onChange={(event) => { setText(event.target.value); setPositions([]); }} /></Field>
      <p>Symbol and quantity are required. Cost basis is the total for the position. Price is per unit. Use the account currency for all rows.</p>
      <button type="button" className="btn-secondary" disabled={!account || !date || !text.trim() || busy || !!s.user?.privacyMode} onClick={preview}>Preview positions</button>
    </section>
    {account && !!positions.length && <section className="card"><h2>Review {positions.length} positions</h2>
      <p>The import creates holdings and any entered single lots. It leaves cash and the transaction register as recorded.</p>
      <ul className="workspace-list">{positions.map((row) => <li key={row.symbol}><strong>{row.symbol} · {row.name}</strong>
        <span>{row.quantity} units · Basis {row.basisMinor == null ? "Missing" : <Money minor={row.basisMinor} currency={account.currency} />} · Price {row.priceMinor == null ? "Missing" : <Money minor={row.priceMinor} currency={account.currency} />}</span>
        <button className="btn-quiet" type="button" disabled={busy} onClick={() => { setPositions(positions.filter((item) => item.symbol !== row.symbol)); setOpId(crypto.randomUUID()); }}>Remove {row.symbol}</button>
      </li>)}</ul>
      <button type="button" className="btn" disabled={busy || s.offline || !access.canWrite || !!s.user?.privacyMode} onClick={async () => {
        setBusy(true); setError("");
        try {
          const result = await api<{ holdings: number; lots: number }>(url, { method: "POST", body: JSON.stringify({ accountId: account.id, currency: account.currency, statementDate: date, positions, opId }) }, { queue: false });
          setNote(`Saved ${result.holdings} holdings and ${result.lots} lots.`);
          setPositions([]); setText(""); s.bump();
        } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not import the preview."); }
        finally { setBusy(false); }
      }}>Confirm brokerage import</button>
    </section>}
    <p><Link to="/investments">Open Investments</Link></p>
  </Page>;
}
