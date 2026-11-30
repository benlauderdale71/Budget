import { useState } from "react";
import { compareConversionBands, projectLongPlan, type LongPlan, type PlanYearOverride } from "@budgetcents/domain/lifetime-plan";
import { parseCsv, toCsv } from "@budgetcents/domain/importers";
import { api } from "../api.js";
import { saveTextFile } from "../device-suite.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Page, useLoad } from "../ui.js";
import { AmountField, WorkspaceLibrary } from "./PlanningWorkspace.js";

type PlanSeed = { asOf: string; from: string; currency: string; cashMinor: number; investmentsMinor: number; unclassifiedRetirementMinor: number;
  unpriced: number; debtMinor: number; debtBps: number | null; annualDebtPaymentMinor: number; incomeMinor: number; spendingMinor: number; omittedOtherCurrency: number };

const moneyFields = [
  ["cashMinor", "Starting cash"], ["investmentsMinor", "Taxable investments"], ["traditionalMinor", "Traditional retirement balance"], ["rothMinor", "Roth balance"],
  ["debtMinor", "Starting debt"], ["annualDebtPaymentMinor", "Annual debt payment"], ["workingIncomeMinor", "Annual working income"],
  ["retirementIncomeMinor", "Annual retirement income"], ["livingMinor", "Annual living costs"], ["healthMinor", "Annual healthcare while working"],
  ["postRetirementHealthMinor", "Annual healthcare in retirement"], ["reserveMinor", "Cash reserve target"], ["deductionMinor", "Annual deduction used in model"],
] as const;
const rates = [
  ["growthBps", "Annual investment return", -100, 500], ["inflationBps", "Annual inflation", -50, 150], ["debtBps", "Debt interest", 0, 100],
  ["stateTaxBps", "Flat additional tax on modeled taxable income", 0, 100], ["terminalTaxBps", "Tax discount on remaining traditional balance", 0, 100],
] as const;
const overrideFields = [
  ["incomeMinor", "Gross income"], ["spendingMinor", "Living costs"], ["healthcareMinor", "Healthcare cost"], ["subsidyMinor", "Healthcare subsidy"],
  ["deductionMinor", "Deduction"], ["traditionalDrawMinor", "Traditional withdrawal"], ["conversionMinor", "Roth conversion"], ["oneTimeMinor", "One-time cash change"],
] as const;

export function LongRangePlan() {
  const s = useSession();
  const startYear = Number(todayISO().slice(0, 4)) + 1;
  const empty: LongPlan = {
    kind: "long-plan", currency: s.currency, startYear, years: 40, retirementYear: startYear + 20,
    cashMinor: 0, investmentsMinor: 0, traditionalMinor: 0, rothMinor: 0, debtMinor: 0, annualDebtPaymentMinor: 0, debtBps: 0,
    workingIncomeMinor: 0, retirementIncomeMinor: 0, livingMinor: 0, healthMinor: 0, postRetirementHealthMinor: 0, reserveMinor: 0,
    growthBps: 0, inflationBps: 0, stateTaxBps: 0, terminalTaxBps: 0, deductionMinor: 0, brackets: [], overrides: [], history: [],
  };
  return <Page title="Long-range household plan" lede="Project cash, investments, debt, taxes, and healthcare together. Save separate plans for the assumptions you want to compare.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="long-plan" empty={empty} createTitle="Long-range plan"
      render={({ value, change, record }) => <PlanEditor key={record?.id ?? "new"} value={value} change={change} />} />
  </Page>;
}

function PlanEditor({ value, change }: { value: LongPlan; change: (value: LongPlan) => void }) {
  const s = useSession();
  const [historyText, setHistoryText] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [view, setView] = useState("baseline");
  const [showSeed, setShowSeed] = useState(false);
  const url = scoped(s.householdId, "/planning-workspaces/long-plan-start", s.spaceId);
  const seed = useLoad(() => showSeed ? api<PlanSeed>(url, { cache: "no-store" }) : Promise.resolve(undefined), [url, showSeed, s.tick]);
  const updateYear = (key: string, patch: Partial<PlanYearOverride>) => change({ ...value, overrides: value.overrides.map((row) => row.key === key ? { ...row, ...patch } : row) });
  let comparison: ReturnType<typeof compareConversionBands> | undefined;
  let projection: ReturnType<typeof projectLongPlan> | undefined;
  let error = "";
  try {
    comparison = compareConversionBands(value);
    projection = view === "historical" && value.history.length ? projectLongPlan(value, { replay: true })
      : comparison.choices.find((row) => String(row.band) === view) ?? comparison.baseline;
  } catch (caught) { error = caught instanceof Error ? caught.message : "Review the projection inputs."; }

  function loadHistory() {
    setHistoryError("");
    try {
      const data = parseCsv(historyText.trim());
      if (data[0]?.[0].trim().toLowerCase() === "year") data.shift();
      if (!data.length || data.length > 100) throw new Error("Enter 1 to 100 years.");
      const history = data.map((row, index) => {
        const [year, ret, inflation] = row.map((cell) => cell.trim());
        if (row.length !== 3 || !/^\d{4}$/.test(year) || !/^-?\d+(\.\d{1,2})?%?$/.test(ret) || !/^-?\d+(\.\d{1,2})?%?$/.test(inflation)) throw new Error(`Check history row ${index + 1}.`);
        const result = { year: Number(year), returnBps: Math.round(parseFloat(ret) * 100), inflationBps: Math.round(parseFloat(inflation) * 100) };
        if (result.year < 1900 || result.year > 2200 || result.returnBps < -10000 || result.returnBps > 50000 || result.inflationBps < -5000 || result.inflationBps > 15000) throw new Error(`Values are outside the supported range on row ${index + 1}.`);
        return result;
      });
      if (history.some((row, index) => index > 0 && row.year !== history[index - 1].year + 1)) throw new Error("Use consecutive, ascending years.");
      change({ ...value, history });
      setView("historical");
    } catch (caught) { setHistoryError(caught instanceof Error ? caught.message : "Could not read historical data."); }
  }

  function downloadProjection() {
    if (!projection?.rows.length) return;
    const rows = projection.rows.map((row) => ({
      Year: row.year, "Historical year": row.historicalYear ?? "", Currency: value.currency, "Gross income (minor units)": row.incomeMinor,
      "Living costs (minor units)": row.livingMinor, "Healthcare (minor units)": row.healthMinor, "Tax (minor units)": row.taxMinor,
      "Debt paid (minor units)": row.debtPaidMinor, "Debt balance (minor units)": row.debtMinor, "Traditional draw (minor units)": row.withdrawalMinor, "Roth conversion (minor units)": row.convertedMinor,
      "Cash (minor units)": row.cashMinor, "Taxable investments (minor units)": row.investedMinor, "Traditional retirement (minor units)": row.traditionalMinor,
      "Roth (minor units)": row.rothMinor, "Unfunded (minor units)": row.unfundedMinor, "After-tax ending position (minor units)": row.endingAfterTaxMinor,
    }));
    saveTextFile(toCsv(rows), `household-projection-${value.startYear}.csv`, "text/csv");
  }

  return <>
    <section className="card"><h2>Starting position</h2>
      <button className="btn-secondary" type="button" disabled={s.offline} onClick={() => setShowSeed(true)}>Read ledger snapshot</button>
      {seed.loading && showSeed && <p role="status">Loading the ledger snapshot.</p>}
      {seed.error && <ErrorNote message={seed.error} onRetry={s.bump} />}
      {seed.data && <div>
        <p>As of {seed.data.asOf}. Income and living costs use posted activity from {seed.data.from}. Review debt, healthcare, and any exceptional spending before using those figures.</p>
        <ul className="workspace-list"><li>Balances in this space: cash <Money minor={seed.data.cashMinor} currency={seed.data.currency} />, quoted taxable investments <Money minor={seed.data.investmentsMinor} currency={seed.data.currency} />, debt <Money minor={seed.data.debtMinor} currency={seed.data.currency} /></li>
          <li>Quoted retirement holdings to allocate manually <Money minor={seed.data.unclassifiedRetirementMinor} currency={seed.data.currency} /></li>
          <li>{seed.data.unpriced} holdings without a compatible price · {seed.data.omittedOtherCurrency} accounts in other currencies</li>
        </ul>
        <button type="button" className="btn-secondary" disabled={seed.data.currency !== value.currency || !!s.user?.privacyMode} onClick={() => {
          const snapshot = seed.data!;
          change({ ...value, cashMinor: Math.max(0, snapshot.cashMinor), investmentsMinor: Math.max(0, snapshot.investmentsMinor),
            debtMinor: snapshot.debtMinor + Math.max(0, -snapshot.cashMinor), debtBps: snapshot.debtBps ?? value.debtBps,
            annualDebtPaymentMinor: snapshot.annualDebtPaymentMinor, livingMinor: Math.max(0, snapshot.spendingMinor), workingIncomeMinor: snapshot.incomeMinor });
        }}>Copy snapshot into assumptions</button>
      </div>}
      <div className="workspace-grid">
        <Field label="First projected year"><input type="number" min={1900} max={2200} value={value.startYear} onChange={(event) => change({ ...value, startYear: Number(event.target.value) })} /></Field>
        <Field label="Years"><input type="number" min={1} max={80} value={value.years} onChange={(event) => change({ ...value, years: Number(event.target.value) })} /></Field>
        <Field label="First retirement year"><input type="number" min={1900} max={2200} value={value.retirementYear} onChange={(event) => change({ ...value, retirementYear: Number(event.target.value) })} /></Field>
        {moneyFields.map(([key, label]) => <AmountField key={key} label={label} currency={value.currency} value={value[key]} onValue={(amount) => change({ ...value, [key]: amount ?? 0 })} />)}
        {rates.map(([key, label, min, max]) => <Field key={key} label={`${label} (%)`}><input type="number" min={min} max={max} step="0.01" value={value[key] / 100}
          onChange={(event) => change({ ...value, [key]: Math.round(Number(event.target.value) * 100) })} /></Field>)}
      </div>
    </section>
    <details className="card"><summary>Tax bands and year-by-year changes</summary>
      <p>Enter the tax bands and deductions you want modeled. Baseline assumptions rise with inflation. Enter overrides in that year's currency amounts. Automatic Roth comparisons assume pretax dollars and start in retirement.</p>
      {value.brackets.map((row, i) => <fieldset key={row.key}><legend>Tax band {i + 1}</legend>
        <div className="workspace-grid">
          <AmountField label="Starts at taxable income" currency={value.currency} value={row.startsMinor} onValue={(minor) => change({ ...value, brackets: value.brackets.map((item) => item.key === row.key ? { ...item, startsMinor: minor ?? 0 } : item) })} />
          <Field label="Marginal tax (%)"><input type="number" min={0} max={100} step="0.01" value={row.rateBps / 100} onChange={(event) => change({ ...value, brackets: value.brackets.map((item) => item.key === row.key ? { ...item, rateBps: Math.round(Number(event.target.value) * 100) } : item) })} /></Field>
        </div>
        <button type="button" className="btn-quiet" onClick={() => change({ ...value, brackets: value.brackets.filter((item) => item.key !== row.key) })}>Remove band</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.brackets.length >= 12} onClick={() => change({ ...value, brackets: [...value.brackets, { key: crypto.randomUUID(), startsMinor: (value.brackets.at(-1)?.startsMinor ?? -1) + 1, rateBps: 0 }] })}>Add tax band</button>
      {value.overrides.map((row) => <fieldset key={row.key}><legend>Changes for {row.year}</legend>
        <div className="workspace-grid">
          <Field label="Year"><input type="number" min={value.startYear} max={value.startYear + value.years - 1} value={row.year} onChange={(event) => updateYear(row.key, { year: Number(event.target.value) })} /></Field>
          {overrideFields.map(([key, label]) => <AmountField key={key} label={label} currency={value.currency} signed={key === "oneTimeMinor"} value={row[key] ?? null} onValue={(amount) => updateYear(row.key, { [key]: amount ?? undefined })} />)}
        </div>
        <button type="button" className="btn-quiet" onClick={() => change({ ...value, overrides: value.overrides.filter((item) => item.key !== row.key) })}>Remove year changes</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.overrides.length >= 80} onClick={() => {
        const used = new Set(value.overrides.map((row) => row.year));
        const year = Array.from({ length: Math.min(80, Math.max(0, value.years)) }, (_, i) => i + value.startYear).find((item) => !used.has(item));
        if (year != null) change({ ...value, overrides: [...value.overrides, { key: crypto.randomUUID(), year }] });
      }}>Add year changes</button>
    </details>
    <details className="card"><summary>Historical stress test</summary>
      <p>Paste consecutive annual data in three columns: year, portfolio return percent, inflation percent. Replay uses the supplied sequence from the first projection year. It ends when the data runs out.</p>
      <Field label="Historical CSV"><textarea value={historyText} maxLength={8000} placeholder={"year,return_percent,inflation_percent\n2000,-8.25,3.38"} onChange={(event) => setHistoryText(event.target.value)} /></Field>
      {historyError && <ErrorNote message={historyError} />}
      <button className="btn-secondary" type="button" disabled={!historyText.trim()} onClick={loadHistory}>Load historical sequence</button>
      {!!value.history.length && <p>{value.history.length} stored years · {value.history[0].year} through {value.history.at(-1)?.year}</p>}
    </details>
    <section className="card"><h2>Year-by-year projection</h2>
      {error && <ErrorNote message={error} />}
      <Field label="Scenario"><select value={view} onChange={(event) => setView(event.target.value)}>
        <option value="baseline">Entered assumptions and conversions</option>
        {!!value.history.length && <option value="historical">Replay supplied historical returns</option>}
        {comparison?.choices.map((choice) => <option key={choice.band} value={choice.band}>Fill through the {choice.rateBps / 100}% band · band {choice.band + 1}</option>)}
      </select></Field>
      {!!comparison?.choices.length && <p>Conversion options are ordered by lowest unfunded costs, then highest estimated after-tax ending position. Compare these against your entered plan.</p>}
      <p>Accessible cash and taxable investments fund gaps. Traditional withdrawals occur only where entered. Review assumptions for investment taxes, credits, and healthcare eligibility before acting.</p>
      {projection && <>
        <p>Estimated after-tax ending position <Money minor={projection.terminalAfterTaxMinor} currency={value.currency} /> · Total modeled tax <Money minor={projection.taxes} currency={value.currency} /> · Unfunded <Money minor={projection.unpaid} currency={value.currency} /></p>
        <button type="button" className="btn-secondary" disabled={!projection.rows.length || !!s.user?.privacyMode} onClick={downloadProjection}>Export projection CSV</button>
        <div className="table-scroll"><table><thead><tr><th>Year</th><th>Tax</th><th>Healthcare</th><th>Debt</th><th>Conversion</th><th>Unfunded</th><th>Ending position</th></tr></thead><tbody>
          {projection.rows.map((row) => <tr key={row.year}>
            <th scope="row">{row.year}{row.historicalYear ? ` (${row.historicalYear})` : ""}</th>
            {[row.taxMinor, row.healthMinor, row.debtMinor, row.convertedMinor, row.unfundedMinor, row.endingAfterTaxMinor].map((minor, index) => <td key={index}><Money minor={minor} currency={value.currency} /></td>)}
          </tr>)}
        </tbody></table></div>
      </>}
    </section>
  </>;
}
