import { useState } from "react";
import { Field, Money } from "../ui.js";
import { todayISO } from "../format.js";
import { ledgerAccounts, ledgerBudgetRecords, privateLedgerEntries, type LedgerEntry, type PrivateLedger } from "../private-ledger.js";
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
  const accounts=ledgerAccounts(ledger);
  const categories=ledgerBudgetRecords(ledger).filter(item=>item.kind==="category");
  const ordinal = new Map(accounts.map((account) => [account.id, account]));
  function open(entry: LedgerEntry) {
    setRemoving("");
    setDraft(shared&&entry.bankStatus==="private"&&entry.type==="opening"?{...entry,type:entry.amountMinor<0?"opening-out":"opening-in"}:entry);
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
        const outflow=draft.bankStatus==="private"?["expense","transfer","opening-out"].includes(draft.type):draft.amountMinor<0;
        const type=draft.type.startsWith("opening-")?"opening":draft.type;
        if(await update(draft.id,{...draft,type,payee:draft.payee.trim(),amountMinor:outflow?-amount:amount})) setDraft(undefined);
      }
    }}>
      <fieldset disabled={busy || !canEdit}>
        <legend>{shared ? "Shared transaction" : "Private transaction"}</legend>
        <div className="workspace-grid">
          <Field label="Date"><input type="date" required value={draft.date} onChange={(event) => setDraft({ ...draft, date: event.target.value })}/></Field>
          <Field label="Payee"><input required maxLength={200} value={draft.payee} onChange={(event) => setDraft({ ...draft, payee: event.target.value })}/></Field>
          <fieldset disabled={!!draft.splits?.length}>
            <AmountField label="Amount" currency={draft.currency} value={amount} onValue={setAmount}/>
          </fieldset>
          {!!draft.splits?.length&&<div>
            <ul>{draft.splits.map((split,index)=><li key={index}>
              {categories.find(item=>item.id===split.categoryId)?.name??"Unassigned"} · {split.role}{" "}
              <Money minor={split.amountMinor} currency={draft.currency}/>
            </li>)}</ul>
            <button type="button" className="btn-quiet" onClick={()=>setDraft({...draft,splits:undefined})}>Replace split allocation</button>
          </div>}
          {draft.bankStatus === "private" && <>
            <Field label="Type"><select value={draft.type} onChange={(event) => setDraft({ ...draft, type: event.target.value,
              categoryId:undefined,counterAccountId:null })}>
              <option value="expense">Expense</option><option value="income">Income</option>
              {shared&&<><option value="transfer">Transfer to another account</option><option value="opening-in">Positive opening balance</option>
                <option value="opening-out">Negative opening balance</option></>}
            </select></Field>
            {accounts.length>0&&<Field label="Account"><select required={shared} value={draft.accountId ?? ""} onChange={(event) => {
              const account = ordinal.get(event.target.value);
              if ((account?.currency ?? ledger.currency) !== draft.currency) setAmount(null);
              setDraft({ ...draft, accountId: account?.id ?? null, currency: account?.currency ?? ledger.currency,
                categoryId:undefined,counterAccountId:null });
            }}>
              <option value="">{shared?"Choose an account":"Unassigned"}</option>
              {accounts.map((account) => <option key={account.id} value={account.id}>{account.name} ({account.currency})</option>)}
            </select></Field>}
          </>}
          {shared&&draft.bankStatus==="private"&&draft.type==="transfer"&&<Field label="Transfer to"><select required
            value={draft.counterAccountId??""} onChange={event=>setDraft({...draft,counterAccountId:event.target.value||null})}>
            <option value="">Choose an account</option>
            {accounts.filter(account=>account.id!==draft.accountId&&account.currency===draft.currency)
              .map(account=><option key={account.id} value={account.id}>{account.name}</option>)}
          </select></Field>}
          {shared&&!draft.splits?.length&&draft.currency===ledger.currency&&categories.length>0&&["expense","income"].includes(draft.type)&&
            <Field label="Envelope"><select value={draft.categoryId??""}
              onChange={event=>setDraft({...draft,categoryId:event.target.value||undefined})}>
              <option value="">Unassigned</option>
              {categories.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select></Field>}
        </div>
        <button type="submit" className="btn-secondary" disabled={!amount || !draft.payee.trim() ||
          (shared&&draft.bankStatus==="private"&&(!draft.accountId||(draft.type==="transfer"&&!draft.counterAccountId)))}>Save encrypted edit</button>{" "}
        <button type="button" className="btn-quiet" onClick={() => setDraft(undefined)}>Cancel</button>
      </fieldset>
    </form>}
    <details><summary>Ledger entries ({entries.length})</summary><ul className="workspace-list">{entries.map((entry) => <li key={entry.id}>
      <strong>{entry.payee || entry.type}</strong>
      <span>{entry.date} · {entry.type} · {[ordinal.get(entry.accountId ?? "")?.name, ordinal.get(entry.counterAccountId ?? "")?.name].filter(Boolean).join(" → ") || "Unassigned"}</span>
      <Money minor={entry.amountMinor} currency={entry.currency}/>
      {(entry.notes||entry.tags?.length)?<details><summary>Notes and tags</summary>
        {entry.notes&&<p>{entry.notes}</p>}
        {entry.tags?.length?<p>{entry.tags.join(", ")}</p>:null}
      </details>:null}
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
