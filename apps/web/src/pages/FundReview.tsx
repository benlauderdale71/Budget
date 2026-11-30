import { portfolioCoverage, type FundReview as FundRecord } from "@budgetcents/domain/operations";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Loading, Money, Page, useLoad } from "../ui.js";
import { WorkspaceLibrary } from "./PlanningWorkspace.js";

type Position = { holdingId: string; symbol: string; name: string; currency: string; marketValueMinor: number | null; quoteAsOf: string | null };
type Assessment = FundRecord["assessments"][number];
const empty: FundRecord = { kind: "fund-review", assessments: [] };
const percent = (bps: number | null) => bps == null ? "Unavailable" : `${(bps / 100).toFixed(2)}%`;

export function FundReview() {
  const s = useSession();
  return <Page title="Portfolio fees & risk" lede="Measure how much of your priced portfolio you can account for, estimate annual fund fees, and test how your holdings respond to simultaneous price changes.">
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="fund-review" empty={empty} createTitle="Portfolio review"
      render={({ value, change }) => <Review value={value} change={change} />} />
  </Page>;
}

function Review({ value, change }: { value: FundRecord; change: (next: FundRecord) => void }) {
  const s = useSession();
  const url = scoped(s.householdId, "/investments");
  const state = useLoad(() => api<{ positions: Position[] }>(url, { cache: "no-store" }), [url, s.tick, s.incomingRevision]);
  if (state.error) return <ErrorNote message={state.error} onRetry={s.bump} />;
  if (!state.data) return <Loading label="Loading portfolio" />;
  const all = state.data.positions;
  const positions = all.filter((row) => row.currency === s.currency);
  const rows = new Map(value.assessments.map((row) => [row.holdingId, row]));
  const metrics = portfolioCoverage(positions, value);
  const money = (minor: number | null) => minor == null ? "Unavailable" : <Money minor={minor} />;

  function update(holdingId: string, patch: Partial<Assessment>) {
    const previous = rows.get(holdingId);
    const current = previous ?? { key: crypto.randomUUID(), holdingId, expenseBps: null, stressBps: null, source: "" };
    change({ ...value, assessments: [...value.assessments.filter((row) => row.holdingId !== holdingId), { ...current, ...patch }] });
  }

  return <>
    <section className="card"><h2>Coverage and estimates</h2>
      <p>Priced holdings in {s.currency} {money(metrics.totalMinor)} · {positions.filter((row) => row.marketValueMinor == null).length} without a price · {all.length - positions.length} in other currencies</p>
      <p>Annual fee {money(metrics.annualFeeMinor)} · Weighted rate {percent(metrics.feeBps)} · Fee coverage {percent(metrics.feeCoverageBps)}</p>
      <p>Scenario change {money(metrics.stressChangeMinor)} · Stress coverage {percent(metrics.stressCoverageBps)}</p>
      <details><summary>Largest symbol exposures</summary><ul className="workspace-list">{metrics.concentration.slice(0, 10).map((row) => <li key={row.symbol}>{row.symbol} · {percent(row.weightBps)}</li>)}</ul></details>
    </section>
    <section className="card"><h2>Holding assumptions</h2>
      <p>Use the expense ratios from fund documents and enter the price changes you want to test. The estimates cover the priced holdings you fill in.</p>
      {positions.map((position) => {
        const row = rows.get(position.holdingId);
        const setPercent = (key: "expenseBps" | "stressBps", text: string) => update(position.holdingId, { [key]: text ? Math.round(Number(text) * 100) : null });
        return <fieldset key={position.holdingId}><legend>{position.symbol} · {position.name}</legend>
          <p>{money(position.marketValueMinor)}{position.quoteAsOf ? ` as of ${position.quoteAsOf}` : ""}</p>
          <div className="workspace-grid">
            <Field label="Annual expense ratio (%)"><input type="number" min={0} max={100} step="0.01" value={row?.expenseBps == null ? "" : row.expenseBps / 100} onChange={(event) => setPercent("expenseBps", event.target.value)} /></Field>
            <Field label="Stress price change (%)"><input type="number" min={-100} max={500} step="0.01" value={row?.stressBps == null ? "" : row.stressBps / 100} onChange={(event) => setPercent("stressBps", event.target.value)} /></Field>
            <Field label="Reference for these inputs"><input value={row?.source ?? ""} maxLength={500} onChange={(event) => update(position.holdingId, { source: event.target.value })} /></Field>
          </div>
        </fieldset>;
      })}
      {value.assessments.filter((row) => !all.some((item) => item.holdingId === row.holdingId)).map((row) => <button key={row.key} className="btn-quiet" type="button" onClick={() => change({ ...value, assessments: value.assessments.filter((item) => item.key !== row.key) })}>Remove unavailable assessment</button>)}
    </section>
  </>;
}
