import { useState } from "react";
import { addDays } from "@budgetcents/domain/dates";
import type { consolidatedCurrencies } from "@budgetcents/domain/currency-report";
import { api, downloadFile } from "../api.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Loading, Money, Notice, Page, useLoad } from "../ui.js";

type Report = ReturnType<typeof consolidatedCurrencies> & { from: string; providerUnavailable: boolean };

export function CurrencyReport() {
  const s = useSession();
  const today = todayISO();
  const [range, setRange] = useState({ from: addDays(today, -29), to: today });
  const [applied, setApplied] = useState(range);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const url = scoped(s.householdId, `/currency-report?${new URLSearchParams(applied)}`, s.spaceId);
  const state = useLoad(async () => ({ url, report: await api<Report>(url, { cache: "no-store" }) }), [url, s.tick, s.incomingRevision]);
  const report = state.data?.url === url && !state.loading ? state.data.report : undefined;
  const currency = report?.base ?? s.currency;
  const money = (minor: number | null) => minor == null ? "Unavailable" : <Money minor={minor} currency={currency} />;
  return <Page title="Multicurrency report" lede="Compare book balances and posted cash flow in your reporting currency while keeping the original amounts and rate dates visible.">
    <form className="card row" onSubmit={(event) => { event.preventDefault(); setApplied(range); }}>
      <Field label="From"><input type="date" required max={range.to} min="1900-01-01" value={range.from} onChange={(event) => setRange({ ...range, from: event.target.value })} /></Field>
      <Field label="Through"><input type="date" required min={range.from} max={today} value={range.to} onChange={(event) => setRange({ ...range, to: event.target.value })} /></Field>
      <button className="btn">Run report</button>
      <button type="button" className="btn-secondary" disabled={!report || exporting || s.offline || !!s.user?.privacyMode} onClick={async () => {
        setError(""); setExporting(true);
        try { await downloadFile(`${url}&format=csv`, `currency-report-${applied.to}.csv`); }
        catch (caught) { setError(caught instanceof Error ? caught.message : "Could not export the report."); }
        finally { setExporting(false); }
      }}>Export CSV</button>
    </form>
    {state.loading && <Loading label="Building currency report" />}
    {state.error && <ErrorNote message={state.error} onRetry={s.bump} />}
    {error && <ErrorNote message={error} />}
    {report && <>
      {report.providerUnavailable && <Notice kind="bad">The currency rate service is temporarily unavailable. Original amounts are still shown.</Notice>}
      {!!report.missing.length && <Notice>Converted subtotals exclude rows with unavailable rates for {report.missing.join(", ")}.</Notice>}
      <section className="card"><h2>{report.missing.length ? "Converted subtotals" : "Converted totals"}</h2>
        <p>Book balances as of {report.asOf} {money(report.balanceMinor)} · Posted income {money(report.incomeMinor)} · Net spending {money(report.spendingMinor)}</p>
        <p>Rates come from Frankfurter. Balances use the as-of date and cash flow uses each posting date. A prior rate can carry forward up to six days. Investment quotes and appraisal changes belong in the separate Net Worth view.</p>
      </section>
      <section className="card"><h2>Account balances</h2>
        <div className="table-scroll"><table><thead><tr><th>Account</th><th>Original</th><th>Converted</th><th>Rate date</th></tr></thead><tbody>{report.balances.map((row) => <tr key={row.id}><th scope="row">{row.name}</th><td><Money minor={row.amountMinor} currency={row.currency} /></td><td>{money(row.convertedMinor)}</td><td>{row.rateDate ?? "—"}</td></tr>)}</tbody></table></div>
      </section>
      <details className="card"><summary>Daily foreign and domestic cash flow</summary>
        <div className="table-scroll"><table><thead><tr><th>Date</th><th>Currency</th><th>Original income</th><th>Original spending</th><th>Converted income</th><th>Converted spending</th><th>Rate date</th></tr></thead><tbody>{report.flows.map((row) => <tr key={`${row.date}:${row.currency}`}>
          <th scope="row">{row.date}</th><td>{row.currency}</td><td><Money minor={row.incomeMinor} currency={row.currency} /></td><td><Money minor={row.spendingMinor} currency={row.currency} /></td>
          <td>{money(row.convertedIncomeMinor)}</td><td>{money(row.convertedSpendingMinor)}</td><td>{row.rateDate ?? "—"}</td>
        </tr>)}</tbody></table></div>
      </details>
    </>}
  </Page>;
}
