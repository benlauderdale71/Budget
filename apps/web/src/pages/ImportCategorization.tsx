import { useState } from "react";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import type { Dashboard } from "../types.js";
import { Field, Modal, Money, Notice } from "../ui.js";

type Preview = {
  impacts:{currency:string;from:string|null;to:string;totalMinor:number;count:number}[];
  considered: number;
  newCategories: { id: string; name: string }[];
  samples: { id: string; date: string; payee: string; priorBucket: string | null; bucketId: string; basis: string }[];
  unreviewed: number;
  eligible: number;
  remaining: number;
  proposed: number;
  applied: number;
  token: string;
  groups: { bucketId: string; basis: string; count: number }[];
};

export function ImportCategorization({ buckets, accounts, initialAccountId, onClose }: {
  buckets: Dashboard["buckets"];
  accounts: Dashboard["accounts"];
  initialAccountId: string;
  onClose: () => void;
}) {
  const session = useSession();
  const { canBudget } = useAccess();
  const [suggestCategories, setSuggestCategories] = useState(false);
  const [year, setYear] = useState("");
  const [accountId, setAccountId] = useState(accounts.some(account => account.id === initialAccountId) ? initialAccountId : "");
  const [revisit, setRevisit] = useState(false);
  const eligible = buckets.filter(bucket => !bucket.archived && !bucket.hidden && !bucket.systemRole);
  const [expenseFallback, setExpenseFallback] = useState("");
  const [incomeFallback, setIncomeFallback] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [saved, setSaved] = useState<Preview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function run(confirm?: string) {
    setBusy(true);
    setError("");
    try {
      const result = await api<Preview>(scoped(session.householdId, "/transactions/categorization", session.spaceId), {
        method: "POST",
        body: JSON.stringify({
          year: year ? Number(year) : undefined, accountId: accountId || undefined, includeManual: true, revisit,
          suggestCategories: canBudget && suggestCategories,
          expenseFallback: expenseFallback || undefined, incomeFallback: incomeFallback || undefined, confirm,
        }),
      }, { queue: false });
      if (confirm) {
        setPreview(undefined);
        setSaved(result);
        session.bump();
      } else {
        setSaved(undefined);
        setPreview(result);
      }
    } catch (err) {
      setPreview(undefined);
      setError(err instanceof Error ? err.message : "Could not categorize transactions.");
    } finally {
      setBusy(false);
    }
  }

  function change<T>(setValue: (value: T) => void, value: T) {
    setValue(value);
    setPreview(undefined);
    setSaved(undefined);
  }

  const bucketName = (id: string | null) => buckets.find(bucket => bucket.id === id)?.name
    ?? preview?.newCategories.find(category => category.id === id)?.name ?? "Uncategorized";
  return <Modal title="Categorize transactions" onClose={onClose}>
    <p>Suggest categories using merchant names, bank details, and categories you’ve already confirmed. Applied estimates stay marked for review.</p>
    <form onSubmit={event => { event.preventDefault(); void run(); }}>
      <Field label="Account">
        <select value={accountId} disabled={busy} onChange={event => change(setAccountId, event.target.value)}>
          <option value="">All accounts in this budget</option>
          {accounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
        </select>
      </Field>
      <Field label="Year (optional)"><input type="number" min="1900" max="9998" step="1" placeholder="All years" value={year} disabled={busy} onChange={event => change(setYear, event.target.value)} /></Field>
      <label className="row">
        <input type="checkbox" checked={revisit} disabled={busy} onChange={event => change(setRevisit, event.target.checked)} />
        Recheck earlier estimates
      </label>
      {canBudget ? <label className="row">
        <input type="checkbox" checked={suggestCategories} disabled={busy} onChange={event => change(setSuggestCategories, event.target.checked)} />
        Suggest new categories when none fit
      </label> : null}
      {([
        ["expense", expenseFallback, setExpenseFallback],
        ["income", incomeFallback, setIncomeFallback],
      ] as const).map(([kind, value, setValue]) => <Field label={kind === "expense" ? "Fallback for unclear expenses" : "Fallback for unclear income"} key={kind}>
        <select value={value} disabled={busy} onChange={event => change(setValue, event.target.value)}>
          <option value="">Leave uncategorized</option>
          {eligible.filter(bucket => bucket.kind === kind).map(bucket => <option key={bucket.id} value={bucket.id}>{bucket.name}</option>)}
        </select>
      </Field>)}
      <button className="btn" type="submit" disabled={busy || session.offline}>Preview estimates</button>
    </form>
    {session.offline ? <p>Reconnect to preview or apply estimates.</p> : null}
    {error ? <Notice kind="bad">{error}</Notice> : null}
    {preview ? <>
      <p>{preview.considered} transactions checked · {preview.unreviewed} need review · {preview.eligible} eligible for an estimate.</p>
      <p>{preview.proposed} estimates ready. {preview.remaining} eligible records have no suggested category.</p>
      {preview.newCategories.length > 0 && <p>Applying will create {preview.newCategories.map(category => category.name).join(", ")}.</p>}
      {preview.groups.length ? <ul>{preview.groups.map(group => <li key={JSON.stringify([group.bucketId, group.basis])}>
        {bucketName(group.bucketId)} · {group.count} · {group.basis}
      </li>)}</ul> : null}
      {preview.impacts.map(impact => <p key={JSON.stringify([impact.currency, impact.from, impact.to])}>
        {bucketName(impact.from)} → {bucketName(impact.to)} · <Money currency={impact.currency} minor={impact.totalMinor} /> across {impact.count} transactions
      </p>)}
      {preview.samples.length > 0 && <details>
        <summary>{preview.samples.length === preview.proposed ? "Review suggested transactions" : `Review the ${preview.samples.length} newest suggestions`}</summary>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Date</th><th>Payee</th><th>Current</th><th>Suggested</th><th>Matched by</th></tr></thead>
            <tbody>{preview.samples.map(row => <tr key={row.id}>
              <td>{row.date}</td><td>{row.payee}</td><td>{bucketName(row.priorBucket)}</td><td>{bucketName(row.bucketId)}</td><td>{row.basis}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>}
      {preview.proposed ? <button className="btn" type="button" disabled={busy || session.offline} onClick={() => void run(preview.token)}>Apply {preview.proposed} estimates{preview.newCategories.length > 0 ? ` and create ${preview.newCategories.length} categories` : ""}</button> : null}
    </> : null}
    {saved ? <Notice kind="ok">Applied {saved.applied} category estimates. {saved.remaining} eligible records remain uncategorized.</Notice> : null}
  </Modal>;
}
