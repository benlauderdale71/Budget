import { createHash } from "node:crypto";
import { fetchSimplefin, simplefinTransactions, type SimplefinAccount } from "../apps/api/src/providers/simplefin.js";
import { editPrivateLedger, ledgerAccounts, ledgerHasPending, mergePrivateLedgerEdits, privateLedgerEntries,
  readPrivateLedger, type LedgerEntry, type PrivateLedger } from "../apps/web/src/private-ledger.js";
import { openLedger, sealLedger, type LedgerEnvelope } from "../apps/web/src/vault-crypto.js";

export type BankRule={externalAccountId:string;ledgerAccountId:string;payee:string;direction:"inflow"|"outflow";startsAfter:string};
type Snapshot={version:number;envelope:LedgerEnvelope};
export type BankDeviceConfig={token:string;recoveryKey:string;access:string;rules:BankRule[]};
export const bankPayee=(payee:string)=>payee.trim().replace(/\s+/g," ").toLowerCase();
const transactionHash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function planEncryptedBankRows(ledger:PrivateLedger,accounts:SimplefinAccount[],rules:BankRule[],latestDate=new Date().toISOString().slice(0,10)) {
  const balances=new Map(ledgerAccounts(ledger).map(account=>[account.id,account.currency]));
  const existing=privateLedgerEntries(ledger), additions:LedgerEntry[]=[];
  const sources=new Map(existing.filter(entry=>entry.sourceId).map(entry=>[entry.sourceId,entry]));
  const existingIds=new Set([
    ...existing.map(entry=>entry.id),...Object.keys(ledger.edits??{}),...Object.keys(ledger.pending??{}),
  ]);
  const matches=new Map(existing.flatMap(entry=>entry.accountId?
    [[JSON.stringify([entry.accountId,entry.date,entry.amountMinor,bankPayee(entry.payee)]),entry] as const]:[]));
  let held=0;
  for(const account of accounts) {
    const relevant=rules.filter(rule=>rule.externalAccountId===account.id);
    if(!relevant.length)continue;
    if(accounts.filter(source=>source.id===account.id).length!==1) {
      held+=account.transactions.filter(t=>!t.pending).length;
      continue;
    }
    const rows=simplefinTransactions(account);
    const observed=new Map<string,number>();
    for(const row of rows) observed.set(row.externalId,(observed.get(row.externalId)??0)+1);
    for(const row of rows) {
      if(!row.externalId||!row.payee.trim()||!row.amountMinor) {held++;continue;}
      const direction=row.amountMinor>0?"inflow":"outflow";
      const approved=relevant.filter(rule=>rule.payee===bankPayee(row.payee)&&rule.direction===direction);
      if(approved.length!==1) {held++;continue;}
      const rule=approved[0],hash=transactionHash([account.id,row.externalId]);
      const sourceId=`simplefin-device:${hash}`,id=`bank-${hash}`;
      const original=sources.get(sourceId);
      if(original) {
        if(original.amountMinor!==row.amountMinor || original.date!==row.date || original.accountId!==rule.ledgerAccountId ||
          original.currency!==account.currency || bankPayee(original.payee)!==bankPayee(row.payee) || observed.get(row.externalId)!==1) held++;
        continue;
      }
      if(existingIds.has(id))continue;
      const probable=matches.get(JSON.stringify([rule.ledgerAccountId,row.date,row.amountMinor,bankPayee(row.payee)]));
      if(row.date<=rule.startsAfter||row.date>latestDate||observed.get(row.externalId)!==1||
        balances.get(rule.ledgerAccountId)!==account.currency||(probable&&!probable.sourceId?.startsWith("simplefin-device:"))) {
        held++;continue;
      }
      additions.push({id,sourceId,date:row.date,payee:row.payee.trim(),amountMinor:row.amountMinor,currency:account.currency,
        accountId:rule.ledgerAccountId,counterAccountId:null,type:direction==="inflow"?"income":"expense",bankStatus:"posted"});
      sources.set(sourceId,additions[additions.length-1]);
    }
  }
  return {additions,held};
}

export function encryptedBankDevice(origin:string,token:string,request:typeof fetch=fetch) {
  const url=new URL(origin);
  if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash||url.pathname!=="/"||
    !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Set a valid HTTPS Budget HQ Pro origin and bank device token.");
  const endpoint=new URL("/api/encrypted-bank-sync",url);
  const call=(method:string,body?:string)=>request(endpoint,{method,body,redirect:"error",
    headers:{authorization:`Bearer ${token}`,"content-type":"application/json",accept:"application/json"},
    signal:AbortSignal.timeout(20_000)});
  return {
    async read():Promise<Snapshot> {
      const response=await call("GET");
      if(response.status===401) throw new Error("The Budget HQ Pro bank device token expired or was revoked.");
      if(!response.ok) throw new Error("Could not read the encrypted budget.");
      const snapshot=await response.json() as Snapshot;
      if(!snapshot.envelope||!Number.isSafeInteger(snapshot.version)||snapshot.version<1) throw new Error("The encrypted budget response was invalid.");
      return snapshot;
    },
    async write(version:number,envelope:LedgerEnvelope) {
      const response=await call("PUT",JSON.stringify({version,envelope}));
      if(response.status===409) return false;
      if(!response.ok) throw new Error("Could not sync the encrypted bank changes.");
      return true;
    },
  };
}

export async function refreshEncryptedBank(origin:string,config:BankDeviceConfig,options:{
  request?:typeof fetch;now?:number;
}={}) {
  if(!config.rules.length) return {posted:0,held:0,warnings:0};
  const device=encryptedBankDevice(origin,config.token,options.request);
  async function open(snapshot:Snapshot) {
    const value=readPrivateLedger(await openLedger(snapshot.envelope,snapshot.envelope.owner,snapshot.envelope.space,config.recoveryKey));
    if(ledgerHasPending(value)) throw new Error("Open and sync the encrypted budget from Budget HQ Pro before refreshing the bank.");
    return value;
  }
  let snapshot=await device.read();
  let ledger=await open(snapshot);
  const end=Math.floor((options.now??Date.now())/1000)+1;
  const provider=await fetchSimplefin(config.access,end-90*86400,end,options.request);
  if(provider.warnings.length) return {posted:0,held:0,warnings:provider.warnings.length};
  const today=new Date(end*1000-1000).toISOString().slice(0,10);
  for(let attempt=0;attempt<3;attempt++) {
    const {additions,held}=planEncryptedBankRows(ledger,provider.accounts,config.rules,today);
    if(!additions.length) return {posted:0,held,warnings:provider.warnings.length};
    const changed=additions.reduce((draft,entry)=>editPrivateLedger(draft,entry.id,entry),ledger);
    const {ledger:merged}=mergePrivateLedgerEdits(ledger,changed);
    const envelope=await sealLedger(snapshot.envelope.owner,snapshot.envelope.space,merged,config.recoveryKey,true);
    if(await device.write(snapshot.version,envelope)) return {posted:additions.length,held,warnings:provider.warnings.length};
    snapshot=await device.read();
    ledger=await open(snapshot);
  }
  throw new Error("The budget was edited on another device. The helper will retry on its next refresh.");
}
