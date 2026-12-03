import { useState } from "react";
import { Link } from "react-router-dom";
import type { RecurringSuggestion } from "@budgetcents/domain/finance-expansion";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useLoad } from "../ui.js";
import { AmountField } from "./PlanningWorkspace.js";

type Suggestion = RecurringSuggestion & { dismissed: boolean };
const cadences: Record<RecurringSuggestion["cadence"], string> = { weekly: "Weekly", biweekly: "Every two weeks", monthly: "Monthly", every_3_months: "Quarterly", annual: "Annual" };

export function RecurringSuggestions() {
  const s = useSession(), access = useAccess();
  const path = scoped(s.householdId, "/planning-workspaces/recurring", s.spaceId);
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [selection, setSelection] = useState<Suggestion>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const state = useLoad(async () => open ? ({ path, ...await api<{ spaceId: string; suggestions: Suggestion[] }>(path, { cache: "no-store" }) }) : undefined, [path, open, s.tick]);
  const data = state.data?.path === path ? state.data : undefined;

  async function action(task: () => Promise<unknown>, message: string) {
    setBusy(true); setError(""); setStatus("");
    try { await task(); setStatus(message); setSelection(undefined); s.bump(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Could not update the suggestion."); }
    finally { setBusy(false); }
  }

  return <details className="card" onToggle={(event) => { setOpen(event.currentTarget.open); if (!event.currentTarget.open) setSelection(undefined); }}>
    <summary>Find recurring charges in Activity</summary>
    <p>Review patterns from at least three posted charges on the same account. Check the biller’s actual next date and amount before scheduling it.</p>
    <label><input type="checkbox" checked={dismissed} onChange={(event) => setDismissed(event.target.checked)} /> Include dismissed suggestions</label>
    {state.loading && open && <p role="status">Checking transaction history…</p>}
    {state.error && <ErrorNote message={state.error} onRetry={s.bump} />}
    {data && <ul className="workspace-list">{data.suggestions.filter((item) => !item.dismissed || dismissed).map((item) => <li key={item.key}>
      <strong>{item.payee}</strong><span>{cadences[item.cadence]} · {item.nextDate} · <Money minor={item.amountMinor} /></span>
      <Link to={`/activity?ids=${encodeURIComponent(item.observations.map((row) => row.id).join(","))}`}>Review {item.observations.length} charges</Link>
      {!item.dismissed && access.canBudget && <button type="button" className="btn-secondary" disabled={busy || s.offline || !!s.user?.privacyMode} onClick={() => setSelection(item)}>Review schedule</button>}
      <button type="button" className="btn-quiet" disabled={busy || s.offline} onClick={() => action(() => api(path, { method: "POST", body: JSON.stringify({ key: item.key, dismissed: !item.dismissed }) }, { queue: false }), item.dismissed ? "Suggestion restored." : "Suggestion dismissed.")}>{item.dismissed ? "Restore" : "Dismiss"}</button>
    </li>)}</ul>}
    {data && !data.suggestions.some((item) => !item.dismissed || dismissed) && <Notice>No matching recurring charges need review.</Notice>}
    {selection && data && <form key={selection.key} className="card" onSubmit={(event) => {
      event.preventDefault(); const fields = new FormData(event.currentTarget);
      void action(() => api(scoped(s.householdId, "/schedules"), { method: "POST", body: JSON.stringify({
        spaceId: data.spaceId, name: fields.get("name"), payee: selection.payee.slice(0, 120), cadence: selection.cadence, nextDate: selection.nextDate, direction: "outflow", type: fields.get("type"),
        accountId: selection.accountId, amountMinor: selection.amountMinor,
      }) }, { queue: false }), "Recurring schedule added to Bills.");
    }}><fieldset disabled={busy}><legend>Review recurring schedule</legend>
      <div className="workspace-grid"><Field label="Name"><input name="name" defaultValue={selection.payee.slice(0, 120)} maxLength={120} required /></Field>
        <Field label="Type"><select name="type"><option value="bill">Bill</option><option value="subscription">Subscription</option></select></Field>
        <Field label="Cadence"><select value={selection.cadence} onChange={(event) => setSelection({ ...selection, cadence: event.target.value as Suggestion["cadence"] })}>{Object.entries(cadences).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
        <Field label="Next date"><input required type="date" value={selection.nextDate} onChange={(event) => setSelection({ ...selection, nextDate: event.target.value })} /></Field>
        <AmountField label="Expected amount" value={selection.amountMinor} onValue={(amount) => setSelection({ ...selection, amountMinor: amount ?? 0 })} /></div>
      <button className="btn" type="submit" disabled={selection.amountMinor <= 0 || !!s.user?.privacyMode}>Add bill schedule</button> <button type="button" className="btn-quiet" onClick={() => setSelection(undefined)}>Cancel</button>
    </fieldset></form>}
    {status && <p role="status">{status}</p>}{error && <ErrorNote message={error} />}
  </details>;
}
