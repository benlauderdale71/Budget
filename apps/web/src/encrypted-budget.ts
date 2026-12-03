import { groupImportRows, mapCsv, parseOfx, parseQif, rowsFromBank } from "@budgetcents/domain/importers";
import { exponent } from "./format.js";
import { editPrivateLedger, ledgerAccounts, ledgerBudgetRecords, privateLedgerEntries, type LedgerEntry, type PrivateLedger } from "./private-ledger.js";

const transfers = new Set(["transfer", "cc_payment"]);
const signature=(date:string,amount:number,payee:string)=>JSON.stringify([date,amount,payee.toLowerCase().trim()]);
const hasMatch=(existing:LedgerEntry,entry:LedgerEntry)=>existing.accountId===entry.accountId&&
  (existing.id===entry.id||(entry.sourceId?existing.sourceId===entry.sourceId:
    signature(existing.date,existing.amountMinor,existing.payee)===signature(entry.date,entry.amountMinor,entry.payee)));

export function encryptedBudgetReport(ledger: PrivateLedger, month: string, asOf: string) {
  const records = ledgerBudgetRecords(ledger);
  const totals = new Map<string, {inflow:number;outflow:number}>();
  const balances = new Map<string, number>();
  const accounts=ledgerAccounts(ledger);
  const currencies=new Map(accounts.map(account=>[account.id,account.currency]));
  const available = new Map<string, {assigned:number;spent:number}>();
  for (const item of records) {
    if (item.kind === "category") available.set(item.id,{assigned:0,spent:0});
  }
  for (const item of records) {
    if (item.kind === "assignment" && item.month === month) {
      const row = available.get(item.categoryId);
      if (row) row.assigned += item.amountMinor;
    }
  }
  for (const entry of privateLedgerEntries(ledger)) {
    if (entry.date > asOf || entry.bankStatus === "pending") continue;
    if (entry.accountId && currencies.get(entry.accountId)===entry.currency) balances.set(entry.accountId,(balances.get(entry.accountId) ?? 0) + entry.amountMinor);
    if (entry.counterAccountId && currencies.get(entry.counterAccountId)===entry.currency) {
      balances.set(entry.counterAccountId,(balances.get(entry.counterAccountId) ?? 0) - entry.amountMinor);
    }
    if (!entry.date.startsWith(`${month}-`) || entry.excludeFromReports || entry.counterAccountId || transfers.has(entry.type) ||
      entry.type === "opening" || entry.type === "adjustment") continue;
    const flow = totals.get(entry.currency) ?? {inflow:0,outflow:0};
    if (entry.amountMinor > 0) flow.inflow += entry.amountMinor;
    else flow.outflow -= entry.amountMinor;
    totals.set(entry.currency,flow);
    if (entry.currency === ledger.currency) {
      const category = entry.categoryId ? available.get(entry.categoryId) : undefined;
      if(category) category.spent -= entry.amountMinor;
      else for(const split of entry.splits??[]) {
        const matches=split.categoryId?available.get(split.categoryId):undefined;
        if(matches&&split.role!=="transfer"&&split.role!=="income") {
          matches.spent += split.role==="refund"?-split.amountMinor:split.amountMinor;
        }
      }
    }
  }
  return {
    currencies: [...totals].map(([currency,total])=>({currency,...total})),
    accounts: accounts.map(item=>({...item,balance:balances.get(item.id)??0})),
    categories: records.flatMap(item=>item.kind==="category"?
      [{...item,...(available.get(item.id)??{assigned:0,spent:0})}]:[]),
  };
}

export async function previewEncryptedStatement(text: string, format: "csv"|"ofx"|"qif",
  account: { id: string; currency: string }, ledger: PrivateLedger, positiveOut = false) {
  if(exponent(account.currency)!==2) throw new Error("Enter transactions manually for currencies with other than two decimal places.");
  const rows = format === "csv" ? mapCsv(text,{}, {inflowSign:positiveOut?"positive_out":"positive_in"})
    : rowsFromBank(format === "ofx" ? parseOfx(text) : parseQif(text));
  if (rows.length > 500) throw new Error("Split statements with more than 500 rows into smaller files.");
  const sourceIds = new Set<string>(), sightings = new Set<string>();
  for (const entry of privateLedgerEntries(ledger)) {
    if (entry.accountId !== account.id) continue;
    if (entry.sourceId) sourceIds.add(entry.sourceId);
    sightings.add(signature(entry.date,entry.amountMinor,entry.payee));
  }
  return Promise.all(groupImportRows(rows).map(async(group)=>{
    const sourceId = group.fitId ? `${format}:${group.fitId}` : undefined;
    const duplicateKey=signature(group.date??"",group.amountMinor??0,group.payee);
    const issue = group.errors[0] || (!group.date || !group.amountMinor || !group.payee ? "Date, amount or payee is missing." : "") ||
      (group.currency && group.currency!==account.currency ? "Currency differs from this account." : "") ||
      (group.requiresTransferReview ? "Enter this transfer with both accounts in the encrypted budget." : "") ||
      (group.bankStatus==="pending" ? "Wait until this transaction posts." : "") ||
      ((sourceId?sourceIds.has(sourceId):sightings.has(duplicateKey)) ? "Possible duplicate in this account." : "");
    if (sourceId) sourceIds.add(sourceId);
    sightings.add(duplicateKey);
    const key=new TextEncoder().encode(JSON.stringify([account.id,sourceId??duplicateKey]));
    const hash=await crypto.subtle.digest("SHA-256",key);
    const entry: LedgerEntry = {
      id:`import-${Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,"0")).join("")}`,
      date:group.date??"", amountMinor:group.amountMinor??0, payee:group.payee,
      accountId:account.id, counterAccountId:null, currency:account.currency, sourceId,
      type:group.opening?"opening":(group.amountMinor??0)>0?"income":"expense", bankStatus:"posted",
    };
    return {entry,issue};
  }));
}

export function saveEncryptedStatement(ledger:PrivateLedger,entries:LedgerEntry[]) {
  const current=privateLedgerEntries(ledger);
  const existingAccounts=new Map(ledgerAccounts(ledger).map(row=>[row.id,row.currency]));
  return entries.reduce((next,entry)=>{
    if(!entry.accountId||existingAccounts.get(entry.accountId)!==entry.currency||current.some(item=>hasMatch(item,entry))) {
      throw new Error("The encrypted budget changed. Preview this statement again.");
    }
    current.push(entry);
    return editPrivateLedger(next,entry.id,entry);
  },ledger);
}
