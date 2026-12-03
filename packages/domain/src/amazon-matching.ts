import { daysBetween } from "./dates.js";
import type { CommerceRecord, MatchableTransaction } from "./operations.js";

type OrderRow = CommerceRecord["rows"][number];
export type ChargeGroup = { key: string; rowKeys: string[]; transactionIds: string[] };
type Candidate = MatchableTransaction & { distance: number; amazon: boolean };

export function amazonCharges(rows: OrderRow[], transactions: MatchableTransaction[]): Candidate[] {
  const [first] = rows;
  if (!first || rows.some((row) => row.currency !== first.currency || Math.sign(row.amountMinor) !== Math.sign(first.amountMinor))) return [];
  const total = rows.reduce((sum, row) => sum + row.amountMinor, 0);
  return transactions.flatMap((txn) => {
    if (txn.currency !== first.currency || Math.sign(txn.amountMinor) !== Math.sign(total) || Math.abs(txn.amountMinor) > Math.abs(total)) return [];
    const distance = Math.min(...rows.map((row) => Math.abs(daysBetween(row.date, txn.date))));
    const { id, date, currency, amountMinor, payee } = txn;
    return distance > 10 ? [] : [{ id, date, currency, amountMinor, payee, distance, amazon: /amazon|amzn/i.test(payee) }];
  }).sort((a, b) => Number(b.amazon) - Number(a.amazon) || a.distance - b.distance || a.id.localeCompare(b.id));
}

export function amazonChargeSuggestions(rows: OrderRow[], transactions: MatchableTransaction[]) {
  const total = rows.reduce((sum, row) => sum + row.amountMinor, 0);
  const candidates = amazonCharges(rows, transactions).slice(0, 60);
  const likely = candidates.filter((row) => row.amazon).slice(0, 24);
  const suggestions: string[][] = candidates.filter((row) => row.amountMinor === total).slice(0, 6).map((row) => [row.id]);
  for (const [a, first] of likely.entries()) {
    if (suggestions.length >= 8) break;
    for (let b = a + 1; b < likely.length && suggestions.length < 8; b++) {
      const second = likely[b];
      const remainder = total - first.amountMinor - second.amountMinor;
      if (!remainder) suggestions.push([first.id, second.id]);
      else {
        const third = likely.slice(b + 1).find((row) => row.amountMinor === remainder);
        if (third) suggestions.push([first.id, second.id, third.id]);
      }
    }
  }
  return { candidates, suggestions };
}

export function amazonGroupError(rows: OrderRow[], transactions: MatchableTransaction[]) {
  if (!rows.length || !transactions.length) return "Select order rows and at least one posted charge.";
  if (amazonCharges(rows, transactions).length !== transactions.length
    || rows.some((row) => !transactions.some((txn) => Math.abs(daysBetween(row.date, txn.date)) <= 10))) {
    return "Use posted charges within ten days. All selected rows and charges must have the same currency and direction.";
  }
  const originals = rows.reduce((sum, row) => sum + row.amountMinor, 0);
  if (transactions.reduce((sum, txn) => sum + txn.amountMinor, 0) !== originals) return "The selected order rows and bank charges must add up exactly.";
  return null;
}
