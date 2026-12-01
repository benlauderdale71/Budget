import { useRef, useState } from "react";
import { api } from "../api.js";
import { parseAmount } from "../format.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, useFormError, useLoad } from "../ui.js";

type Payment = { id: string; kind: "goal" | "bill"; labels: string[]; amountMinor: number; environment: "live" | "sandbox";
  description: string; status: string; dueDate: string; issue: string | null; cashId: string | null; goalId: string | null };
type Workspace = { environment: "live" | "sandbox" | null; today: string; banks: { key: string; label: string; role: string }[];
  goals: { id: string; name: string }[]; payments: Payment[] };
const statuses: Record<string,string> = { authorized: "Awaiting submission", dispatching: "Submitting", "retry-review": "Review before retrying",
  pending: "Provider pending", processed: "Processed", cancelled: "Canceled", failed: "Failed", returned: "Returned" };

export function BankPayments() {
  const s = useSession(), { canWrite } = useAccess();
  if (s.user?.privacyMode || s.offline) return <Page title="Bank payments"><Notice>Go online and turn off privacy mode to manage bank payments.</Notice></Page>;
  return <Page title="Bank payments" lede="Prepare savings transfers and bill payments from enrolled U.S. bank accounts. Review and submit each payment on its due date.">
    <PaymentWorkspace key={s.householdId + ":" + s.spaceId} canWrite={canWrite} />
  </Page>;
}

function PaymentWorkspace({ canWrite }: { canWrite: boolean }) {
  const s = useSession(), form = useFormError();
  const [kind, setKind] = useState<"goal" | "bill">("goal");
  const [open, select] = useState("");
  const [tick, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [cash, setCash] = useState("");
  const op = useRef<{ key: string; id: string }>(undefined);
  const path = (id = "") => scoped(s.householdId, "/external-payments" + (id ? "/" + id : ""), s.spaceId);
  const index = useLoad(() => api<Workspace>(path(), { cache: "no-store" }), [s.householdId,s.spaceId,tick]);
  const details = useLoad(() => open ? api<{ payment: Payment; events: {status: string; created_at: string}[];
    candidates: {id:string; date:string; payee:string}[] }>(path(open), {cache:"no-store"}) : Promise.resolve(undefined), [open,tick]);
  const data = index.data;
  const item = details.data?.payment.id === open ? details.data : undefined;
  async function act(action: string, cashId?: string) {
    if (busy) return;
    form.setError(""); setBusy(true);
    try {
      await api(path(open), {method:"POST",body:JSON.stringify({action,cashId})}, {queue:false});
      refresh((n) => n+1);
    } catch (error) { form.setError(error instanceof Error ? error.message : "Could not update the payment."); }
    finally { setBusy(false); }
  }
  return <>
    {(form.error || index.error || details.error) && <ErrorNote message={form.error || index.error || details.error || ""} />}
    {data && !data.banks.length && <Notice>Verified ACH enrollment and an approved provider connection are required before preparing a payment.</Notice>}
    {data?.environment === "sandbox" && <Notice>Provider test environment. These transactions use test accounts.</Notice>}
    {!!data?.banks.length && canWrite && <form className="card" onSubmit={(e) => form.run(e, async () => {
      const el = e.currentTarget, fields = new FormData(el);
      const draft = {kind,source:fields.get("source"),destination:fields.get("destination"),goalId:fields.get("goal") || undefined,
        description:fields.get("description"),amountMinor:parseAmount(String(fields.get("amount")),"USD"),dueDate:fields.get("due"),
        consent:fields.get("consent") === "on" };
      const key = JSON.stringify(draft);
      if (op.current?.key !== key) op.current={key,id:crypto.randomUUID()};
      setBusy(true);
      try {
        const created = await api<Payment>(path(), {method:"POST",body:JSON.stringify({...draft,opId:op.current.id})},{queue:false});
        op.current=undefined; el.reset(); select(created.id); refresh((n)=>n+1);
      } finally { setBusy(false); }
    })}>
      <Field label="Payment type"><select value={kind} onChange={(e)=>setKind(e.target.value as typeof kind)}><option value="goal">Savings goal transfer</option>
        <option value="bill">Bill payment</option></select></Field>
      {kind === "goal" && <Field label="Savings goal"><select name="goal" required defaultValue=""><option value="">Choose a goal</option>
        {data.goals.map((goal)=><option key={goal.id} value={goal.id}>{goal.name}</option>)}</select></Field>}
      <Field label="Send from"><select required name="source" defaultValue=""><option value="">Choose enrolled checking</option>
        {data.banks.filter((b)=>b.role==="checking").map((b)=><option key={b.key} value={b.key}>{b.label}</option>)}</select></Field>
      <Field label="Send to"><select key={kind} required name="destination" defaultValue=""><option value="">Choose enrolled recipient</option>
        {data.banks.filter((b)=>b.role===(kind==="goal"?"savings":"payee")).map((b)=><option key={b.key} value={b.key}>{b.label}</option>)}</select></Field>
      <Field label="Description or bill reference"><input name="description" required maxLength={140} /></Field>
      <Field label="Amount in USD"><input name="amount" required type="number" min="1" max="10000" step="0.01" /></Field>
      <Field label="Earliest submission date"><input name="due" type="date" min={data.today} defaultValue={data.today} required /></Field>
      <label><input name="consent" type="checkbox" required /> I authorize this amount and recipient for manual submission.</label>
      <p><button className="btn-secondary" type="submit" disabled={busy}>Save authorization</button></p>
    </form>}
    <section className="card"><h2>Payment history</h2><ul className="workspace-list">{data?.payments.map((p)=><li key={p.id}>
      <strong>{p.description} · <Money minor={p.amountMinor} currency="USD" /></strong><span>{p.dueDate} · {statuses[p.status] ?? p.status}{p.environment==="sandbox"?" · Test":""}</span>
      <button className="btn-quiet" type="button" onClick={()=>{select(p.id);setCash("");}}>Review payment</button></li>)}</ul>
    {data && !data.payments.length && <p>No payment authorizations yet.</p>}</section>
    {item && <section className="card"><h2>{item.payment.description}</h2><p>{item.payment.labels.join(" to ")} · <Money minor={item.payment.amountMinor} currency="USD" /></p>
      {item.payment.goalId && <p>Savings goal {data?.goals.find((goal)=>goal.id===item.payment.goalId)?.name ?? "Archived or unavailable"}</p>}
      {item.payment.issue && <Notice>{item.payment.issue}</Notice>}
      {canWrite && ["authorized","dispatching","retry-review"].includes(item.payment.status) && <button type="button" className="btn" disabled={busy || item.payment.dueDate > (data?.today ?? "")}
        onClick={()=>{ if(window.confirm("Submit this authorized payment to the bank provider?")) void act("send"); }}>Submit to provider</button>}
      {canWrite && ["authorized","pending"].includes(item.payment.status) && <button type="button" className="btn-quiet" disabled={busy}
        onClick={()=>{ if(window.confirm("Request cancellation of this payment?")) void act("cancel"); }}>Cancel payment</button>}
      {canWrite && ["pending","processed","failed","returned","cancelled"].includes(item.payment.status) && <button type="button" className="btn-quiet"
        disabled={busy} onClick={()=>void act("refresh")}>Refresh provider status</button>}
      {item.payment.cashId ? <button type="button" className="btn-quiet" disabled={!canWrite||busy}
        onClick={()=>void act("unlink",item.payment.cashId!)}>Remove ledger link</button> : !!item.candidates.length && <>
        <Field label="Matching posted ledger entry"><select value={cash} onChange={(e)=>setCash(e.target.value)}><option value="">Choose an entry</option>
          {item.candidates.map((tx)=><option key={tx.id} value={tx.id}>{tx.date} · {tx.payee}</option>)}</select></Field>
        <button type="button" className="btn-secondary" disabled={!canWrite||busy||!cash} onClick={()=>void act("reconcile",cash)}>Link posted entry</button>
      </>}
      <ul>{item.events.map((event,i)=><li key={i}>{new Date(event.created_at).toLocaleString()} · {statuses[event.status] ?? event.status}</li>)}</ul>
    </section>}
  </>;
}
