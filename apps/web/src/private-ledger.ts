import { isIsoDate } from "@budgetcents/domain/dates";

export type LedgerEntry = {
  id: string;
  date: string;
  payee: string;
  amountMinor: number;
  currency: string;
  accountId: string | null;
  counterAccountId: string | null;
  type: string;
  bankStatus: string;
  categoryId?: string;
  sourceId?: string;
  notes?:string;
  tags?:string[];
  excludeFromReports?:boolean;
  splits?:{categoryId?:string;amountMinor:number;role:string}[];
};

export type BudgetRecord =
  | { id:string; kind:"account"; name:string; currency:string }
  | { id:string; kind:"category"; name:string }
  | { id:string; kind:"assignment"; categoryId:string; month:string; amountMinor:number };
type LedgerEdit<T> = { revision: string; entry: T | null };
type PendingEdit<T> = LedgerEdit<T> & { base: string | null };

export type PrivateLedger = {
  asOf: string;
  currency: string;
  totalEntries: number;
  accounts: { id: string; name: string; currency: string }[];
  envelopes: { name: string; availableMinor: number }[];
  entries: LedgerEntry[];
  edits?: Record<string, LedgerEdit<LedgerEntry>>;
  pending?: Record<string, PendingEdit<LedgerEntry>>;
  budgetEdits?: Record<string, LedgerEdit<BudgetRecord>>;
  budgetPending?: Record<string, PendingEdit<BudgetRecord>>;
};

export function readPrivateLedger(value: unknown): PrivateLedger {
  const ledger = value as PrivateLedger;
  if (!ledger || !Array.isArray(ledger.entries) || !Array.isArray(ledger.accounts) || !Array.isArray(ledger.envelopes)) {
    throw new Error("The encrypted ledger is invalid.");
  }
  for (const journal of [ledger.edits, ledger.pending]) {
    if (journal === undefined) continue;
    if (!journal || typeof journal !== "object" || Array.isArray(journal)) throw new Error("The encrypted ledger is invalid.");
    for (const [id, edit] of Object.entries(journal)) {
      if (!/^[\w-]{1,100}$/.test(id) || !edit || typeof edit.revision !== "string" ||
        (edit.entry !== null && (!edit.entry || edit.entry.id !== id || !isIsoDate(edit.entry.date) ||
          typeof edit.entry.payee !== "string" || !Number.isSafeInteger(edit.entry.amountMinor)))) {
        throw new Error("The encrypted ledger contains an invalid edit.");
      }
    }
  }
  for (const journal of [ledger.budgetEdits, ledger.budgetPending]) {
    if (journal === undefined) continue;
    if (!journal || typeof journal !== "object" || Array.isArray(journal)) throw new Error("The encrypted budget journal is invalid.");
    for (const [id, edit] of Object.entries(journal)) {
      if (!edit || typeof edit.revision !== "string" || !edit.entry ||
        id !== budgetKey(edit.entry) || !validBudgetRecord(edit.entry)) throw new Error("The encrypted budget contains an invalid change.");
    }
  }
  return ledger;
}

function budgetKey(item: BudgetRecord) { return `${item.kind}:${item.id}`; }

function validBudgetRecord(item: BudgetRecord) {
  if (typeof item.id !== "string" || !/^[\w-]{1,100}$/.test(item.id)) return false;
  if (item.kind === "assignment") {
    return isIsoDate(`${item.month}-01`) && /^[\w-]{1,100}$/.test(item.categoryId) &&
      item.id === `${item.categoryId}-${item.month}` && Number.isSafeInteger(item.amountMinor) && Math.abs(item.amountMinor) <= 1e12;
  }
  return (item.kind === "account" || item.kind === "category") && typeof item.name === "string" &&
    !!item.name.trim() && item.name.length <= 100 && (item.kind !== "account" || /^[A-Z]{3}$/.test(item.currency));
}

export function editLedgerBudget(ledger: PrivateLedger, entry: BudgetRecord): PrivateLedger {
  if (!validBudgetRecord(entry)) throw new Error("Enter a valid account, envelope or assignment.");
  const id = budgetKey(entry), pending = ledger.budgetPending?.[id];
  const base = pending ? pending.base : ledger.budgetEdits?.[id]?.revision ?? null;
  return { ...ledger, budgetPending: { ...ledger.budgetPending, [id]: { revision: crypto.randomUUID(), base, entry } } };
}

export function ledgerBudgetRecords(ledger: PrivateLedger) {
  return Object.values({ ...ledger.budgetEdits, ...ledger.budgetPending }).flatMap(({ entry }) => entry ? [entry] : []);
}

export function ledgerAccounts(ledger: PrivateLedger) {
  const accounts = new Map(ledger.accounts.map((item) => [item.id,item]));
  for (const item of ledgerBudgetRecords(ledger)) {
    if (item.kind === "account") accounts.set(item.id,{id:item.id,name:item.name,currency:item.currency});
  }
  return [...accounts.values()];
}

export function ledgerHasPending(ledger: PrivateLedger) {
  return Object.keys(ledger.pending ?? {}).length > 0 || Object.keys(ledger.budgetPending ?? {}).length > 0;
}

export function migrateSharedLedger(source:PrivateLedger,cloud:PrivateLedger|undefined):PrivateLedger {
  if(!cloud) return source;
  const entries=new Map(source.entries.map(entry=>[entry.id,entry]));
  for(const entry of cloud.entries) entries.set(entry.id,{...entries.get(entry.id),...entry});
  const accounts=new Map(source.accounts.map(account=>[account.id,account]));
  for(const account of cloud.accounts) accounts.set(account.id,account);
  return {...cloud,asOf:source.asOf,totalEntries:entries.size,entries:[...entries.values()],
    accounts:[...accounts.values()],budgetEdits:{...source.budgetEdits,...cloud.budgetEdits}};
}

export function privateLedgerEntries(ledger: PrivateLedger) {
  const entries = new Map(ledger.entries.map((entry) => [entry.id, entry]));
  for (const [id, edit] of Object.entries({ ...ledger.edits, ...ledger.pending })) {
    if (edit.entry) entries.set(id, edit.entry);
    else entries.delete(id);
  }
  return [...entries.values()].sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}

export function editPrivateLedger(ledger: PrivateLedger, id: string, entry: LedgerEntry | null): PrivateLedger {
  if (entry && (!isIsoDate(entry.date) || !entry.payee.trim() || !Number.isSafeInteger(entry.amountMinor) || entry.amountMinor === 0)) {
    throw new Error("Enter a date, payee and nonzero amount.");
  }
  if (entry?.counterAccountId && (!entry.accountId || entry.accountId === entry.counterAccountId)) {
    throw new Error("Choose two different accounts for a transfer.");
  }
  const pending = ledger.pending?.[id];
  const base = pending ? pending.base : ledger.edits?.[id]?.revision ?? null;
  return { ...ledger, pending: { ...ledger.pending, [id]: { revision: crypto.randomUUID(), base, entry } } };
}

export type LedgerConflictChoice = "device" | "cloud";

function mergeJournal<T>(committed: Record<string, LedgerEdit<T>> | undefined,
  pending: Record<string, PendingEdit<T>> | undefined, choices: ReadonlyMap<string, LedgerConflictChoice>) {
  const edits = { ...committed };
  const conflicts: string[] = [];
  for (const [id, item] of Object.entries(pending ?? {})) {
    const current = Object.hasOwn(edits, id) ? edits[id] : undefined;
    if (current?.revision === item.revision) continue;
    if ((current?.revision ?? null) !== item.base) {
      const choice = choices.get(id);
      if (!choice) conflicts.push(id);
      if (choice !== "device") continue;
    }
    edits[id] = { revision: item.revision, entry: item.entry };
  }
  return { edits, conflicts };
}

export function mergePrivateLedgerEdits(cloud: PrivateLedger, device: PrivateLedger | undefined,
  choices: ReadonlyMap<string, LedgerConflictChoice> = new Map()) {
  const transactions = mergeJournal(cloud.edits, device?.pending, choices);
  const budget = mergeJournal(cloud.budgetEdits, device?.budgetPending, choices);
  return { ledger: { ...cloud, edits: transactions.edits, pending: undefined, budgetPending: undefined,
    budgetEdits: cloud.budgetEdits || device?.budgetPending ? budget.edits : undefined },
    conflicts: [...transactions.conflicts,...budget.conflicts] };
}
