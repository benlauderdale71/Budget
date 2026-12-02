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
};

type LedgerEdit = { revision: string; entry: LedgerEntry | null };
type PendingEdit = LedgerEdit & { base: string | null };

export type PrivateLedger = {
  asOf: string;
  currency: string;
  totalEntries: number;
  accounts: { id: string; name: string; currency: string }[];
  envelopes: { name: string; availableMinor: number }[];
  entries: LedgerEntry[];
  edits?: Record<string, LedgerEdit>;
  pending?: Record<string, PendingEdit>;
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
  return ledger;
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
  const pending = ledger.pending?.[id];
  const base = pending ? pending.base : ledger.edits?.[id]?.revision ?? null;
  return { ...ledger, pending: { ...ledger.pending, [id]: { revision: crypto.randomUUID(), base, entry } } };
}

export type LedgerConflictChoice = "device" | "cloud";

export function mergePrivateLedgerEdits(cloud: PrivateLedger, device: PrivateLedger | undefined,
  choices: ReadonlyMap<string, LedgerConflictChoice> = new Map()) {
  const edits = { ...cloud.edits };
  const conflicts: string[] = [];
  for (const [id, item] of Object.entries(device?.pending ?? {})) {
    const current = Object.hasOwn(edits, id) ? edits[id] : undefined;
    if (current?.revision === item.revision) continue;
    if ((current?.revision ?? null) !== item.base) {
      const choice = choices.get(id);
      if (!choice) conflicts.push(id);
      if (choice !== "device") continue;
    }
    edits[id] = { revision: item.revision, entry: item.entry };
  }
  return { ledger: { ...cloud, edits, pending: undefined }, conflicts };
}
