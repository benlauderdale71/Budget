import { useState } from "react";
import { Link } from "react-router-dom";
import { parseCsv } from "@budgetcents/domain/importers";
import { api } from "../api.js";
import { parseAmount, todayISO } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, useLoad } from "../ui.js";

type Position = { symbol: string; name: string; assetClass: string; quantity: string; basisMinor: number | null; priceMinor: number | null; acquired: string | null };
type Endpoint = { asOf: string; accounts: Array<{ id: string; name: string; currency: string }> };
const csvTemplate = "Symbol,Name,Quantity,Asset Class,Cost Basis,Price,Acquired\nEXAMPLE,Example holding,2.50,Equity,250.00,110.00,2025-10-01";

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
  return <BrokerageImportForm key={`${s.householdId}:${s.spaceId}`} />;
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
