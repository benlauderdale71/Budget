import { useState } from "react";
import { portfolioCoverage, type FundReview as FundRecord } from "@budgetcents/domain/operations";
import { parseCsv } from "@budgetcents/domain/importers";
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
    <section className="card"><h2>Underlying fund exposures</h2>
      <p>Constituent coverage {percent(metrics.underlyingCoverageBps)} of all priced holdings. Positions without constituent data and undisclosed fund holdings stay outside this breakdown.</p>
      <ul className="workspace-list">{metrics.underlying.slice(0, 20).map((row) => <li key={row.symbol}>{row.symbol} · {percent(row.weightBps)}</li>)}</ul>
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
          <FundConstituents position={position} assessment={row} apply={(patch) => update(position.holdingId, patch)} />
        </fieldset>;
      })}
      {value.assessments.filter((row) => !all.some((item) => item.holdingId === row.holdingId)).map((row) => <button key={row.key} className="btn-quiet" type="button" onClick={() => change({ ...value, assessments: value.assessments.filter((item) => item.key !== row.key) })}>Remove unavailable assessment</button>)}
    </section>
  </>;
}

type Profile = { expense: string | null; observedAt: string; constituents: Array<{ symbol: string; weight: string }> };

function convertWeight(raw: string, units: number) {
  if (!/^\d{1,3}(\.\d{1,10})?%?$/.test(raw)) throw new Error("Enter a nonnegative weight.");
  const value = Math.round(parseFloat(raw) * (raw.endsWith("%") ? 100 : units));
  if (value > 10000) throw new Error("The selected units produce a value above 100%.");
  return value;
}

function normalize(entries: Profile["constituents"], units: number) {
  const values = new Map<string, number>();
  for (const entry of entries) {
    const symbol = entry.symbol.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9.\-]{0,19}$/.test(symbol)) throw new Error("Enter a valid market symbol for every constituent.");
    const weight = convertWeight(entry.weight.trim(), units);
    if (weight) values.set(symbol, (values.get(symbol) ?? 0) + weight);
  }
  const constituents = [...values].map(([symbol, weightBps]) => ({ symbol, weightBps }));
  if (!constituents.length || constituents.length > 200 || constituents.reduce((sum, row) => sum + row.weightBps, 0) > 10000) {
    throw new Error("Enter up to 200 constituents with a combined weight from 0.01% to 100%.");
  }
  return constituents;
}

function FundConstituents({ position, assessment, apply }: { position: Position; assessment?: Assessment; apply: (patch: Partial<Assessment>) => void }) {
  const session = useSession();
  const [csv, setCsv] = useState("");
  const [profile, setProfile] = useState<Profile>();
  const [weightUnits, setWeightUnits] = useState(100);
  const [feeUnits, setFeeUnits] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const enabled = !session.offline && !session.user?.privacyMode;
  function useWeights() {
    const rows = parseCsv(csv.trim());
    if (rows[0]?.[0]?.trim().toLowerCase() === "symbol") rows.shift();
    apply({ constituents: normalize(rows.map(([symbol, weight = ""]) => ({ symbol, weight })), 100), profileObservedAt: undefined });
    setCsv("");
  }
  function useProfile() {
    if (!profile) return;
    const constituents = profile.constituents.length ? normalize(profile.constituents, weightUnits) : assessment?.constituents;
    const expenseBps = profile.expense == null ? assessment?.expenseBps ?? null : convertWeight(profile.expense, feeUnits);
    apply({ constituents, expenseBps, source: "Alpha Vantage ETF profile", profileObservedAt: profile.observedAt });
    setProfile(undefined);
  }
  function review(work: () => void) {
    setError("");
    try { work(); } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not apply the constituent weights."); }
  }
  return <details>
    <summary>{assessment?.constituents?.length ? `${assessment.constituents.length} underlying holdings` : "Add underlying holdings"}</summary>
    {error && <ErrorNote message={error} />}
    {assessment?.profileObservedAt && <p>Profile retrieved {new Date(assessment.profileObservedAt).toLocaleDateString()}.</p>}
    <Field label="Constituent CSV with symbol and weight percent"><textarea disabled={!enabled} value={csv} maxLength={16000}
      placeholder={"symbol,weight_percent\nMSFT,7.25"} onChange={(event) => setCsv(event.target.value)} /></Field>
    <button type="button" className="btn-secondary" disabled={!enabled || !csv.trim()} onClick={() => review(useWeights)}>Import constituent weights</button>
    <button type="button" className="btn-quiet" disabled={!enabled || busy} onClick={async () => {
      setBusy(true); setError(""); setProfile(undefined);
      try {
        const url = scoped(session.householdId, `/planning-workspaces/fund-profile?holdingId=${encodeURIComponent(position.holdingId)}`, session.spaceId);
        setProfile(await api<Profile>(url, { cache: "no-store" }));
      } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not retrieve a profile."); }
      finally { setBusy(false); }
    }}>Retrieve ETF profile</button>
    {profile && enabled && <>
      <p>Check the units against the fund fact sheet. Reported expense ratio {profile.expense ?? "unavailable"}. First reported weights {profile.constituents.slice(0, 3).map((row) => `${row.symbol} ${row.weight}`).join(", ") || "unavailable"}.</p>
      <Field label="Provider constituent units"><select value={weightUnits} onChange={(event) => setWeightUnits(Number(event.target.value))}><option value={100}>Percent</option><option value={10000}>Fraction</option></select></Field>
      <Field label="Provider expense ratio units"><select value={feeUnits} onChange={(event) => setFeeUnits(Number(event.target.value))}><option value={100}>Percent</option><option value={10000}>Fraction</option></select></Field>
      <button type="button" className="btn-secondary" onClick={() => review(useProfile)}>Use reviewed ETF profile</button>
    </>}
    {assessment?.constituents?.length ? <button type="button" className="btn-quiet" onClick={() => apply({ constituents: undefined, profileObservedAt: undefined })}>Remove constituents</button> : null}
  </details>;
}
