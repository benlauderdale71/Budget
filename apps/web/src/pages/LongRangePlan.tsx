import { useState } from "react";
import { compareConversionBands, filingStatuses, historicalMixError, projectLongPlan, requiredBeginningAge, stressFirstYear, stressFunds, stressLastYear,
  type FilingStatus, type HistoricalMix, type LongPlan, type PlanYearOverride } from "@budgetcents/domain/lifetime-plan";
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
  const [mix, setMix] = useState<HistoricalMix>(() => value.historicalMix ?? {
    series: "tsp-cpi-u-2025", first: 2008, last: 2012, weights: { g: 0, f: 4000, c: 6000, s: 0, i: 0 }, rebalance: "annual",
  });
  const [showSeed, setShowSeed] = useState(false);
  const url = scoped(s.householdId, "/planning-workspaces/long-plan-start", s.spaceId);
  const seed = useLoad(() => showSeed ? api<PlanSeed>(url, { cache: "no-store" }) : Promise.resolve(undefined), [url, showSeed, s.tick]);
  const updateYear = (key: string, patch: Partial<PlanYearOverride>) => change({ ...value, overrides: value.overrides.map((row) => row.key === key ? { ...row, ...patch } : row) });
  let comparison: ReturnType<typeof compareConversionBands> | undefined;
  let projection: ReturnType<typeof projectLongPlan> | undefined;
  let alternate: ReturnType<typeof projectLongPlan> | undefined;
  let error = "";
  try {
    comparison = compareConversionBands(value);
  } catch (caught) { error = caught instanceof Error ? caught.message : "Review the baseline projection inputs."; }
  try {
    if (view === "historical" && value.history.length) projection = projectLongPlan(value, { replay: true });
    else if (view === "mix" && value.historicalMix) {
      projection = projectLongPlan(value, { replay: "mix" });
      const rebalance = value.historicalMix.rebalance === "annual" ? "drift" : "annual";
      alternate = projectLongPlan({ ...value, historicalMix: { ...value.historicalMix, rebalance } }, { replay: "mix" });
    } else if (view === "roth-budget" && value.rothBudget) projection = projectLongPlan(value, { conversionTaxBudget: true });
    else projection = comparison?.choices.find((row) => String(row.band) === view) ?? comparison?.baseline;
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
    const rows = projection.rows.map((row, index) => ({
      Year: row.year, "Historical year": row.historicalYear ?? "", Currency: value.currency,
      "Historical series": row.historicalYear ? row.beginningWeights ? value.historicalMix?.series ?? "" : "Imported CSV" : "",
      "Rebalancing": row.beginningWeights ? value.historicalMix?.rebalance ?? "" : "",
      "Historical portfolio return (%)": row.historicalReturnBps == null ? "" : (row.historicalReturnBps / 100).toFixed(4),
      "Historical inflation (%)": row.historicalInflationBps == null ? "" : (row.historicalInflationBps / 100).toFixed(4),
      ...Object.fromEntries(stressFunds.map(([fund], fundIndex) => [`Start weight ${fund.toUpperCase()} Fund (%)`, row.beginningWeights ? (row.beginningWeights[fundIndex] * 100).toFixed(4) : ""])),
      "Baseline ending position (minor units)": row.historicalYear ? comparison?.baseline.rows[index]?.endingAfterTaxMinor ?? "" : "",
      "Alternate rebalancing ending position (minor units)": alternate?.rows[index]?.endingAfterTaxMinor ?? "",
      "Gross income (minor units)": row.incomeMinor,
      "Living costs (minor units)": row.livingMinor, "Healthcare (minor units)": row.healthMinor, "Tax (minor units)": row.taxMinor,
      "Modeled MAGI (minor units)": row.magiMinor, "Marketplace tax credit (minor units)": row.marketplaceCreditMinor,
      "Medicare income surcharge (minor units)": row.medicareSurchargeMinor, "Required IRA distribution (minor units)": row.requiredDrawMinor,
      "Remaining nondeductible IRA basis (minor units)": row.remainingIraBasisMinor,
      "Published federal table year": row.taxTableYear ?? "", "Additional conversion tax (minor units)": row.conversionTaxMinor,
      "Debt paid (minor units)": row.debtPaidMinor, "Debt balance (minor units)": row.debtMinor, "Traditional draw (minor units)": row.withdrawalMinor, "Roth conversion (minor units)": row.convertedMinor,
      "Cash (minor units)": row.cashMinor, "Taxable investments (minor units)": row.investedMinor, "Traditional retirement (minor units)": row.traditionalMinor,
      "Roth (minor units)": row.rothMinor, "Unfunded (minor units)": row.unfundedMinor, "After-tax ending position (minor units)": row.endingAfterTaxMinor,
    }));
    saveTextFile(toCsv(rows), `household-projection-${value.startYear}.csv`, "text/csv");
  }
  const mixError = historicalMixError(mix, value.currency);
  const isReplay = Boolean(projection?.rows[0]?.historicalYear);
  const baselineSameYear = projection && comparison?.baseline.rows[projection.rows.length - 1]?.endingAfterTaxMinor;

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
      {value.currency === "USD" && <Field label="Federal tax schedule"><select value={value.federalFiling ?? ""}
        onChange={(event) => change({ ...value, federalFiling: (event.target.value || undefined) as FilingStatus | undefined })}>
        <option value="">Enter your own tax bands</option>{filingStatuses.map(([key, label]) =>
          <option key={key} value={key} disabled={value.startYear !== 2026 && value.startYear !== 2027}>{label} · IRS schedule</option>)}
      </select></Field>}
      {value.federalFiling && <p>Uses the published brackets and standard deduction for 2026–2027. After 2027 the plan projects those values with your inflation assumptions. Year-specific deductions, state tax and healthcare costs use your entries. <a href="https://www.irs.gov/irb/2026-48_irb" target="_blank" rel="noreferrer">IRS schedules</a></p>}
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
          <Field label="State tax rate for this year (%)"><input type="number" min="0" max="100" step="0.01"
            value={row.stateRateBps == null ? "" : row.stateRateBps / 100} onChange={(event) =>
              updateYear(row.key, { stateRateBps: event.target.value ? Math.round(Number(event.target.value) * 100) : undefined })} /></Field>
          <AmountField label="State tax deduction for this year" currency={value.currency} value={row.stateDeductionMinor ?? null}
            onValue={(amount) => updateYear(row.key, { stateDeductionMinor: amount ?? undefined })} />
        </div>
        {value.federalFiling && <YearBenefits row={row} filing={value.federalFiling} startYear={value.startYear} change={(patch) => updateYear(row.key, patch)} />}
        <button type="button" className="btn-quiet" onClick={() => change({ ...value, overrides: value.overrides.filter((item) => item.key !== row.key) })}>Remove year changes</button>
      </fieldset>)}
      <button type="button" className="btn-secondary" disabled={value.overrides.length >= 80} onClick={() => {
        const used = new Set(value.overrides.map((row) => row.year));
        const year = Array.from({ length: Math.min(80, Math.max(0, value.years)) }, (_, i) => i + value.startYear).find((item) => !used.has(item));
        if (year != null) change({ ...value, overrides: [...value.overrides, { key: crypto.randomUUID(), year }] });
      }}>Add year changes</button>
    </details>
    <details className="card"><summary>Roth conversion tax budget</summary>
      <p>Compare conversion schedules with a cap on added annual income tax. The plan can also protect modeled Marketplace credits and Medicare surcharge tiers in this scenario.</p>
      {value.currency === "USD" && <>
        <label><input type="checkbox" checked={Boolean(value.ira)} onChange={(event) => change({ ...value, ira: event.target.checked
          ? { birthYear: value.startYear - 65, requiredAge: requiredBeginningAge(value.startYear - 65), basisMinor: 0 } : undefined })} /> Model one owner's traditional, SEP and SIMPLE IRA balances</label>
        {value.ira && <div className="workspace-grid">
          <Field label="IRA owner's birth year"><input type="number" min={1900} max={value.startYear - 18} value={value.ira.birthYear}
            onChange={(event) => {
              const birthYear = Number(event.target.value);
              change({ ...value, ira: { ...value.ira!, birthYear, requiredAge: requiredBeginningAge(birthYear) } });
            }} /></Field>
          <Field label="Applicable RMD start age"><select value={value.ira.requiredAge}
            onChange={(event) => change({ ...value, ira: { ...value.ira!, requiredAge: Number(event.target.value) as 72 | 73 | 75 } })}>
            <option value={72}>72</option><option value={73}>73</option><option value={75}>75</option>
          </select></Field>
          <AmountField label="Remaining nondeductible IRA basis" currency="USD" value={value.ira.basisMinor}
            onValue={(amount) => change({ ...value, ira: { ...value.ira!, basisMinor: amount ?? 0 } })} />
          <p>Use this model for the original owner's aggregated IRAs and the IRS Uniform Lifetime Table. Enter the prior December 31 balance as starting traditional savings. Use manual withdrawals for inherited accounts and other beneficiary tables.</p>
        </div>}
      </>}
      <label><input type="checkbox" checked={Boolean(value.rothBudget)} onChange={(event) => change({ ...value, rothBudget: event.target.checked ?
        { first: Math.max(value.startYear, Math.min(value.retirementYear, value.startYear + value.years - 1)), last: value.startYear + value.years - 1, extraTaxMinor: 0 } : undefined })} /> Enable the tax-budget comparison</label>
      {value.rothBudget && <div className="workspace-grid">
        <Field label="First conversion year"><input type="number" min={value.startYear} max={value.rothBudget.last} value={value.rothBudget.first} onChange={(event) =>
          change({ ...value, rothBudget: { ...value.rothBudget!, first: Number(event.target.value) } })} /></Field>
        <Field label="Last conversion year"><input type="number" min={value.rothBudget.first} max={value.startYear + value.years - 1} value={value.rothBudget.last} onChange={(event) =>
          change({ ...value, rothBudget: { ...value.rothBudget!, last: Number(event.target.value) } })} /></Field>
        <AmountField label="Annual additional tax limit" currency={value.currency} value={value.rothBudget.extraTaxMinor} onValue={(minor) =>
          change({ ...value, rothBudget: { ...value.rothBudget!, extraTaxMinor: minor ?? 0 } })} />
        {value.federalFiling && <label><input type="checkbox" checked={Boolean(value.rothBudget.protectHealthBenefits)} onChange={(event) =>
          change({ ...value, rothBudget: { ...value.rothBudget!, protectHealthBenefits: event.target.checked } })} /> Preserve modeled Marketplace credits and avoid entering a higher Medicare surcharge tier</label>}
        <button className="btn-secondary" type="button" onClick={() => setView("roth-budget")}>Show tax-budget scenario</button>
      </div>}
    </details>
    <details className="card"><summary>Historical stress test</summary>
      {value.currency === "USD" && <>
        <h3>U.S. market history</h3>
        <p>Apply published calendar-year TSP fund returns and annual-average U.S. CPI-U from {stressFirstYear} through {stressLastYear}. Use the funds as proxies for the mix you want to test.</p>
        <div className="row">
          <button className="btn-quiet" type="button" onClick={() => setMix({ ...mix, first: 2008, last: 2012 })}>2008 crisis and recovery</button>
          <button className="btn-quiet" type="button" onClick={() => setMix({ ...mix, first: 2020, last: 2025 })}>2020 pandemic and inflation</button>
          <button className="btn-quiet" type="button" onClick={() => setMix({ ...mix, first: stressFirstYear, last: stressLastYear })}>All available years</button>
        </div>
        <div className="workspace-grid">
          <Field label="First historical year"><input type="number" min={stressFirstYear} max={stressLastYear} value={mix.first}
            onChange={(event) => setMix({ ...mix, first: Number(event.target.value) })} /></Field>
          <Field label="Last historical year"><input type="number" min={stressFirstYear} max={stressLastYear} value={mix.last}
            onChange={(event) => setMix({ ...mix, last: Number(event.target.value) })} /></Field>
          {stressFunds.map(([fund, label]) => <Field key={fund} label={`${label} (%)`}>
            <input type="number" min="0" max="100" step="0.01" value={mix.weights[fund] / 100}
              onChange={(event) => setMix({ ...mix, weights: { ...mix.weights, [fund]: Math.round(Number(event.target.value) * 100) } })} />
          </Field>)}
          <Field label="Allocation after each year"><select value={mix.rebalance} onChange={(event) => setMix({ ...mix, rebalance: event.target.value === "drift" ? "drift" : "annual" })}>
            <option value="annual">Rebalance to target weights</option><option value="drift">Let weights drift with returns</option>
          </select></Field>
        </div>
        <p>Weights total {Object.values(mix.weights).reduce((sum, weight) => sum + weight, 0) / 100}%. The same mix applies to taxable, traditional, and Roth investments. Cash flows use the portfolio’s mix after returns, and inflation adjusts the next year’s costs.</p>
        {mixError && <ErrorNote message={mixError} />}
        <button className="btn-secondary" type="button" disabled={Boolean(mixError)} onClick={() => {
          change({ ...value, historicalMix: mix }); setView("mix");
        }}>Run portfolio stress test</button>
        {value.historicalMix && <p>Applied replay {value.historicalMix.first}–{value.historicalMix.last} · {value.historicalMix.rebalance === "annual" ? "Annual rebalancing" : "Drifting weights"}</p>}
        <p><a href="https://www.frtib.gov/meeting-minutes/" target="_blank" rel="noreferrer">TSP fund performance reports</a> · <a href="https://www.bls.gov/pir/spm/spm_chart_2025data.htm" target="_blank" rel="noreferrer">BLS annual CPI-U series</a></p>
      </>}
      <h3>Custom return history</h3>
      <Field label="Upload historical CSV"><input type="file" accept=".csv,text/csv" onChange={async (event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        setHistoryError("");
        try {
          if (file.size > 8000) throw new Error("Choose a CSV under 8 KB.");
          setHistoryText(await file.text());
        } catch (caught) { setHistoryError(caught instanceof Error ? caught.message : "Could not open the historical CSV."); }
      }} /></Field>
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
        {value.historicalMix && <option value="mix">Replay the historical portfolio mix</option>}
        {value.rothBudget && <option value="roth-budget">Limit annual added income tax</option>}
        {comparison?.choices.map((choice) => <option key={choice.band} value={choice.band}>Fill through the {choice.rateBps / 100}% band · band {choice.band + 1}</option>)}
      </select></Field>
      {!!comparison?.choices.length && <p>Conversion options are ordered by lowest unfunded costs, then highest estimated after-tax ending position. Compare these against your entered plan.</p>}
      <p>Accessible cash and taxable investments fund gaps. The optional IRA model adds required distributions before calculating any conversion. The CSV includes modeled income, tax credits and surcharges by year.</p>
      {projection && <>
        <p>Estimated after-tax ending position <Money minor={projection.terminalAfterTaxMinor} currency={value.currency} /> · Total modeled tax <Money minor={projection.taxes} currency={value.currency} /> · Unfunded <Money minor={projection.unpaid} currency={value.currency} /></p>
        {isReplay && baselineSameYear != null && <p>Baseline ending position after the same {projection.rows.length} years <Money minor={baselineSameYear} currency={value.currency} />. Replay ends at the selected historical window or the plan horizon, whichever comes first.</p>}
        {alternate && <p>Ending position with {value.historicalMix?.rebalance === "annual" ? "drifting weights" : "annual rebalancing"} <Money minor={alternate.terminalAfterTaxMinor} currency={value.currency} /></p>}
        {view === "roth-budget" && value.rothBudget && comparison && <p>Baseline ending position <Money minor={comparison.baseline.terminalAfterTaxMinor} currency={value.currency} /> · Total additional tax from modeled conversions <Money minor={projection.rows.reduce((sum, row) => sum + row.conversionTaxMinor, 0)} currency={value.currency} /></p>}
        <button type="button" className="btn-secondary" disabled={!projection.rows.length || !!s.user?.privacyMode} onClick={downloadProjection}>Export projection CSV</button>
        <div className="table-scroll"><table><thead><tr><th>Year</th>{isReplay && <><th>Portfolio return</th><th>Inflation</th></>}<th>Tax</th><th>Healthcare</th><th>Debt</th><th>Conversion</th><th>Unfunded</th><th>Ending position</th>{isReplay && <th>Baseline ending position</th>}</tr></thead><tbody>
          {projection.rows.map((row) => <tr key={row.year}>
            <th scope="row">{row.year}{row.historicalYear ? ` (${row.historicalYear})` : ""}</th>
            {isReplay && <><td>{((row.historicalReturnBps ?? 0) / 100).toFixed(2)}%</td><td>{((row.historicalInflationBps ?? 0) / 100).toFixed(2)}%</td></>}
            {[row.taxMinor, row.healthMinor, row.debtMinor, row.convertedMinor, row.unfundedMinor, row.endingAfterTaxMinor].map((minor, index) => <td key={index}><Money minor={minor} currency={value.currency} /></td>)}
            {isReplay && comparison && <td><Money minor={comparison.baseline.rows[row.year - value.startYear].endingAfterTaxMinor} currency={value.currency} /></td>}
          </tr>)}
        </tbody></table></div>
      </>}
    </section>
  </>;
}

function YearBenefits({ row, filing, startYear, change }: { row: PlanYearOverride; filing: FilingStatus; startYear: number; change: (patch: Partial<PlanYearOverride>) => void }) {
  const market = row.marketplace, medicare = row.medicare;
  return <details><summary>U.S. health coverage and income assumptions</summary>
    <AmountField label="Adjustment from projected gross income to MAGI" currency="USD" signed value={row.magiAdjustmentMinor ?? null}
      onValue={(minor) => change({ magiAdjustmentMinor: minor ?? undefined })} />
    <label><input type="checkbox" checked={Boolean(market)} onChange={(event) => change({
      marketplace: event.target.checked ? { size: 1, months: 12, eligible: false, benchmarkMonthlyMinor: 0, planMonthlyMinor: 0 } : undefined,
    })} /> Add Marketplace coverage for this year</label>
    {market && <div className="workspace-grid">
      <Field label="Tax household size"><input type="number" min={1} max={20} value={market.size}
        onChange={(event) => change({ marketplace: { ...market, size: Number(event.target.value) } })} /></Field>
      <Field label="Marketplace months"><input type="number" min={1} max={12} value={market.months}
        onChange={(event) => change({ marketplace: { ...market, months: Number(event.target.value) } })} /></Field>
      <AmountField label="Monthly benchmark Silver premium" currency="USD" value={market.benchmarkMonthlyMinor}
        onValue={(minor) => change({ marketplace: { ...market, benchmarkMonthlyMinor: minor ?? 0 } })} />
      <AmountField label="Monthly selected plan premium" currency="USD" value={market.planMonthlyMinor}
        onValue={(minor) => change({ marketplace: { ...market, planMonthlyMinor: minor ?? 0 } })} />
      <AmountField label="Applicable poverty guideline (optional override)" currency="USD" value={market.povertyOverrideMinor ?? null}
        onValue={(minor) => change({ marketplace: { ...market, povertyOverrideMinor: minor ?? undefined } })} />
      <label><input type="checkbox" checked={market.eligible} onChange={(event) => change({
        marketplace: { ...market, eligible: event.target.checked },
      })} /> Household meets Marketplace credit eligibility rules for these months</label>
      <p>The default guideline covers the contiguous states and D.C. Enter the applicable guideline for Alaska or Hawaii. Enter uncovered medical costs in the general healthcare field.</p>
    </div>}
    <label><input type="checkbox" checked={Boolean(medicare)} onChange={(event) => change({
      medicare: event.target.checked ? { months: 12, beneficiaries: 1, partD: true } : undefined,
    })} /> Add Medicare Part B premiums and income surcharges</label>
    {medicare && <div className="workspace-grid">
      <Field label="Medicare months"><input type="number" min={1} max={12} value={medicare.months}
        onChange={(event) => change({ medicare: { ...medicare, months: Number(event.target.value) } })} /></Field>
      <Field label="Medicare beneficiaries"><input type="number" min={1} max={2} value={medicare.beneficiaries}
        onChange={(event) => change({ medicare: { ...medicare, beneficiaries: Number(event.target.value) } })} /></Field>
      <AmountField label={`Modified AGI for ${row.year - 2}${row.year >= startYear + 2 ? " (optional override)" : ""}`} currency="USD"
        value={medicare.priorMagiMinor ?? null} onValue={(minor) => change({ medicare: { ...medicare, priorMagiMinor: minor ?? undefined } })} />
      <label><input type="checkbox" checked={medicare.partD} onChange={(event) => change({ medicare: { ...medicare, partD: event.target.checked } })} /> Include Part D income surcharge</label>
      {filing === "separate" && <label><input type="checkbox" checked={Boolean(medicare.separateLivedTogether)}
        onChange={(event) => change({ medicare: { ...medicare, separateLivedTogether: event.target.checked } })} /> Lived together during the income lookback year</label>}
      <p>Enter Part D plan premiums, supplements and other out-of-pocket costs separately. Figures after 2027 use inflation projections.</p>
    </div>}
  </details>;
}
