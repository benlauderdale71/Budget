import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { calculatorGroups, type Calculation, type Calculator, type Unit } from "../financial-calculators.js";
import { useSession } from "../session.js";
import { Field, Page } from "../ui.js";

const calculators = calculatorGroups.flatMap((group) => group.calculators);
const currencyOptions = Intl.supportedValuesOf?.("currency") ?? ["USD", "EUR", "GBP", "CAD", "AUD", "JPY", "INR", "MXN", "BRL", "CHF", "ZAR"];
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
const unitNames: Partial<Record<Unit, string>> = { months: "months", years: "years", periods: "periods" };

export function FinancialCalculators() {
  const [params] = useSearchParams();
  const session = useSession();
  const active = calculators.find((calculator) => calculator.id === params.get("tool"));
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const groups = calculatorGroups.filter((group) => !category || group.name === category).map((group) => ({
    ...group,
    calculators: group.calculators.filter((calculator) => {
      const searchable = `${calculator.title} ${calculator.description} ${group.name}`.toLowerCase();
      return terms.every((term) => searchable.includes(term));
    }),
  })).filter((group) => group.calculators.length > 0);
  if (active) return <Page title={active.title} lede={active.description} actions={<Link className="btn-secondary" to="/calculators">All calculators</Link>}>
    <CalculatorWorkspace key={`${active.id}:${session.householdId}`} calculator={active} initialCurrency={session.currency} hidden={!!session.user?.privacyMode} />
  </Page>;

  const matches = groups.reduce((total, group) => total + group.calculators.length, 0);
  return <Page title="Financial calculators" lede="Explore financial decisions with your own numbers and compare two scenarios side by side.">
    <div className="calculator-filters">
      <Field label="Search calculators"><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Mortgage, tax, retirement, break-even…" /></Field>
      <Field label="Category"><select value={category} onChange={(event) => setCategory(event.target.value)}>
        <option value="">All categories</option>
        {calculatorGroups.map((group) => <option key={group.name}>{group.name}</option>)}
      </select></Field>
    </div>
    <p className="muted" role="status">{matches} of {calculators.length} calculators</p>
    {groups.map((group) => <section key={group.name} className="calculator-group">
      <h2>{group.name}</h2>
      <div className="calculator-catalog">{group.calculators.map((calculator) => <Link className="card calculator-link" key={calculator.id} to={`/calculators?tool=${calculator.id}`}>
        <strong>{calculator.title}</strong><span className="muted">{calculator.description}</span>
      </Link>)}</div>
    </section>)}
    {!matches ? <p>No calculators match. Try another term or choose All categories.</p> : null}
  </Page>;
}

function CalculatorWorkspace({ calculator, initialCurrency, hidden }: { calculator: Calculator; initialCurrency: string; hidden: boolean }) {
  const defaults = calculator.fields.map((field) => String(field.initial));
  const [first, setFirst] = useState(defaults);
  const [second, setSecond] = useState<string[] | null>(null);
  const [currency, setCurrency] = useState(initialCurrency);
  const amountFormat = useMemo(() => new Intl.NumberFormat(undefined, { style: "currency", currency }), [currency]);

  function display(value: number, unit: Unit) {
    if (unit === "money") return hidden ? "Hidden" : amountFormat.format(value === 0 ? 0 : value);
    if (unit === "percent") return `${numberFormat.format(value)}%`;
    const suffix = unitNames[unit];
    return suffix ? `${numberFormat.format(value)} ${value === 1 ? suffix.slice(0, -1) : suffix}` : numberFormat.format(value);
  }

  return <>
    <div className="calculator-controls">
      <Field label="Display currency"><select value={currency} onChange={(event) => setCurrency(event.target.value)}>
        {[...new Set([initialCurrency, ...currencyOptions])].map((code) => <option key={code}>{code}</option>)}
      </select></Field>
      {second ? <button type="button" className="btn-secondary" onClick={() => setSecond(null)}>Close comparison</button> : <button type="button" className="btn-secondary" onClick={() => setSecond([...first])}>Compare a second scenario</button>}
    </div>
    <p className="muted">Use one currency across the inputs. Changing the display currency changes the label. Calculations use only the inputs on this page.</p>
    <div className={second ? "calculator-scenarios two" : "calculator-scenarios"}>
      <Scenario title={second ? "Scenario A" : "Your scenario"} calculator={calculator} values={first} onChange={setFirst} defaults={defaults} display={display} />
      {second ? <Scenario title="Scenario B" calculator={calculator} values={second} onChange={setSecond} defaults={defaults} display={display} /> : null}
    </div>
  </>;
}

function Scenario({ title, calculator, values, onChange, defaults, display }: {
  title: string; calculator: Calculator; values: string[]; onChange: (values: string[]) => void; defaults: string[]; display: (value: number, unit: Unit) => string;
}) {
  const [scheduleOpen, setScheduleOpen] = useState(false);
  let result: Calculation | undefined;
  let error: string | undefined;
  try { result = calculator.calculate(values); }
  catch (caught) { error = caught instanceof Error ? caught.message : "Check the entered values."; }

  function update(index: number, value: string) {
    onChange(values.map((current, position) => position === index ? value : current));
  }

  return <section className="card calculator-scenario" aria-label={title}>
    <header className="calculator-scenario-header"><h2>{title}</h2><button type="button" className="btn-quiet" onClick={() => onChange(defaults)}>Reset inputs</button></header>
    <div className="calculator-inputs">
      {calculator.fields.map((field, index) => {
        const change = (value: string) => update(index, value);
        if ("hint" in field) return <label className="field calculator-wide" key={field.label}><span>{field.label}</span><textarea rows={3} maxLength={20000} value={values[index]} onChange={(event) => change(event.target.value)} /><small className="muted">{field.hint}</small></label>;
        if (field.choices) return <Field key={field.label} label={field.label}>
          <select value={values[index]} onChange={(event) => change(event.target.value)}>{field.choices.map((label, value) => <option key={label} value={value}>{label}</option>)}</select>
        </Field>;
        const unit = field.unit === "percent" ? "%" : field.unit ? unitNames[field.unit] : undefined;
        return <Field key={field.label} label={unit && !field.label.toLowerCase().includes(unit) ? `${field.label} (${unit})` : field.label}>
          <input type="number" inputMode={field.integer ? "numeric" : "decimal"} step={field.integer ? 1 : "any"} min={field.min} max={field.max} value={values[index]} onChange={(event) => change(event.target.value)} />
        </Field>;
      })}
    </div>
    <div className="calculator-results" aria-live="polite" aria-atomic="true">
      <h3>Results</h3>
      {error ? <p className="muted">{error}</p> : null}
      {result ? <dl>{result.metrics.map(({ label, value, unit }) => <div key={label}><dt>{label}</dt><dd>{display(value, unit)}</dd></div>)}</dl> : null}
      {result?.note ? <p className="muted">{result.note}</p> : null}
    </div>
    {result?.table && result.table.rows.length > 0 ? <details className="calculator-schedule" open={scheduleOpen} onToggle={(event) => setScheduleOpen(event.currentTarget.open)}>
      <summary>Payment schedule</summary>
      {scheduleOpen ? <PaymentSchedule table={result.table} title={title} display={display} /> : null}
    </details> : null}
  </section>;
}

function PaymentSchedule({ table, title, display }: { table: NonNullable<Calculation["table"]>; title: string; display: (value: number, unit: Unit) => string }) {
  return <div className="calculator-table-wrap" tabIndex={0} role="region" aria-label={`${title} payment schedule`}>
    <table><thead><tr>{table.headings.map((heading) => <th key={heading} scope="col">{heading}</th>)}</tr></thead>
      <tbody>{table.rows.map((row) => <tr key={row[0]}>{row.map((value, index) => index === 0
        ? <th scope="row" key={index}>{display(value, table.units[index])}</th>
        : <td key={index}>{display(value, table.units[index])}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}
