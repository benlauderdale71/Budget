import { useState } from "react";
import { downloadBlob } from "../api.js";
import { encryptedBudgetReport, previewEncryptedStatement } from "../encrypted-budget.js";
import { parseAmount, todayISO } from "../format.js";
import { ledgerAccounts, type BudgetRecord, type LedgerEntry, type PrivateLedger } from "../private-ledger.js";
import { Field, Money, Notice, useFormError } from "../ui.js";

export function EncryptedBudget({ledger, canEdit, busy, change, importEntries}: {
  ledger:PrivateLedger; canEdit:boolean; busy:boolean;
  change:(record:BudgetRecord)=>Promise<boolean>; importEntries:(entries:LedgerEntry[])=>Promise<boolean>;
}) {
  const [month,setMonth]=useState(todayISO().slice(0,7));
  const report=encryptedBudgetReport(ledger,month,todayISO());
  const form=useFormError();
  return <section className="card">
    <h3>Encrypted budget accounts and envelopes</h3>
    {ledger.totalEntries>ledger.entries.length&&<p>Balances reflect the {ledger.entries.length} copied transactions and your encrypted edits.</p>}
    <Field label="Report month"><input type="month" value={month} onChange={event=>setMonth(event.target.value)}/></Field>
    {form.error&&<Notice kind="bad">{form.error}</Notice>}
    {report.accounts.length>0&&<table><thead><tr><th>Account</th><th>Posted balance to date</th></tr></thead><tbody>
      {report.accounts.map(row=><tr key={row.id}><td>{row.name}</td><td><Money minor={row.balance} currency={row.currency}/></td></tr>)}
    </tbody></table>}
    <h4>Monthly cash flow</h4>
    {report.currencies.length===0?<p>No posted cash flow in this month.</p>:<table>
      <thead><tr><th>Currency</th><th>Inflow</th><th>Outflow</th><th>Net flow</th></tr></thead>
      <tbody>{report.currencies.map(row=><tr key={row.currency}>
        <td>{row.currency}</td><td><Money minor={row.inflow} currency={row.currency}/></td>
        <td><Money minor={row.outflow} currency={row.currency}/></td>
        <td><Money minor={row.inflow-row.outflow} currency={row.currency}/></td>
      </tr>)}</tbody>
    </table>}
    <h4>Monthly envelope plan</h4>
    {report.categories.length>0&&<table><thead><tr><th>Envelope</th><th>Assigned</th><th>Net spending</th><th>Remaining</th></tr></thead><tbody>
      {report.categories.map(row=><tr key={row.id}><td>{row.name}</td>
        <td><Money minor={row.assigned} currency={ledger.currency}/></td>
        <td><Money minor={row.spent} currency={ledger.currency}/></td>
        <td><Money minor={row.assigned-row.spent} currency={ledger.currency}/></td>
      </tr>)}
    </tbody></table>}
    {report.currencies.length>0&&<button type="button" className="btn-quiet" onClick={()=>{
      const rows=["Month,Currency,Inflow minor units,Outflow minor units,Net minor units",
        ...report.currencies.map(row=>[month,row.currency,row.inflow,row.outflow,row.inflow-row.outflow].join(","))];
      downloadBlob(new Blob([rows.join("\r\n")],{type:"text/csv;charset=utf-8"}),"encrypted-budget-cash-flow.csv");
    }}>Download cash flow CSV</button>}
    {canEdit&&<>
      <form onSubmit={event=>form.run(event,async()=>{
        const element=event.currentTarget as HTMLFormElement, fields=new FormData(element);
        const name=String(fields.get("name")??"").trim(), id=crypto.randomUUID();
        const changed=await change(fields.get("kind")==="account"?{kind:"account",name,id,currency:ledger.currency}:{kind:"category",name,id});
        if(changed) element.reset();
      })}>
        <fieldset disabled={busy}><legend>Add an account or envelope</legend>
          <Field label="Type"><select name="kind"><option value="account">Account</option><option value="category">Envelope</option></select></Field>
          <Field label="Name"><input name="name" required maxLength={100}/></Field>
          <button className="btn-secondary">Save to encrypted budget</button>
        </fieldset>
      </form>
      {report.categories.length>0&&<form onSubmit={event=>form.run(event,async()=>{
        const element=event.currentTarget as HTMLFormElement,fields=new FormData(element), categoryId=String(fields.get("category")??"");
        await change({kind:"assignment",id:`${categoryId}-${month}`,categoryId,month,
          amountMinor:parseAmount(String(fields.get("amount")??""),ledger.currency)});
      })}>
        <fieldset disabled={busy||!month}><legend>Set the monthly assignment</legend>
          <Field label="Envelope"><select name="category" required>{report.categories.map(row=><option value={row.id} key={row.id}>{row.name}</option>)}</select></Field>
          <Field label="New assigned amount"><input name="amount" inputMode="decimal" required/></Field>
          <button className="btn-secondary">Save assignment</button>
        </fieldset>
      </form>}
      {report.accounts.length>0&&<StatementImport ledger={ledger} busy={busy} save={importEntries}/>}
    </>}
  </section>;
}

function StatementImport({ledger,busy,save}:{ledger:PrivateLedger;busy:boolean;save:(items:LedgerEntry[])=>Promise<boolean>}) {
  const form=useFormError();
  const [preview,showPreview]=useState<Awaited<ReturnType<typeof previewEncryptedStatement>>>([]);
  const [selected,setSelected]=useState<Set<string>>(new Set());
  const [reading,setReading]=useState(false);
  const accounts=ledgerAccounts(ledger);
  return <details><summary>Import a bank statement on this device</summary>
    <p>Preview CSV, OFX/QFX or QIF transactions. The file is read on this device. Sync uploads the encrypted ledger.</p>
    {form.error&&<Notice kind="bad">{form.error}</Notice>}
    <form onSubmit={event=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget as HTMLFormElement);
      const account=accounts.find(item=>item.id===fields.get("account")), file=fields.get("statement");
      if(!account||!(file instanceof File)||file.size===0||file.size>2_000_000) throw new Error("Choose an account and a statement file under 2 MB.");
      const format=fields.get("format");
      showPreview([]);setSelected(new Set());setReading(true);
      try {
        const rows=await previewEncryptedStatement(await file.text(),format==="ofx"||format==="qif"?format:"csv",
          account,ledger,fields.get("positiveOut")==="on");
        showPreview(rows);
        setSelected(new Set(rows.filter(row=>!row.issue).map(row=>row.entry.id)));
        if(!rows.length) throw new Error("No transactions were found in this statement.");
      } finally {setReading(false);}
    })}>
      <fieldset disabled={busy||reading}>
        <Field label="Destination account"><select name="account" required>{accounts.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Field label="Format"><select name="format"><option value="csv">CSV</option><option value="ofx">OFX / QFX</option><option value="qif">QIF</option></select></Field>
        <label><input type="checkbox" name="positiveOut"/> CSV positive amounts leave the account</label>
        <Field label="Statement file"><input required type="file" name="statement" accept=".csv,.ofx,.qfx,.qif"/></Field>
        <button className="btn-secondary">Preview locally</button>
      </fieldset>
    </form>
    {preview.length>0&&<div>
      <ul className="workspace-list">{preview.map(({entry,issue})=><li key={entry.id}><label>
        <input type="checkbox" disabled={busy||!!issue} checked={selected.has(entry.id)} onChange={(event)=>{
          const next=new Set(selected);
          if(event.target.checked) next.add(entry.id); else next.delete(entry.id);
          setSelected(next);
        }}/>{" "}{entry.date} {entry.payee} <Money minor={entry.amountMinor} currency={entry.currency}/>
        {issue&&<span> {issue}</span>}
      </label></li>)}</ul>
      <button type="button" className="btn-secondary" disabled={busy||!selected.size} onClick={async()=>{
        if(await save(preview.filter(row=>!row.issue&&selected.has(row.entry.id)).map(row=>row.entry))) {
          showPreview([]);setSelected(new Set());
        }
      }}>Save {selected.size} selected to encrypted budget</button>
    </div>}
  </details>;
}
