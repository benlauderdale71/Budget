import type { LotMethod, LotSale } from "@budgetcents/domain/lots";
import { useState } from "react";
import { api, downloadFile } from "../api.js";
import { minorToInput, parseAmount, todayISO } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { Field, Money, Notice, useFormError, useLoad } from "../ui.js";

type Lot = { id: string; holdingId: string; symbol: string; currency: string; quantityMicro: number; costBasisMinor: number | null; acquired: string; revision: number };
type Sale = { id: string; symbol: string; currency: string; soldOn: string; quantityMicro: number; proceedsMinor: number; basisMinor: number; gainMinor: number; sales?: Array<LotSale & { acquired: string }> };
type Adjustment = { sale_id: string; lot_id: string; revision: number; disallowed_minor: number; reference: string };
type Payload = { holdingId: string; quantityMicro: number; proceedsMinor: number; expectedRevision: number; soldOn: string; opId: string; method: LotMethod; lotIds?: string[] };
type Preview = { gainMinor: number; basisMinor: number; currency: string; sales: Array<LotSale & { acquired: string; holdingPeriod: string }> };

export function InvestmentLots() {
  const session = useSession(); const access = useAccess(); const form = useFormError();
  const [tick, setTick] = useState(0);
  const state = useLoad(() => api<{ lots: Lot[]; revisions: Record<string, number>; sales: Sale[]; taxAdjustments?: Adjustment[]; note: string }>(scoped(session.householdId, "/lots")), [session.householdId, session.tick, tick]);
  const [preview, setPreview] = useState<(Preview & { body: Payload }) | null>(null);
  const [holdingSelection, setHoldingSelection] = useState("");
  const [method, setMethod] = useState<LotMethod>("fifo");
  const [chosen, setChosen] = useState<string[]>([]);
  const [year, setYear] = useState(Number(todayISO().slice(0, 4)));
  const [busy, setBusy] = useState(false); const [note, setNote] = useState("");
  const holdings = [...new Map(state.data?.lots.map((l) => [l.holdingId, l.symbol]) ?? []).entries()];
  const selectedHolding = holdings.some(([id]) => id === holdingSelection) ? holdingSelection : holdings[0]?.[0] ?? "";
  const yearSales = state.data?.sales.filter((sale) => sale.soldOn.startsWith(`${year}-`)) ?? [];
  return <section className="card">
    <h2>Lots and realized gains</h2>
    <p>{state.data?.note}</p>
    {state.error && <Notice kind="bad">{state.error}</Notice>}
    <div className="table-scroll"><table><thead><tr><th>Holding</th><th>Acquired</th><th>Shares</th><th>Remaining basis</th><th>Change</th></tr></thead><tbody>{state.data?.lots.map((lot) => <tr key={lot.id}>
      <td>{lot.symbol}</td><td>{lot.acquired}</td><td>{lot.quantityMicro / 1_000_000}</td><td>{lot.costBasisMinor == null ? "Missing" : <Money minor={lot.costBasisMinor} currency={lot.currency} />}</td>
      <td><button className="btn-quiet" disabled={busy || session.offline || !access.canWrite} onClick={async () => {
        const raw = window.prompt("Enter this lot's total remaining cost basis. Leave blank to mark it missing.", lot.costBasisMinor == null ? "" : minorToInput(lot.costBasisMinor, lot.currency));
        if (raw == null) return;
        setBusy(true); form.setError("");
        try { await api(scoped(session.householdId, `/lots/${lot.id}`), { method: "PATCH", body: JSON.stringify({ expectedRevision: lot.revision, costBasisMinor: raw.trim() ? parseAmount(raw, lot.currency) : null }) }); setTick((n) => n + 1); setPreview(null); }
        catch (e) { form.setError(e instanceof Error ? e.message : "Basis could not be saved."); }
        finally { setBusy(false); }
      }}>Edit basis</button></td>
    </tr>)}</tbody></table></div>
    {holdings.length > 0 && <form onChange={() => { setPreview(null); setNote(""); }} onSubmit={(event) => form.run(event, async () => {
      if (busy || !state.data) return;
      if (!preview) {
        const data = new FormData(event.currentTarget); const holdingId = String(data.get("holdingId"));
        const shares = String(data.get("shares"));
        if (!/^\d+(\.\d{1,6})?$/.test(shares)) throw new Error("Use at most six decimal places for shares.");
        const [whole, fraction = ""] = shares.split(".");
        const quantityMicro = Number(BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0")));
        const lots = state.data.lots.filter((l) => l.holdingId === holdingId);
        const currency = lots[0].currency;
        const body: Payload = { holdingId, quantityMicro, proceedsMinor: parseAmount(String(data.get("proceeds")), currency), expectedRevision: state.data.revisions[holdingId], soldOn: String(data.get("soldOn")), opId: crypto.randomUUID(), method, lotIds: method === "specific" ? chosen : undefined };
        setBusy(true);
        try {
          const result = await api<Preview>(scoped(session.householdId, "/lots/preview"), { method: "POST", body: JSON.stringify(body) }, { queue: false });
          setPreview({ ...result, body });
        } finally { setBusy(false); }
      } else {
        setBusy(true);
        try { const saved = await api<{ note: string }>(scoped(session.householdId, "/lots/sell"), { method: "POST", body: JSON.stringify(preview.body) }); setNote(saved.note); setPreview(null); setTick((n) => n + 1); session.bump(); }
        finally { setBusy(false); }
      }
    })}>
      <fieldset disabled={busy}>
      <legend>Record a lot sale</legend>
      <Field label="Holding"><select name="holdingId" value={selectedHolding} onChange={(event) => { setHoldingSelection(event.target.value); setChosen([]); }}>{holdings.map(([id, symbol]) => <option key={id} value={id}>{symbol}</option>)}</select></Field>
      <Field label="Lot selection"><select value={method} onChange={(event) => setMethod(event.target.value as LotMethod)}><option value="fifo">Oldest first (FIFO)</option><option value="lifo">Newest first (LIFO)</option><option value="highest-basis">Highest basis per share first</option><option value="specific">Choose lots in order</option></select></Field>
      {method === "specific" && <div><p>Select lots in the order your broker used or will use.</p>{state.data?.lots.filter((lot) => lot.holdingId === selectedHolding).map((lot) => <label key={lot.id} className="micro-row"><input type="checkbox" checked={chosen.includes(lot.id)} onChange={(event) => setChosen(event.target.checked ? [...chosen, lot.id] : chosen.filter((id) => id !== lot.id))} /> {lot.acquired} · {lot.quantityMicro / 1_000_000} shares{chosen.includes(lot.id) ? ` · Priority ${chosen.indexOf(lot.id) + 1}` : ""}</label>)}</div>}
      <Field label="Shares sold"><input name="shares" required inputMode="decimal" /></Field>
      <Field label="Net proceeds after fees"><input name="proceeds" required inputMode="decimal" /></Field>
      <Field label="Sale date"><input name="soldOn" required type="date" defaultValue={todayISO()} /></Field>
      </fieldset>
      {preview && <><Notice>Selected basis <Money minor={preview.basisMinor} currency={preview.currency} /> · Realized gain <Money minor={preview.gainMinor} currency={preview.currency} />. Confirming reduces the holding and saves sale history. Record proceeds separately.</Notice>
        <ul className="workspace-list">{preview.sales.map((line) => <li key={line.lotId}>{line.acquired} · {line.quantityMicro / 1_000_000} shares · {line.holdingPeriod} · <Money minor={line.gainMinor} currency={preview.currency} /></li>)}</ul></>}
      <button className="btn" disabled={busy || session.offline || !access.canWrite || !!session.user?.privacyMode || (method === "specific" && !chosen.length)}>{preview ? "Confirm lot sale" : "Preview lot sale"}</button>
      {preview && <button type="button" className="btn-quiet" onClick={() => setPreview(null)}>Cancel preview</button>}
    </form>}
    {form.error && <Notice kind="bad">{form.error}</Notice>}{note && <Notice>{note}</Notice>}
    <h3>Saved sales</h3>
    <div className="row"><Field label="Sale year"><input type="number" min={1900} max={2200} value={year} onChange={(event) => setYear(Number(event.target.value))} /></Field>
      <button type="button" className="btn-secondary" disabled={!yearSales.length || busy || session.offline || !!session.user?.privacyMode} onClick={async () => {
        form.setError("");
        try { await downloadFile(scoped(session.householdId, `/lots/gains?year=${year}`), `realized-gains-${year}.csv`); }
        catch (error) { form.setError(error instanceof Error ? error.message : "Could not export realized gains."); }
      }}>Export gains CSV</button>
    </div>
    {!yearSales.length ? <p>No recorded sales in this year.</p> : <div className="table-scroll"><table><thead><tr><th>Sold</th><th>Holding</th><th>Shares</th><th>Proceeds</th><th>Basis</th><th>Realized gain</th></tr></thead><tbody>{yearSales.map((sale) => <tr key={sale.id}><td>{sale.soldOn}</td><td>{sale.symbol}</td><td>{sale.quantityMicro / 1_000_000}</td><td><Money minor={sale.proceedsMinor} currency={sale.currency} /></td><td><Money minor={sale.basisMinor} currency={sale.currency} /></td><td><Money minor={sale.gainMinor} currency={sale.currency} /></td></tr>)}</tbody></table></div>}
    <details><summary>Wash-sale review and broker adjustments</summary>
      <p>Review loss lots and look for one matching replacement purchase. For other cases, record the disallowed loss shown on your broker's statement.</p>
      {yearSales.flatMap((sale) => (sale.sales ?? []).filter((line) => line.gainMinor < 0).map((line) => {
        const prior = state.data?.taxAdjustments?.find((row) => row.sale_id === sale.id && row.lot_id === line.lotId);
        return <div key={`${sale.id}:${line.lotId}:${prior?.revision ?? 0}`}>
        <form onSubmit={(event) => form.run(event, async () => {
          const fields = new FormData(event.currentTarget);
          setBusy(true);
          try {
            await api(scoped(session.householdId, `/lots/sales/${sale.id}/tax-adjustment`), { method: "POST", body: JSON.stringify({
              lotId: line.lotId, expectedRevision: prior?.revision ?? 0, disallowedMinor: parseAmount(String(fields.get("amount")), sale.currency), reference: fields.get("reference"),
            }) }, { queue: false });
            setTick((value) => value + 1); setNote("Broker adjustment recorded.");
          } finally { setBusy(false); }
        })}>
          <p>{sale.symbol} · Sold {sale.soldOn} · Lot acquired {line.acquired} · Loss <Money minor={line.gainMinor} currency={sale.currency} /></p>
          <Field label="Disallowed loss amount (zero clears the adjustment)"><input name="amount" inputMode="decimal" defaultValue={minorToInput(prior?.disallowed_minor ?? 0, sale.currency)} required /></Field>
          <Field label="Broker tax statement reference"><input name="reference" maxLength={240} defaultValue={prior?.reference ?? ""} required /></Field>
          <button className="btn-secondary" disabled={busy || session.offline || !access.canWrite || !!session.user?.privacyMode}>Save broker adjustment</button>
        </form>
        {!session.user?.privacyMode && !session.offline && <WashSaleReview sale={sale} line={line} disabled={busy || !access.canWrite}
          saved={() => { setTick((value) => value + 1); setNote("Replacement basis and the realized loss were updated."); session.bump(); }} />}
        </div>;
      }))}
    </details>
  </section>;
}

function WashSaleReview({ sale, line, disabled, saved }: { sale: Sale; line: LotSale; disabled: boolean; saved: () => void }) {
  const session = useSession(), form = useFormError();
  const [busy, setBusy] = useState(false);
  const [reference, setReference] = useState("");
  const [verified, verify] = useState(false);
  type Preview = { active: string | null; alreadyReported: boolean; signature: string;
    candidates: { id: string; acquired: string; basisBefore: number; basis: number; taxPeriodStart: string }[] };
  const [preview, setPreview] = useState<Preview>();
  const candidate = preview?.candidates[0];
  const path = scoped(session.householdId, `/lots/sales/${sale.id}/wash`);
  async function run(action: "preview" | "apply" | "reverse") {
    setBusy(true); form.setError("");
    try {
      const result = await api<Preview>(path, { method: "POST", body: JSON.stringify({
        lotId: line.lotId, action, signature: preview?.signature, reference: reference.trim() || undefined, replacement: candidate?.id,
      }), cache: "no-store" }, { queue: false });
      if (action === "preview") { setPreview(result); verify(false); }
      else { setPreview(undefined); saved(); }
    } catch (caught) { form.setError(caught instanceof Error ? caught.message : "Could not update the wash-sale match."); }
    finally { setBusy(false); }
  }
  return <div className="card">
    {form.error && <Notice kind="bad">{form.error}</Notice>}
    <button type="button" className="btn-quiet" disabled={busy} onClick={() => void run("preview")}>Find matching replacement lot</button>
    {preview && (preview.active || candidate ? <>
      {preview.active ? <p>A replacement adjustment is attached to this sale.</p> : <p>Replacement acquired {candidate?.acquired}. Basis changes from{" "}
        <Money minor={candidate!.basisBefore} currency={sale.currency} /> to <Money minor={candidate!.basis} currency={sale.currency} />.
        Holding period starts {candidate?.taxPeriodStart} for tax reporting.</p>}
      <Field label={preview.active ? "Correction reference" : "Broker statement reference"}><input maxLength={240} value={reference}
        onChange={(event) => setReference(event.target.value)} /></Field>
      {!preview.active && <label><input type="checkbox" checked={verified} onChange={(event) => verify(event.target.checked)} /> I verified this full-loss replacement with the broker and reviewed other related purchases.</label>}
      <p><button type="button" className="btn-secondary" disabled={disabled || busy || !reference.trim() || (!preview.active && !verified)}
        onClick={() => void run(preview.active ? "reverse" : "apply")}>{preview.active ? "Reverse matching adjustment" : "Apply to replacement basis"}</button></p>
    </> : <p>{preview.alreadyReported ? "A broker-reported adjustment is already saved for this lot." :
      "No single same-quantity purchase was found after the sale within the 30-day window for this holding."}</p>)}
  </div>;
}
