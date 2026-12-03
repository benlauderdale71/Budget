import { useState } from "react";
import { Field, Money } from "../ui.js";
import { todayISO } from "../format.js";
import { privateLedgerEntries, type LedgerEntry, type PrivateLedger } from "../private-ledger.js";
import { AmountField } from "./PlanningWorkspace.js";

export function PrivateLedgerEditor({ ledger, busy, canEdit, update, shared = false }: {
  ledger: PrivateLedger;
  busy: boolean;
  canEdit: boolean;
  shared?: boolean;
  update: (id: string, entry: LedgerEntry | null) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<LedgerEntry>();
  const [removing, setRemoving] = useState("");
  const [amount, setAmount] = useState<number | null>(null);
  const entries = privateLedgerEntries(ledger);
  const ordinal = new Map(ledger.accounts.map((account) => [account.id, account]));
  function open(entry: LedgerEntry) {
    setRemoving("");
    setDraft(entry);
    setAmount(Math.abs(entry.amountMinor) || null);
  }
  function start() {
    open({ id: crypto.randomUUID(), date: todayISO(), payee: "", amountMinor: 0, currency: ledger.currency,
      accountId: null, counterAccountId: null, type: "expense", bankStatus: "private" });
  }
  return <>
    {canEdit && <button type="button" className="btn-secondary" disabled={busy || !!draft} onClick={start}>
      {shared ? "Add shared transaction" : "Add private transaction"}
    </button>}
    {draft && <form onSubmit={async (event) => {
      event.preventDefault();
      if (amount) {
        const outflow=draft.bankStatus==="private"?draft.type==="expense":draft.amountMinor<0;
        if(await update(draft.id,{...draft,payee:draft.payee.trim(),amountMinor:outflow?-amount:amount})) setDraft(undefined);
      }
    }}>
      <fieldset disabled={busy || !canEdit}>
        <legend>{shared ? "Shared transaction" : "Private transaction"}</legend>
        <div className="workspace-grid">
          <Field label="Date"><input type="date" required value={draft.date} onChange={(event) => setDraft({ ...draft, date: event.target.value })}/></Field>
          <Field label="Payee"><input required maxLength={200} value={draft.payee} onChange={(event) => setDraft({ ...draft, payee: event.target.value })}/></Field>
          <AmountField label="Amount" currency={draft.currency} value={amount} onValue={setAmount}/>
          {draft.bankStatus === "private" && <>
            <Field label="Type"><select value={draft.type} onChange={(event) => setDraft({ ...draft, type: event.target.value })}>
              <option value="expense">Expense</option><option value="income">Income</option>
            </select></Field>
            {ledger.accounts.length>0&&<Field label="Account"><select value={draft.accountId ?? ""} onChange={(event) => {
              const account = ordinal.get(event.target.value);
              if ((account?.currency ?? ledger.currency) !== draft.currency) setAmount(null);
              setDraft({ ...draft, accountId: account?.id ?? null, currency: account?.currency ?? ledger.currency });
            }}>
              <option value="">Unassigned</option>
              {ledger.accounts.map((account) => <option key={account.id} value={account.id}>{account.name} ({account.currency})</option>)}
            </select></Field>}
          </>}
        </div>
        <button type="submit" className="btn-secondary" disabled={!amount || !draft.payee.trim()}>Save encrypted edit</button>{" "}
        <button type="button" className="btn-quiet" onClick={() => setDraft(undefined)}>Cancel</button>
      </fieldset>
    </form>}
    <details><summary>Ledger entries ({entries.length})</summary><ul className="workspace-list">{entries.map((entry) => <li key={entry.id}>
      <strong>{entry.payee || entry.type}</strong>
      <span>{entry.date} · {entry.type} · {[ordinal.get(entry.accountId ?? "")?.name, ordinal.get(entry.counterAccountId ?? "")?.name].filter(Boolean).join(" → ") || "Unassigned"}</span>
      <Money minor={entry.amountMinor} currency={entry.currency}/>
      {canEdit && <div className="row">
        <button type="button" className="btn-quiet" disabled={busy || !!draft} onClick={() => open(entry)}>Edit</button>
        <button type="button" className="btn-quiet" disabled={busy || !!draft} onClick={() => setRemoving(entry.id)}>Remove</button>
        {removing === entry.id && <><button type="button" className="btn-secondary" disabled={busy} onClick={async () => {
          if (await update(entry.id, null)) setRemoving("");
        }}>Confirm removal</button><button type="button" className="btn-quiet" onClick={() => setRemoving("")}>Cancel</button></>}
      </div>}
    </li>)}</ul></details>
  </>;
}
