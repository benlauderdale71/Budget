import { useState } from "react";
import { api } from "../api.js";
import type { AssetEstimate, PhysicalAsset } from "../asset-tools.js";
import { formatMoney } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";

type Input = { kind: "property"; address: string } | { kind: "vehicle"; vin: string; zip: string; miles: number; dealer: "franchise" | "independent" };
type Observation = { id: string; observedAt: string; current: boolean; amountMinor: number; lowMinor: number | null; highMinor: number | null; source: "RentCast" | "MarketCheck" };
type Status = { kind: Input["kind"] | null; configured: Record<Input["kind"], boolean>;
  schedule: { input: Input; active: boolean; days: number; next: string; lastError: string | null } | null; observations: Observation[] };

export function ScheduledAssetValues({ asset, onEstimate }: { asset: PhysicalAsset; onEstimate: (estimate: AssetEstimate) => void }) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  return <details className="card" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Scheduled provider estimates</summary>
    {open && !session.offline && !session.user?.privacyMode && <Schedule asset={asset} onEstimate={onEstimate} />}
    {open && (session.offline || session.user?.privacyMode) && <p>Connect online and show amounts to manage scheduled estimates.</p>}
  </details>;
}

function Schedule({ asset, onEstimate }: { asset: PhysicalAsset; onEstimate: (estimate: AssetEstimate) => void }) {
  const session = useSession();
  const access = useAccess();
  const url = scoped(session.householdId, `/asset-valuation-schedule/${asset.id}`);
  const [tick, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const form = useFormError();
  const state = useLoad(() => api<Status>(url, { cache: "no-store" }), [url, asset.version, tick]);
  const data = state.data;
  const schedule = data?.schedule;
  const saved = schedule?.input;
  const provider = data?.kind === "property" ? "RentCast" : "MarketCheck";
  async function setSchedule(body: unknown) {
    setBusy(true); form.setError(""); setNotice("");
    try {
      await api(url, { method: "PUT", body: JSON.stringify(body) }, { queue: false });
      setNotice("Valuation schedule updated."); reload((value) => value + 1);
    } catch (error) { form.setError(error instanceof Error ? error.message : "Could not change the schedule."); }
    finally { setBusy(false); }
  }
  return <>
    {(form.error || state.error || schedule?.lastError) && <ErrorNote message={form.error || state.error || schedule?.lastError || ""} />}
    {notice && <Notice>{notice}</Notice>}
    {data && !data.kind && <p>Scheduled estimates support one active U.S. property or vehicle per record in a USD household.</p>}
    {data?.kind && access.canWrite && <>
      {!data.configured[data.kind] && <Notice>Provider needed. {provider} credentials and a compatible plan are required for refreshes.</Notice>}
      <form key={tick} onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const input = data.kind === "property" ? { kind: data.kind, address: values.get("address") } :
          { kind: "vehicle", vin: values.get("vin"), zip: values.get("zip"), miles: Number(values.get("miles")), dealer: values.get("dealer") };
        void setSchedule({ enabled: true, days: Number(values.get("days")), input, consent: values.get("consent") === "on" });
      }}>
        <div className="workspace-grid">
          {data.kind === "property" ? <Field label="U.S. street address, city, state and ZIP"><input name="address" required minLength={12} maxLength={250}
            defaultValue={saved?.kind === "property" ? saved.address : ""} /></Field> : <>
            <Field label="Vehicle VIN"><input name="vin" required minLength={17} maxLength={17} defaultValue={saved?.kind === "vehicle" ? saved.vin : asset.serialNumber} /></Field>
            <Field label="Market ZIP code"><input name="zip" required pattern="[0-9]{5}" maxLength={5} defaultValue={saved?.kind === "vehicle" ? saved.zip : ""} /></Field>
            <Field label="Current odometer miles"><input type="number" name="miles" min={0} max={2000000} required defaultValue={saved?.kind === "vehicle" ? saved.miles : ""} /></Field>
            <Field label="Dealer market"><select name="dealer" defaultValue={saved?.kind === "vehicle" ? saved.dealer : "independent"}>
              <option value="independent">Independent dealer</option><option value="franchise">Franchise dealer</option></select></Field>
          </>}
          <Field label="Refresh interval"><select name="days" defaultValue={schedule?.days ?? 30}><option value="7">Every 7 days</option>
            <option value="30">Every 30 days</option><option value="90">Every 90 days</option></select></Field>
        </div>
        <label><input type="checkbox" name="consent" required /> Send these details to {provider} for scheduled estimates.</label>
        <p><button className="btn-secondary" disabled={busy}>{schedule?.active ? "Update valuation schedule" : "Enable scheduled estimates"}</button></p>
      </form>
    </>}
    {schedule?.active && <div className="row">
      <p>Next attempt after {new Date(schedule.next).toLocaleString()}.</p>
      {access.canWrite && <button className="btn-quiet" type="button" disabled={busy} onClick={() => void setSchedule({ enabled: false })}>Stop scheduled estimates</button>}
    </div>}
    <button className="btn-quiet" type="button" disabled={busy} onClick={() => reload((value) => value + 1)}>Refresh provider status</button>
    {Boolean(data?.observations.length) && <ul className="workspace-list">{data?.observations.map((row) => <li key={row.id}>
      <span>{new Date(row.observedAt).toLocaleDateString()} · {row.source} · <Money minor={row.amountMinor} currency="USD" />{row.current ? "" : " · Earlier schedule"}</span>
      {row.lowMinor != null && row.highMinor != null && <span>Provider range <Money minor={row.lowMinor} currency="USD" /> to <Money minor={row.highMinor} currency="USD" /></span>}
      {access.canWrite && row.current && data.kind && <button className="btn-secondary" type="button" onClick={() => {
        const range = row.lowMinor != null && row.highMinor != null ? ` Provider range ${formatMoney(row.lowMinor, "USD")} to ${formatMoney(row.highMinor, "USD")}.` : "";
        onEstimate({ amountMinor: row.amountMinor, asOf: row.observedAt.slice(0, 10), sourceName: row.source, sourceUrl: "", sourceType: "price_guide",
          notes: `Scheduled provider estimate retrieved ${row.observedAt.slice(0, 10)}.${range}` });
        setNotice("Estimate selected. Use Save researched estimate to add it to the asset’s value history.");
      }}>Review for saved estimate</button>}
    </li>)}</ul>}
  </>;
}
