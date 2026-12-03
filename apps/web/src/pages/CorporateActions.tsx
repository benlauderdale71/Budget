import { useState } from "react";
import { api } from "../api.js";
import { formatMoney, parseAmount, todayISO } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, useFormError, useLoad } from "../ui.js";

type Holding = { id: string; symbol: string; currency: string; quantity: string; lots: { id: string; acquired: string; quantity: string }[] };
type Event = { id: string; holding_id: string; symbol: string; kind: "split" | "dividend"; effective_date: string;
  statement_reference: string; currency: string; cashMinor?: number; disposedBasisMinor: number; reversed_at: string | null };
type Preview = { signature: string; before: string; after: string; remainingBasis: number | null; currency: string; cashMinor?: number; disposedBasisMinor: number };

export function CorporateActions() {
  const session = useSession();
  const access = useAccess();
  const url = scoped(session.householdId, "/corporate-actions", session.spaceId);
  const state = useLoad(() => api<{ holdings: Holding[]; cash: { id: string; currency: string; date: string; payee: string; amountMinor: number }[]; history: Event[] }>(url, { cache: "no-store" }), [url, session.tick]);
  const form = useFormError();
  const [selected, setSelected] = useState("");
  const [kind, setKind] = useState<"split" | "dividend">("split");
  const [cashId, setCashId] = useState("");
  const [preview, setPreview] = useState<{ details: Preview; body: Record<string, unknown> }>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [reverse, setReverse] = useState("");
  const holding = state.data?.holdings.find((row) => row.id === selected);
  const disabled = busy || session.offline || !access.canWrite || Boolean(session.user?.privacyMode);

  return <section className="card">
    <h2>Dividends and corporate actions</h2>
    <p>Record a stock split or cash dividend from a broker statement. Link a posted deposit for a dividend or for cash received instead of fractional shares.</p>
    {state.error && <ErrorNote message={state.error} onRetry={session.bump} />}
    {form.error && <ErrorNote message={form.error} />}
    {notice && <Notice>{notice}</Notice>}
    <form onChange={() => { setPreview(undefined); setNotice(""); }} onSubmit={(event) => form.run(event, async () => {
      if (!holding || disabled) return;
      const element = event.currentTarget;
      const data = new FormData(element);
      setBusy(true);
      try {
        if (preview) {
          await api(url, { method: "POST", body: JSON.stringify({ ...preview.body, signature: preview.details.signature }) }, { queue: false });
          setPreview(undefined); setNotice("Corporate action recorded."); element.reset(); setCashId(""); session.bump();
          return;
        }
        const cashLots = kind === "split" && cashId ? holding.lots.flatMap((lot) => {
          const retained = String(data.get(`retained-${lot.id}`) ?? "").trim();
          const basis = String(data.get(`basis-${lot.id}`) ?? "").trim();
          if (!retained && !basis) return [];
          if (!retained || !basis) throw new Error("Enter both retained shares and disposed basis for each adjusted lot.");
          return [{ id: lot.id, retained, disposedBasis: parseAmount(basis, holding.currency) }];
        }) : [];
        const body = { holdingId: selected, kind, reference: data.get("reference"), date: data.get("date"),
          ratioNew: kind === "split" ? Number(data.get("ratioNew")) : undefined, ratioOld: kind === "split" ? Number(data.get("ratioOld")) : undefined,
          cashId: cashId || undefined, cashLots };
        const details = await api<Preview>(url, { method: "POST", body: JSON.stringify(body) }, { queue: false });
        setPreview({ body, details });
      } finally { setBusy(false); }
    })}>
      <fieldset disabled={busy}>
        <div className="workspace-grid">
          <Field label="Holding"><select value={selected} required onChange={(event) => { setSelected(event.target.value); setCashId(""); }}>
            <option value="">Choose a holding</option>{state.data?.holdings.map((row) => <option key={row.id} value={row.id}>{row.symbol} · {row.quantity} shares</option>)}
          </select></Field>
          <Field label="Event"><select value={kind} onChange={(event) => { setKind(event.target.value === "dividend" ? "dividend" : "split"); setCashId(""); }}>
            <option value="split">Stock split or reverse split</option><option value="dividend">Cash dividend</option>
          </select></Field>
          <Field label="Broker statement reference"><input name="reference" maxLength={150} required /></Field>
          <Field label="Effective date"><input type="date" name="date" defaultValue={todayISO()} max={todayISO()} required /></Field>
          {kind === "split" && <><Field label="New shares in ratio"><input type="number" name="ratioNew" min="1" max="10000" step="1" required /></Field>
            <Field label="Old shares in ratio"><input type="number" name="ratioOld" min="1" max="10000" step="1" required /></Field></>}
          <Field label={kind === "split" ? "Cash-in-lieu deposit, if applicable" : "Dividend deposit"}>
            <select value={cashId} onChange={(event) => setCashId(event.target.value)} required={kind === "dividend"}>
              <option value="">{kind === "split" ? "No cash deposit" : "Choose a posted deposit"}</option>
              {state.data?.cash.filter((row) => row.currency === holding?.currency).map((row) => <option key={row.id} value={row.id}>{row.date} · {row.payee} · {session.user?.privacyMode ? "Hidden" : formatMoney(row.amountMinor, row.currency)}</option>)}
            </select>
          </Field>
        </div>
        {kind === "split" && cashId && holding && <><p>Enter changes only for lots from which the broker sold a fraction. Use the broker’s allocated basis for the fractional sale.</p>
          {holding.lots.map((lot) => <div className="workspace-grid" key={lot.id}>
            <Field label={`Shares retained from ${lot.acquired} lot (${Number(lot.quantity) / 1_000_000} shares before split)`}><input name={`retained-${lot.id}`} inputMode="decimal" /></Field>
            <Field label={`Basis of the fraction sold from the ${lot.acquired} lot`}><input name={`basis-${lot.id}`} inputMode="decimal" /></Field>
          </div>)}</>}
      </fieldset>
      {preview && <Notice>{preview.details.before} shares before · {preview.details.after} after.
        {preview.details.remainingBasis != null && <> Remaining basis <Money minor={preview.details.remainingBasis} currency={preview.details.currency} />.</>}
        {preview.details.cashMinor != null && <> Linked deposit <Money minor={preview.details.cashMinor} currency={preview.details.currency} />.</>}
        {kind === "split" && preview.details.cashMinor != null && <> Fractional sale proceeds less allocated basis <Money minor={preview.details.cashMinor - preview.details.disposedBasisMinor} currency={preview.details.currency} />.</>}
      </Notice>}
      <button className="btn" disabled={!holding || disabled}>{preview ? "Confirm action" : "Preview action"}</button>
    </form>
    {Boolean(state.data?.history.length) && <h3>Action history</h3>}
    <ul className="workspace-list">{state.data?.history.map((row) => <li key={row.id}>
      <span>{row.effective_date} · {row.symbol} · {row.kind} · {row.statement_reference}{row.reversed_at ? " · Reversed" : ""}</span>
      {row.cashMinor != null && <span>Linked cash <Money minor={row.cashMinor} currency={row.currency} /></span>}
      {row.kind === "split" && row.cashMinor != null && <span>Fractional sale proceeds less allocated basis <Money minor={row.cashMinor - row.disposedBasisMinor} currency={row.currency} /></span>}
      {!row.reversed_at && <button type="button" className="btn-quiet" disabled={disabled} onClick={() => setReverse(reverse === row.id ? "" : row.id)}>Reverse action</button>}
      {reverse === row.id && <button type="button" className="btn-secondary" disabled={disabled} onClick={async () => {
        setBusy(true); form.setError("");
        try {
          await api(scoped(session.householdId, `/corporate-actions/${row.id}/reverse`, session.spaceId), { method: "POST" }, { queue: false });
          setReverse(""); setNotice("Corporate action reversed. Review any separately recorded deposit."); session.bump();
        } catch (error) { form.setError(error instanceof Error ? error.message : "Could not reverse this action."); }
        finally { setBusy(false); }
      }}>Confirm reversal without changing cash</button>}
    </li>)}</ul>
  </section>;
}
