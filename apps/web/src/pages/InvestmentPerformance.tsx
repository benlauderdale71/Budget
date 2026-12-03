import { useState } from "react";
import { Link } from "react-router-dom";
import { comparePerformance, performanceError, type InvestmentPerformance as Record } from "@budgetcents/domain/performance";
import { parseCsv, toCsv } from "@budgetcents/domain/importers";
import { api } from "../api.js";
import { saveTextFile } from "../device-suite.js";
import { parseAmount, todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Page, useLoad } from "../ui.js";
import { AmountField, WorkspaceLibrary } from "./PlanningWorkspace.js";
import { PortfolioCapture } from "./PortfolioCapture.js";

const percent = (value: number | null) => value == null ? "Unavailable" : `${(value * 100).toFixed(2)}%`;

export function InvestmentPerformance() {
  const session = useSession();
  const empty: Record = { kind: "performance", currency: session.currency, values: [], benchmark: { name: "", source: "manual", points: [] } };
  return <Page title="Investment performance" lede="Compare investment growth after external cash flows against an adjusted benchmark in the same currency."
    actions={<Link className="btn-secondary" to="/investments">Open investments</Link>}>
    <WorkspaceLibrary key={`${session.householdId}:${session.spaceId}`} kind="performance" empty={empty} createTitle="Portfolio comparison" render={({ value, change, record }) =>
      <PerformanceEditor key={record?.id ?? "new"} value={value} change={change} />} />
  </Page>;
}

function PerformanceEditor({ value, change }: { value: Record; change: (next: Record) => void }) {
  const s = useSession();
  const today = todayISO();
  const [portfolioCsv, setPortfolioCsv] = useState("");
  const [benchmarkCsv, setBenchmarkCsv] = useState("");
  const [symbol, setSymbol] = useState("SPY");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = scoped(s.householdId, "/planning-workspaces/benchmark-data", s.spaceId);
  const configured = useLoad(() => api<{ configured: boolean }>(path, { cache: "no-store" }), [path, s.tick]);
  const invalid = performanceError(value);
  const result = invalid ? null : comparePerformance(value);

  function update(index: number, next: Partial<Record["values"][number]>) {
    change({ ...value, values: value.values.map((row, i) => i === index ? { ...row, ...next } : row) });
  }

  function accept(next: Record) {
    const issue = performanceError(next);
    if (issue) throw new Error(issue);
    if ([...next.values, ...next.benchmark.points].some((row) => row.date > today)) throw new Error("Enter observed dates through today.");
    change(next);
  }

  function importCsv(kind: "portfolio" | "benchmark") {
    setError("");
    try {
      const rows = parseCsv(kind === "portfolio" ? portfolioCsv : benchmarkCsv);
      if (rows[0]?.[0]?.trim().toLowerCase() === "date") rows.shift();
      if (!rows.length || rows.length > (kind === "portfolio" ? 360 : 600)) throw new Error("Choose a CSV with data within the displayed row limits.");
      const ordered = rows.map((row) => row.map((cell) => cell.trim())).sort((a, b) => a[0].localeCompare(b[0]));
      if (kind === "portfolio") {
        const values = ordered.map(([date, amount, flow]) => {
          const valueMinor = parseAmount(amount || "", value.currency);
          const externalFlowMinor = flow ? parseAmount(flow, value.currency) : 0;
          if (valueMinor < 0 || valueMinor > 1e13 || Math.abs(externalFlowMinor) > 1e13) throw new Error("A portfolio amount is outside the supported range.");
          return { date, valueMinor, externalFlowMinor };
        });
        accept({ ...value, values }); setPortfolioCsv("");
      } else {
        const points = ordered.map(([date, amount]) => {
          const level = Number(amount);
          if (!/^\d+(\.\d+)?$/.test(amount ?? "") || !Number.isFinite(level) || level < 1e-12 || level > 1e12) throw new Error("Benchmark levels must be between 0.000000000001 and 1000000000000.");
          return { date, level };
        });
        accept({ ...value, benchmark: { name: "Imported benchmark", points, source: "manual" } }); setBenchmarkCsv("");
      }
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not read CSV."); }
  }

  async function fetchBenchmark() {
    setError(""); setBusy(true);
    try {
      const response = await api<{ name: string; points: Record["benchmark"]["points"] }>(`${path}${path.includes("?") ? "&" : "?"}symbol=${encodeURIComponent(symbol)}`, { cache: "no-store" });
      accept({ ...value, benchmark: { ...response, source: "alpha-vantage" } });
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not load the benchmark."); }
    finally { setBusy(false); }
  }

  async function readCsv(file: File, kind: "portfolio" | "benchmark") {
    setError(""); setBusy(true);
    try {
      if (file.size > 100000) throw new Error("Choose a CSV under 100 KB.");
      (kind === "portfolio" ? setPortfolioCsv : setBenchmarkCsv)(await file.text());
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not open the CSV."); }
    finally { setBusy(false); }
  }

  return <>
    {error && <ErrorNote message={error} />}
    <section className="card"><h2>Portfolio valuations</h2>
      <PortfolioCapture currency={value.currency} benchmarkDates={value.benchmark.points.map((point) => point.date)} apply={(points) => {
        try {
          const byDate = new Map(value.values.map((point) => [point.date, point]));
          for (const point of points) if (!byDate.has(point.date)) byDate.set(point.date, { date: point.date, valueMinor: point.total, externalFlowMinor: point.flow });
          const values = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
          if (values.length > 360) throw new Error("Keep no more than 360 portfolio valuations.");
          if (values[0]?.externalFlowMinor) throw new Error("The first observation is the starting value. Set its external flow to zero.");
          accept({ ...value, values }); setError("");
        } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not copy the captured values."); }
      }} />
      <p>At each date enter the total portfolio value in {value.currency}. Enter deposits as positive and withdrawals as negative in the following row. The model applies that flow at the start of the interval. Include dividends retained in the portfolio in its value.</p>
      {value.values.map((row, index) => <fieldset key={index} disabled={busy}><legend>Valuation {index + 1}</legend>
        <Field label="Valuation date"><input type="date" max={today} value={row.date} disabled={busy} onChange={(event) => update(index, { date: event.target.value })} /></Field>
        <AmountField label="Portfolio value" currency={value.currency} value={row.valueMinor} onValue={(amount) => update(index, { valueMinor: amount ?? 0 })} />
        {index > 0 && <AmountField label="External flow at start of interval" signed currency={value.currency} value={row.externalFlowMinor} onValue={(amount) => update(index, { externalFlowMinor: amount ?? 0 })} />}
        <button type="button" className="btn-quiet" disabled={busy} onClick={() => change({ ...value, values: value.values.filter((_, i) => i !== index).map((point, i) => i ? point : { ...point, externalFlowMinor: 0 }) })}>Remove valuation</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={busy || value.values.length >= 360} onClick={() => change({ ...value, values: [...value.values, { date: today, valueMinor: 0, externalFlowMinor: 0 }] })}>Add valuation</button>
      <details><summary>Import valuations from CSV</summary>
        <Field label="Portfolio CSV file"><input type="file" accept=".csv,text/csv" disabled={busy || !!s.user?.privacyMode} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void readCsv(file, "portfolio"); }} /></Field>
        <Field label="Date, value, flow (up to 360 rows)"><textarea disabled={busy || !!s.user?.privacyMode} maxLength={100000} value={portfolioCsv} onChange={(event) => setPortfolioCsv(event.target.value)} placeholder={"date,value,flow\n2026-01-30,10000,0\n2026-02-27,10200,100"} /></Field>
        <button type="button" className="btn-secondary" disabled={busy || !portfolioCsv.trim() || !!s.user?.privacyMode} onClick={() => importCsv("portfolio")}>Replace valuations with CSV</button></details>
    </section>
    <section className="card"><h2>Benchmark</h2>
      <p>Use adjusted prices or total-return index levels. Both comparison endpoints must have matching dated benchmark observations. The result shows the fund proxy you choose.</p>
      {configured.error && <ErrorNote message={configured.error} onRetry={s.bump} />}
      {configured.data?.configured && value.currency === "USD" ? <div className="row">
        <Field label="USD benchmark proxy"><select value={symbol} disabled={busy} onChange={(event) => setSymbol(event.target.value)}><option value="SPY">SPY · S&P 500 ETF</option><option value="VTI">VTI · U.S. total stock market ETF</option><option value="BND">BND · U.S. total bond market ETF</option></select></Field>
        <button type="button" className="btn-secondary" disabled={busy || s.offline} onClick={() => void fetchBenchmark()}>{busy ? "Loading benchmark" : "Load monthly adjusted prices"}</button>
      </div> : <p>{value.currency !== "USD" ? "Import a benchmark priced in your portfolio currency." : configured.loading ? "Checking provider availability." : "Provider needed for automatic prices. Use an eligible Alpha Vantage plan or import a series below."}</p>}
      <Field label="Benchmark name"><input maxLength={500} value={value.benchmark.name} disabled={busy} onChange={(event) => change({ ...value, benchmark: { ...value.benchmark, name: event.target.value } })} /></Field>
      <p>{value.benchmark.points.length} observations{value.benchmark.points.length ? ` · ${value.benchmark.points[0].date} through ${value.benchmark.points.at(-1)?.date} · ${value.benchmark.source === "manual" ? "CSV" : "Alpha Vantage"}` : ""}</p>
      <details><summary>Import benchmark CSV</summary>
        <Field label="Benchmark CSV file"><input type="file" accept=".csv,text/csv" disabled={busy} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void readCsv(file, "benchmark"); }} /></Field>
        <Field label="Date and adjusted level (up to 600 rows)"><textarea disabled={busy} maxLength={100000} value={benchmarkCsv} onChange={(event) => setBenchmarkCsv(event.target.value)} placeholder={"date,level\n2026-01-30,100\n2026-02-27,102.5"} /></Field>
        <button type="button" className="btn-secondary" disabled={busy || !benchmarkCsv.trim()} onClick={() => importCsv("benchmark")}>Replace benchmark with CSV</button></details>
    </section>
    <section className="card"><h2>Return comparison</h2>
      {invalid && <ErrorNote message={invalid} />}
      {result && <>
        <p>Time-weighted portfolio return {percent(result.rate)} · Annualized money-weighted return {percent(result.annualized)} · Benchmark return {percent(result.benchmarkReturn)} · Difference {result.difference == null ? "Unavailable" : `${(result.difference * 100).toFixed(2)} percentage points`}</p>
        {value.values.length >= 2 && value.benchmark.points.length > 0 && result.benchmarkReturn == null && <p>Use the benchmark's trading dates for the first and last valuation to compare returns.</p>}
        <button type="button" className="btn-secondary" disabled={!result.timeline.length || !!s.user?.privacyMode} onClick={() => saveTextFile(toCsv(result.timeline.map((row) => ({
          Date: row.date, Currency: value.currency, ValueMinor: row.valueMinor, ExternalFlowMinor: row.externalFlowMinor,
          PortfolioIndex: row.portfolioIndex ?? "", BenchmarkIndex: row.benchmarkIndex ?? "",
        }))), "investment-performance.csv", "text/csv")}>Export comparison CSV</button>
        <div className="table-scroll"><table><thead><tr><th>Date</th><th>Value</th><th>External flow</th><th>Portfolio index</th><th>Benchmark index</th></tr></thead>
          <tbody>{result.timeline.map((row) => <tr key={row.date}><th scope="row">{row.date}</th><td><Money minor={row.valueMinor} currency={value.currency} /></td><td><Money minor={row.externalFlowMinor} currency={value.currency} /></td>
            <td>{row.portfolioIndex?.toFixed(2) ?? "—"}</td><td>{row.benchmarkIndex?.toFixed(2) ?? "—"}</td></tr>)}</tbody></table></div>
      </>}
    </section>
  </>;
}
