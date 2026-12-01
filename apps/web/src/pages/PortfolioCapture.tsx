import { useState } from "react";
import { api } from "../api.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, useLoad } from "../ui.js";
import { AmountField } from "./PlanningWorkspace.js";

type History = {
  accounts: { id: string; name: string; currency: string }[];
  points: { date: string; currency: string; observed_at: string; market_minor: number; cash_minor: number; include_cash: boolean }[];
  settings: { include_cash: boolean; next_attempt_at: string; last_error: string | null } | null;
};

export function PortfolioCapture({ currency, apply }: { currency: string; apply: (points: { date: string; total: number; flow: number }[]) => void }) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Capture values from your investments</summary>
    {open && !session.offline && !session.user?.privacyMode && <CaptureEditor currency={currency} apply={apply} />}
    {open && (session.offline || session.user?.privacyMode) && <p>Connect online and show amounts to manage captured valuations.</p>}
  </details>;
}

function CaptureEditor({ currency, apply }: { currency: string; apply: (points: { date: string; total: number; flow: number }[]) => void }) {
  const session = useSession();
  const [selection, setSelection] = useState("");
  const [includeCash, setIncludeCash] = useState(false);
  const [flows, setFlows] = useState<Record<string, number>>({});
  const [chosen, setChosen] = useState<string[]>([]);
  const [tick, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
  return <div className="card">
    <p>Capture market value from quantities and saved quotes up to seven days old. Include cash only if the register tracks it separately from holdings. Review any deposits or withdrawals before adding observations to a comparison.</p>
    <Field label="Investment account"><select value={selection} disabled={busy} onChange={(event) => { setSelection(event.target.value); setChosen([]); setFlows({}); setError(""); }}>
      <option value="">Choose an account</option>{state.data?.accounts.filter((row) => row.currency === currency).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></Field>
    <label><input type="checkbox" checked={includeCash} disabled={busy} onChange={(event) => { setIncludeCash(event.target.checked); setChosen([]); setFlows({}); }} /> Include posted cash from this account</label>
    {(error || state.error || result?.settings?.last_error) && <ErrorNote message={error || state.error || result?.settings?.last_error || ""} />}
    <div className="row">
      <button type="button" className="btn-secondary" disabled={!selection || busy} onClick={() => void submit("POST")}>Capture today’s value</button>
      {result?.settings && <button type="button" className="btn-quiet" disabled={busy} onClick={() => void submit("PUT", false)}>Disable daily capture</button>}
      {(!result?.settings || result.settings.include_cash !== includeCash) && <button type="button" className="btn-secondary" disabled={!selection || busy || !result} onClick={() => void submit("PUT", true)}>
        {result?.settings ? "Update daily capture" : "Enable daily capture"}</button>}
      {selection && <button type="button" className="btn-quiet" disabled={busy} onClick={() => reload((value) => value + 1)}>Refresh history</button>}
    </div>
    {result?.settings && <p>Daily capture is enabled {result.settings.include_cash ? "with cash" : "for holdings only"}. Next check after {new Date(result.settings.next_attempt_at).toLocaleString()}.</p>}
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
