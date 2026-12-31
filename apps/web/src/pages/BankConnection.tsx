import { useState } from "react";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { Field, Money, Notice, useFormError, useLoad } from "../ui.js";

type BankRow = { externalId: string; date: string; amountMinor: number; payee: string; status: "new" | "imported" | "changed" };
type BankAccount = { externalAccountId: string; name: string; currency: string; referenceBalance: string; balanceDate: number; rows: BankRow[] };
type BankPreview = { previewId: string; accounts: BankAccount[]; warnings: string[]; note: string; fetchedAt?: string };
type BankLink = { latestPosted?:string|null; warningCount?:number; id: string; label: string; auto_enabled_at: string | null; cache_fetched_at: string | null; next_attempt_at: string | null; last_error: string | null };
type BankPostingRule = { id: string; link_id: string; payee: string; type: "income" | "expense"; starts_after: string; posted_count: number; account_name: string; archived: number };
const localTime = (timestamp: string) => new Date(timestamp).toLocaleString();

export function BankConnection() {
  const session = useSession();
  const access = useAccess();
  const [tick, setTick] = useState(0);
  const state = useLoad(() => api<{ configured: boolean; links: BankLink[]; rules: BankPostingRule[] }>(scoped(session.householdId, "/providers/simplefin"), { cache: "no-store" }), [session.householdId, tick, session.incomingRevision]);
  const refresh = () => setTick((value) => value + 1);
  const [preview, setPreview] = useState<(BankPreview & { linkId: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const form = useFormError();

  async function openPreview(linkId: string, saved: boolean) {
    setBusy(true); form.setError("");
    try {
      const data = await api<BankPreview>(scoped(session.householdId, `/providers/simplefin/${linkId}/preview${saved ? "?saved=1" : ""}`), { method: "POST" }, { queue: false });
      setPreview({ ...data, linkId });
      setTick((value) => value + 1);
    } catch (error) { form.setError(error instanceof Error ? error.message : "Bank preview failed."); }
    finally { setBusy(false); }
  }

  async function setBackground(link: BankLink, enabled: boolean) {
    if (!enabled && state.data?.rules.some((rule) => rule.link_id === link.id) && !window.confirm("Turn off background refresh and delete this feed's automatic posting rules? Ledger entries will stay.")) return;
    setBusy(true); form.setError("");
    try {
      await api(scoped(session.householdId, `/providers/simplefin/${link.id}/background`), { method: "POST", body: JSON.stringify({ enabled }) }, { queue: false });
      setTick((value) => value + 1);
      setNotice(enabled ? "Background refresh enabled. Open a preview to set up automatic posting or review transactions." : "Background refresh turned off and posting rules removed.");
    } catch (error) { form.setError(error instanceof Error ? error.message : "Could not update background refresh."); }
    finally { setBusy(false); }
  }
  async function removeRule(linkId: string, ruleId: string) {
    setBusy(true); form.setError("");
    try {
      await api(scoped(session.householdId, `/providers/simplefin/${linkId}/posting-rules/${ruleId}`), { method: "DELETE" }, { queue: false });
      refresh();
      setNotice("Posting rule removed. Previously posted entries stay in the ledger.");
    } catch (error) { form.setError(error instanceof Error ? error.message : "Could not remove the posting rule."); }
    finally { setBusy(false); }
  }
  return <article className="card" style={{ marginBottom: 16 }}>
    <h2>SimpleFIN bank connection</h2>
    <p>Connect through <a href="https://bridge.simplefin.org/simplefin/create" target="_blank" rel="noreferrer">SimpleFIN Bridge</a>, then paste its setup token. Enter your bank login only on the provider’s connection screen.</p>
    <p>Check that America’s First Federal Credit Union (AmFirst) is supported before subscribing. Coverage has not been verified for this app.</p>
    {state.error && <Notice kind="bad">{state.error}</Notice>}
    {state.data && !state.data.configured && <Notice>Bank connections need the server encryption key configured. Manual entry and file imports remain available.</Notice>}
    {access.canWrite && state.data?.configured && <form onSubmit={(e) => form.run(e, async () => {
      const element = e.currentTarget;
      const data = new FormData(element);
      setBusy(true);
      try {
        await api(scoped(session.householdId, "/providers/simplefin/connect"), { method: "POST", body: JSON.stringify({ setupToken: data.get("token"), label: data.get("label"), consent: data.get("consent") === "on" }) });
        element.reset(); setTick((v) => v + 1); setNotice("Connected. Preview history before importing anything.");
      } finally { setBusy(false); }
    })}>
      <Field label="Connection name"><input name="label" defaultValue="My bank" maxLength={80} required /></Field>
      <Field label="SimpleFIN setup token"><input name="token" type="password" autoComplete="off" required /></Field>
      <label><input name="consent" type="checkbox" required /> Allow Budget HQ PRO to read this connection’s account and transaction data.</label>
      <p><button className="btn" disabled={busy || session.offline}>Connect bank feed</button></p>
    </form>}
    {state.data?.links.map((link) => <div key={link.id} className="card">
      <strong>{link.label}</strong>
      <p>{link.cache_fetched_at ? `Last data received ${localTime(link.cache_fetched_at)}` : "No completed refresh yet."}
        {link.cache_fetched_at && <><br/>Latest posted date across this feed (UTC) {link.latestPosted ?? "unavailable"}. Check the preview for each account.</>}
        {link.auto_enabled_at && link.next_attempt_at && <><br />Next scheduled check {localTime(link.next_attempt_at)}</>}
      </p>
      {!!link.warningCount && <Notice kind="bad">The provider returned warnings. Review the feed before importing.</Notice>}
      {link.auto_enabled_at && link.next_attempt_at && Date.parse(link.next_attempt_at)<Date.now()-300000 && <Notice kind="bad">Bank refresh is overdue. Check the feed and connection status.</Notice>}
      {link.last_error && <Notice kind="bad">{link.last_error}</Notice>}{link.auto_enabled_at&&(!link.cache_fetched_at||Date.now()-Date.parse(link.cache_fetched_at)>12*3600000)&&<Notice kind="bad">No successful bank refresh in the last 12 hours.</Notice>}{!link.auto_enabled_at&&<Notice>Background refresh is off. Enable it to keep this bank feed updated.</Notice>}
      {state.data?.rules.filter((rule) => rule.link_id === link.id).map((rule) => <p key={rule.id}>
        <strong>{rule.payee}</strong> · {rule.type} into {rule.account_name} · after {rule.starts_after} (UTC) · {rule.posted_count} posted{rule.archived ? " · account archived" : ""}{" "}
        <button type="button" className="btn-quiet" disabled={busy || session.offline} onClick={() => void removeRule(link.id, rule.id)}>Remove rule</button>
      </p>)}
      <div className="row">
      <button className="btn-secondary" disabled={busy || session.offline} onClick={() => void openPreview(link.id, false)}>Preview posted history</button>
      {link.cache_fetched_at && <button className="btn-secondary" disabled={busy || session.offline} onClick={() => void openPreview(link.id, true)}>Review saved refresh</button>}
      {(link.auto_enabled_at || (access.canWrite && state.data?.configured)) && <button className="btn-secondary" disabled={busy || session.offline} onClick={() => void setBackground(link, !link.auto_enabled_at)}>{link.auto_enabled_at ? "Turn off background refresh" : "Enable background refresh"}</button>}
      <button className="btn-quiet" disabled={busy} onClick={async () => {
        if (!window.confirm("Disconnect this feed? Imported transactions will stay in your ledger.")) return;
        try { const result = await api<{ note: string }>(scoped(session.householdId, `/providers/simplefin/${link.id}/revoke`), { method: "POST" }); setNotice(result.note); setPreview(null); setTick((v) => v + 1); }
        catch (e) { form.setError(e instanceof Error ? e.message : "Could not disconnect."); }
      }}>Disconnect</button>
      </div>
    </div>)}
    {notice && <Notice>{notice}</Notice>}
    {form.error && <Notice kind="bad">{form.error}</Notice>}
    {preview && <div>
      <p>{preview.note}</p>
      {preview.fetchedAt && <p>Bank history received {localTime(preview.fetchedAt)}</p>}
      <p>Preview expires after 15 minutes. Refreshes are cached for one hour. Your ledger opening balance must exclude the history you import.</p>
      {preview.warnings.map((warning, i) => <Notice key={i} kind="bad">{warning}</Notice>)}
      {preview.accounts.map((account) => <ImportBankAccount key={`${preview.previewId}:${account.externalAccountId}`} preview={preview} account={account}
        background={Boolean(state.data?.links.find((link) => link.id === preview.linkId)?.auto_enabled_at)} onDone={setNotice} onRuleSaved={refresh} />)}
    </div>}
  </article>;
}

function ImportBankAccount({ preview, account, background, onDone, onRuleSaved }: { preview: BankPreview & { linkId: string }; account: BankAccount; background: boolean; onDone: (note: string) => void; onRuleSaved: () => void }) {
  const session = useSession();
  const access = useAccess();
  const accounts = useLoad(() => api<{ accounts: { id: string; name: string; currency: string }[] }>(scoped(session.householdId, "/accounts")), [session.householdId]);
  const expenses = useLoad(() => api<{ transactions: { id: string; payee: string; date: string; type: string; currency: string; amountMinor: number }[] }>(scoped(session.householdId, "/transactions?limit=500")), [session.householdId]);
  const [selected, setSelected] = useState<string[]>([]);
  const [types, setTypes] = useState<Record<string, string>>({});
  const [counters, setCounters] = useState<Record<string, string>>({});
  const [refunds, setRefunds] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const form = useFormError();
  const [page, setPage] = useState(0);
  const ruleForm = useFormError();
  const ledgerAccounts = accounts.data?.accounts.filter((item) => item.currency === account.currency);
  const examples = [...new Map(account.rows.filter((row) => row.amountMinor && row.payee.trim())
    .map((row) => [JSON.stringify([row.payee, Math.sign(row.amountMinor)]), row])).values()];
  return <><form className="card" onSubmit={(e) => form.run(e, async () => {
    const data = new FormData(e.currentTarget);
    if (!selected.length) throw new Error("Select the transactions you want to import.");
    setBusy(true);
    try {
      const result = await api<{ imported: number; duplicates: number; note: string }>(scoped(session.householdId, `/providers/simplefin/${preview.linkId}/import`), { method: "POST", body: JSON.stringify({ previewId: preview.previewId, externalAccountId: account.externalAccountId, accountId: data.get("accountId"), rows: account.rows.filter((r) => selected.includes(r.externalId)).map((r) => ({ externalId: r.externalId, type: types[r.externalId] ?? (r.amountMinor < 0 ? "expense" : "income"), counterAccountId: counters[r.externalId] || undefined, refundOfId: refunds[r.externalId] || undefined })) }) });
      setConfirmed(true); onDone(`${result.imported} imported; ${result.duplicates} already imported. ${result.note}`); session.bump();
    } finally { setBusy(false); }
  })}>
    <h3>{account.name} · {account.currency}</h3>
    {!session.user?.privacyMode && <p>Bank-reported balance {account.referenceBalance} {account.currency}{account.balanceDate > 0 && account.balanceDate < 8.64e12 ? ` as of ${localTime(new Date(account.balanceDate * 1000).toISOString())}` : ""}</p>}
    {accounts.error && <Notice kind="bad">{accounts.error}</Notice>}
    <Field label="Import into ledger account"><select name="accountId" required disabled={busy || confirmed}><option value="">Choose an account</option>{accounts.data?.accounts.filter((a) => a.currency === account.currency).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
    <p>Select only history that is not already in your register. For a transfer, import one side and choose the counter-account.</p>
    <p>{account.rows.length} posted rows; {selected.length} selected. Newest first.</p>
    {account.rows.slice(page * 20, (page + 1) * 20).map((row) => <div key={row.externalId} style={{ marginBottom: 12 }}>
      <label><input type="checkbox" checked={selected.includes(row.externalId)} disabled={busy || confirmed || row.status !== "new"} onChange={(e) => setSelected(e.target.checked ? [...selected, row.externalId] : selected.filter((id) => id !== row.externalId))} /> {row.date} · {row.payee} · <Money minor={row.amountMinor} currency={account.currency} /> · {row.status}</label>
      {selected.includes(row.externalId) && <>
        <Field label={`Type for ${row.payee}`}><select value={types[row.externalId] ?? (row.amountMinor < 0 ? "expense" : "income")} onChange={(e) => setTypes({ ...types, [row.externalId]: e.target.value })} disabled={busy || confirmed}><option value="expense">Expense</option><option value="income">Income</option><option value="refund">Refund</option><option value="transfer">Transfer</option></select></Field>
        {types[row.externalId] === "transfer" && <Field label={`Other account for ${row.payee}`}><select value={counters[row.externalId] ?? ""} onChange={(e) => setCounters({ ...counters, [row.externalId]: e.target.value })} required disabled={busy || confirmed}><option value="">Choose the other account</option>{accounts.data?.accounts.filter((a) => a.currency === account.currency).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>}
        {types[row.externalId] === "refund" && <Field label={`Original expense for ${row.payee}`}><select value={refunds[row.externalId] ?? ""} onChange={(e) => setRefunds({ ...refunds, [row.externalId]: e.target.value })} required disabled={busy || confirmed}><option value="">Choose the original purchase</option>{expenses.data?.transactions.filter((t) => t.type === "expense" && t.currency === account.currency).map((t) => <option key={t.id} value={t.id}>{t.date} · {t.payee}{session.user?.privacyMode ? "" : ` · ${(Math.abs(t.amountMinor) / 100).toFixed(2)} ${t.currency}`}</option>)}</select></Field>}
      </>}
    </div>)}
    <div><button type="button" className="btn-quiet" disabled={page === 0 || busy} onClick={() => setPage((v) => v - 1)}>Previous transactions</button><button type="button" className="btn-quiet" disabled={(page + 1) * 20 >= account.rows.length || busy} onClick={() => setPage((v) => v + 1)}>Next transactions</button></div>
    {form.error && <Notice kind="bad">{form.error}</Notice>}
    <button className="btn" disabled={!access.canWrite || session.offline || busy || confirmed || !selected.length}>{confirmed ? "Imported" : busy ? "Importing…" : "Confirm selected transactions"}</button>
  </form>
  {background && access.canWrite && Boolean(examples.length && ledgerAccounts?.length) && <details className="card">
    <summary>Automatic posting for {account.name}</summary>
    <p>A rule uses the exact bank payee and payment direction. Future matching entries go to the selected ledger account. Leave transfers and refunds for manual review. A possible duplicate stays in the bank preview.</p>
    <form onSubmit={(e) => ruleForm.run(e, async () => {
      const element = e.currentTarget;
      const data = new FormData(element);
      const example = examples.find((row) => row.externalId === data.get("example"));
      if (!example) throw new Error("Choose an example from this preview.");
      setBusy(true);
      try {
        const result = await api<{ startsAfter: string }>(scoped(session.householdId, `/providers/simplefin/${preview.linkId}/posting-rules`), {
          method: "POST",
          body: JSON.stringify({ previewId: preview.previewId, externalAccountId: account.externalAccountId, accountId: data.get("destination"),
            exampleId: example.externalId, type: example.amountMinor < 0 ? "expense" : "income", consent: data.get("approve") === "on" }),
        }, { queue: false });
        element.reset();
        onRuleSaved();
        onDone(`Posting rule saved. Entries must be dated after ${result.startsAfter} (UTC).`);
      } finally { setBusy(false); }
    })}>
      <Field label="Posted example"><select name="example" required><option value="">Choose a payee</option>{examples.map((row) =>
        <option key={row.externalId} value={row.externalId}>{row.payee} · {row.amountMinor < 0 ? "Expense" : "Income"}</option>)}</select></Field>
      <Field label="Destination ledger account"><select name="destination" required><option value="">Choose an account</option>{ledgerAccounts?.map((item) =>
        <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
      <label><input name="approve" type="checkbox" required /> I authorize this rule to add future matching entries to my ledger.</label>
      {ruleForm.error && <Notice kind="bad">{ruleForm.error}</Notice>}
      <p><button className="btn" disabled={busy || session.offline}>Save posting rule</button></p>
    </form>
  </details>}
  </>;
}
