import { useState } from "react";
import { parseCsv } from "@budgetcents/domain/importers";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, useLoad } from "../ui.js";
import { AmountField } from "./PlanningWorkspace.js";
import { parseAmount, todayISO } from "../format.js";

type History = {
  accounts: { id: string; name: string; currency: string }[];
  points: { date: string; currency: string; observed_at: string; market_minor: number; cash_minor: number; include_cash: boolean }[];
  settings: { include_cash: boolean; next_attempt_at: string; last_error: string | null } | null;
};

type ReviewedPoint = { date: string; total: number; flow: number };
type Reconstruction = { points: Omit<ReviewedPoint, "flow">[]; missing: { date: string; symbols: string[] }[] };

export function PortfolioCapture({ currency, benchmarkDates, apply }: { currency: string; benchmarkDates: string[]; apply: (points: ReviewedPoint[]) => void }) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Capture values from your investments</summary>
    {open && !session.offline && !session.user?.privacyMode && <CaptureEditor currency={currency} benchmarkDates={benchmarkDates} apply={apply} />}
    {open && (session.offline || session.user?.privacyMode) && <p>Connect online and show amounts to manage captured valuations.</p>}
  </details>;
}

function CaptureEditor({ currency, benchmarkDates, apply }: { currency: string; benchmarkDates: string[]; apply: (points: ReviewedPoint[]) => void }) {
  const session = useSession();
  const [selection, setSelection] = useState("");
  const [includeCash, setIncludeCash] = useState(false);
  const [flows, setFlows] = useState<Record<string, number>>({});
  const [chosen, setChosen] = useState<string[]>([]);
  const [tick, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [from, setFrom] = useState("");
  const [through, setThrough] = useState(todayISO);
  const [verified, verify] = useState(false);
  const [reconstruction, setReconstruction] = useState<Reconstruction>();
  const [historicalFlows, setHistoricalFlows] = useState<Record<string, number>>({});
  const [closeCsv, setCloseCsv] = useState("");
  const [closeStatus, setCloseStatus] = useState("");
  const query = selection ? `?accountId=${encodeURIComponent(selection)}` : "";
  const url = scoped(session.householdId, `/portfolio-captures${query}`, session.spaceId);
  const writeUrl = scoped(session.householdId, "/portfolio-captures", session.spaceId);
  const state = useLoad(() => api<History>(url, { cache: "no-store" }).then((data) => ({ ...data, selection })), [url, tick]);
  const result = state.data?.selection === selection ? state.data : undefined;
  const points = result?.points.filter((point) => point.include_cash === includeCash && point.currency === currency) ?? [];
  async function submit(method: "POST" | "PUT", enabled?: boolean) {
    setBusy(true); setError("");
    try {
      await api(writeUrl, { method, body: JSON.stringify({ accountId: selection, includeCash, enabled }) }, { queue: false });
      reload((value) => value + 1);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not update portfolio captures."); }
    finally { setBusy(false); }
  }
  async function backfill() {
    setBusy(true); setError(""); setReconstruction(undefined); setHistoricalFlows({});
    const dates = [...new Set(benchmarkDates.filter((date) => date >= from && date <= through))];
    try {
      if (dates.length < 2 || dates.length > 360) throw new Error("Choose a range containing two to 360 benchmark dates.");
      setReconstruction(await api<Reconstruction>(scoped(session.householdId, "/portfolio-captures/history", session.spaceId), {
        method: "POST", body: JSON.stringify({ accountId: selection, includeCash, dates, confirmedComplete: verified }),
      }, { queue: false }));
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not reconstruct portfolio history."); }
    finally { setBusy(false); }
  }
  async function saveCloses() {
    setError(""); setCloseStatus(""); setBusy(true);
    try {
      const [headers, ...rows] = parseCsv(closeCsv.trim());
      if (headers?.map((cell) => cell.trim().toLowerCase()).join(",") !== "date,symbol,close" || !rows.length || rows.length > 1000) {
        throw new Error("Use the date, symbol and close columns with one to 1000 price rows.");
      }
      const quotes = rows.map(([date, symbol, close]) => {
        const price = close?.trim() ?? "";
        if (!date || !symbol || !/^\d+(\.\d+)?$/.test(price)) throw new Error("Each row needs a date, ticker and positive closing price.");
        return { date: date.trim(), symbol: symbol.trim(), priceMinor: parseAmount(price, currency) };
      });
      const path = scoped(session.householdId, "/portfolio-captures/historical-closes", session.spaceId);
      const { saved } = await api<{ saved: number }>(path, { method: "PUT", body: JSON.stringify({ accountId: selection, currency, quotes }) }, { queue: false });
      setCloseStatus(`Saved ${saved} closing prices.`); setCloseCsv(""); setReconstruction(undefined);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not save historical closing prices."); }
    finally { setBusy(false); }
  }
  return <div className="card">
    <p>Capture market value from quantities and saved quotes up to seven days old. Include cash only if the register tracks it separately from holdings. Review any deposits or withdrawals before adding observations to a comparison.</p>
    <Field label="Investment account"><select value={selection} disabled={busy} onChange={(event) => {
      setSelection(event.target.value); setChosen([]); setFlows({}); setError(""); setReconstruction(undefined); verify(false); setCloseCsv(""); setCloseStatus("");
    }}>
      <option value="">Choose an account</option>{state.data?.accounts.filter((row) => row.currency === currency).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></Field>
    <label><input type="checkbox" checked={includeCash} disabled={busy} onChange={(event) => { setIncludeCash(event.target.checked); setChosen([]); setFlows({}); setReconstruction(undefined); verify(false); }} /> Include posted cash from this account</label>
    {(error || state.error || result?.settings?.last_error) && <ErrorNote message={error || state.error || result?.settings?.last_error || ""} />}
    <div className="row">
      <button type="button" className="btn-secondary" disabled={!selection || busy} onClick={() => void submit("POST")}>Capture today’s value</button>
      {result?.settings && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void submit("PUT", false)}>Disable daily capture</button>}
      {(!result?.settings || result.settings.include_cash !== includeCash) && <button type="button" className="btn-secondary" disabled={!selection || busy || !result} onClick={() => void submit("PUT", true)}>
        {result?.settings ? "Update daily capture" : "Enable daily capture"}</button>}
      {selection && <button type="button" className="btn-quiet" disabled={busy} onClick={() => reload((value) => value + 1)}>Refresh history</button>}
    </div>
    {result?.settings && <p>Daily capture is enabled {result.settings.include_cash ? "with cash" : "for holdings only"}. Next check after {new Date(result.settings.next_attempt_at).toLocaleString()}.</p>}
    <details><summary>Reconstruct values on benchmark dates</summary>
      <p>Use a complete imported trade history and saved historical closing quotes. Add a benchmark below to choose matching dates. Review any external flows before adding the values.</p>
      <details><summary>Import historical closing prices</summary>
        <p>Use unadjusted prices in {currency}. An exact date and ticker replaces your prior imported close for this account.</p>
        <Field label="Historical closing prices"><textarea placeholder={"date,symbol,close\n2026-02-27,EXAMPLE,52.50"} maxLength={100000}
          value={closeCsv} disabled={!selection || busy} onChange={(event) => setCloseCsv(event.target.value)} /></Field>
        <button type="button" className="btn-secondary" disabled={!selection || !closeCsv.trim() || busy} onClick={() => void saveCloses()}>Save closing prices</button>
        {closeStatus && <p role="status">{closeStatus}</p>}
      </details>
      <div className="row">
        <Field label="Start date"><input type="date" value={from} max={through} disabled={busy} onChange={(event) => { setFrom(event.target.value); setReconstruction(undefined); }} /></Field>
        <Field label="End date"><input type="date" value={through} min={from} max={todayISO()} disabled={busy} onChange={(event) => { setThrough(event.target.value); setReconstruction(undefined); }} /></Field>
      </div>
      <label><input type="checkbox" disabled={busy} checked={verified} onChange={(event) => { verify(event.target.checked); setReconstruction(undefined); }} />
        {" "}I verified that the imported trades account for every change to current holdings since the start date.</label>
      <p><button type="button" className="btn-secondary" disabled={!selection || !verified || !from || !through || busy || benchmarkDates.length < 2}
        onClick={() => void backfill()}>Preview reconstructed values</button></p>
      {reconstruction && <>
        {reconstruction.missing.length > 0 && <p>{reconstruction.missing.length} dates could not be valued. First affected dates: {reconstruction.missing.slice(0, 5).map((row) => `${row.date}${row.symbols.length ? ` (${row.symbols.join(", ")})` : ""}`).join("; ")}.</p>}
        <ul className="workspace-list">{reconstruction.points.map((row, index) => <li key={row.date}>
          <span>{row.date} · <Money currency={currency} minor={row.total} /></span>
          {index > 0 && <AmountField label="External flow" signed currency={currency} value={historicalFlows[row.date] ?? 0}
            onValue={(minor) => setHistoricalFlows({ ...historicalFlows, [row.date]: minor ?? 0 })} />}
        </li>)}</ul>
        <button type="button" className="btn-secondary" disabled={reconstruction.points.length < 2} onClick={() => apply(
          reconstruction.points.map((row) => ({ ...row, flow: historicalFlows[row.date] ?? 0 })))}>Add reviewed historical values</button>
      </>}
    </details>
    {points.length > 0 && <>
      <ul className="workspace-list">{points.map((row) => <li key={row.date}>
        <label><input type="checkbox" checked={chosen.includes(row.date)} onChange={(event) => setChosen(event.target.checked ? [...chosen, row.date] : chosen.filter((date) => date !== row.date))} />
          {" "}{row.date} · <Money currency={currency} minor={row.market_minor + row.cash_minor} /></label>
        {chosen.includes(row.date) && <AmountField label="External flow for this observation" signed currency={currency} value={flows[row.date] ?? 0}
          onValue={(minor) => setFlows({ ...flows, [row.date]: minor ?? 0 })} />}
      </li>)}</ul>
      <button type="button" className="btn-secondary" disabled={!chosen.length} onClick={() => apply(points.filter((row) => chosen.includes(row.date)).map((row) => ({
        date: row.date, total: row.market_minor + row.cash_minor, flow: flows[row.date] ?? 0,
      })))}>Add reviewed values and flows</button>
    </>}
  </div>;
}
