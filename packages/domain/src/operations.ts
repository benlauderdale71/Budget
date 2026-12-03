import { addMonths, daysBetween, isIsoDate } from "./dates.js";
import { divRoundHalfAway, minorFactor, multiplyDecimalByMinor } from "./money.js";
import { spendingContributions } from "./reports.js";
import type { EngineInput } from "./types.js";
import type { ChargeGroup } from "./amazon-matching.js";

export type TaxRecord = {
  kind: "tax-mapping";
  year: number;
  accountId: string;
  mappings: Array<{ key: string; source: "category" | "code" | "income"; sourceId: string; form: string; line: string; label: string }>;
};

export function taxWorksheet(input: EngineInput, value: TaxRecord, visible: ReadonlySet<string>) {
  const rules = new Map(value.mappings.map((row) => [`${row.source}:${row.sourceId}`, row]));
  const buckets = new Map(input.buckets.map((row) => [row.id, row.name]));
  const accounts = new Map(input.accounts.map((row) => [row.id, row.name]));
  const lines = input.transactions.flatMap((txn) => {
    if (txn.deleted || txn.excludeFromReports || txn.bankStatus !== "posted" || txn.date > input.asOf || !txn.date.startsWith(`${value.year}-`) || !visible.has(txn.accountId) || (value.accountId && value.accountId !== txn.accountId) || txn.currency !== input.currency) return [];
    const income = txn.type === "income";
    const splits = income ? (txn.splits.length ? txn.splits.flatMap((row, index) => row.role === "income" ? [{ index, bucketId: row.bucketId, amountMinor: Math.abs(row.amountMinor) }] : []) : [{ index: 0, bucketId: null, amountMinor: Math.abs(txn.amountMinor) }]) : spendingContributions(txn);
    return splits.map((part) => {
      const code = txn.splits[part.index]?.taxCode || txn.taxCode || "";
      const mapping = (code ? rules.get(`code:${code}`) : undefined) ?? (part.bucketId ? rules.get(`category:${part.bucketId}`) : undefined) ?? (income ? rules.get("income:") : undefined);
      return { id: txn.id, split: part.index + 1, date: txn.date, payee: txn.payee, account: accounts.get(txn.accountId) ?? "", category: buckets.get(part.bucketId ?? "") ?? "", code,
        kind: income ? "income" as const : "expense" as const, amountMinor: part.amountMinor, form: mapping?.form ?? "", line: mapping?.line ?? "", label: mapping?.label ?? "" };
    });
  }).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id) || a.split - b.split);
  const groups = new Map<string, { form: string; line: string; label: string; kind: "income" | "expense"; amountMinor: number; count: number }>();
  let unmapped = 0;
  for (const row of lines) {
    if (!row.form) { unmapped++; continue; }
    const id = JSON.stringify([row.form, row.line, row.label, row.kind]);
    const group = groups.get(id) ?? { form: row.form, line: row.line, label: row.label, kind: row.kind, amountMinor: 0, count: 0 };
    group.amountMinor += row.amountMinor;
    group.count++;
    groups.set(id, group);
  }
  return { year: value.year, currency: input.currency, unmapped, lines, groups: [...groups.values()] };
}

export type RentalRecord = {
  kind: "rental";
  location: string;
  currency: string;
  leases: Array<{ key: string; unit: string; tenant: string; firstDue: string; ends: string; rentMinor: number }>;
  entries: Array<{ key: string; lease: string; date: string; rentDue: string; kind: "rent" | "expense" | "deposit" | "deposit-return"; amountMinor: number; description: string }>;
  jobs: Array<{ key: string; title: string; due: string; status: "open" | "scheduled" | "closed" }>;
};

export function rentalStatement(value: RentalRecord, year: number, today: string) {
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const posted = value.entries.filter((row) => row.date <= today);
  const period = posted.filter((row) => row.date >= start && row.date <= end);
  const allocated = new Map<string, number>();
  for (const entry of posted) {
    if (entry.kind !== "rent") continue;
    const key = `${entry.lease}:${entry.rentDue}`;
    allocated.set(key, (allocated.get(key) ?? 0) + entry.amountMinor);
  }
  const rentRoll = value.leases.flatMap((lease) => {
    if (!isIsoDate(lease.firstDue) || !isIsoDate(lease.ends) || lease.ends < start || lease.firstDue > end) return [];
    const firstYear = Number(lease.firstDue.slice(0, 4));
    const offset = Math.max(0, (year - firstYear) * 12 + 1 - Number(lease.firstDue.slice(5, 7)));
    const scheduled = [];
    for (let i = offset; i < offset + 12; i++) {
      const date = addMonths(lease.firstDue, i);
      if (date > end || date > lease.ends) break;
      const paidMinor = allocated.get(`${lease.key}:${date}`) ?? 0;
      scheduled.push({ lease: lease.key, unit: lease.unit, tenant: lease.tenant, date, scheduledMinor: lease.rentMinor, paidMinor, unpaidMinor: Math.max(0, lease.rentMinor - paidMinor) });
    }
    return scheduled;
  });
  const sum = (kind: RentalRecord["entries"][number]["kind"], rows = period) => rows.reduce((total, row) => total + (row.kind === kind ? row.amountMinor : 0), 0);
  const through = posted.filter((row) => row.date <= end);
  const rentReceivedMinor = sum("rent");
  const expenseMinor = sum("expense");
  return {
    rentRoll, period, rentReceivedMinor, expenseMinor, operatingCashMinor: rentReceivedMinor - expenseMinor,
    overdueMinor: rentRoll.reduce((sum, row) => sum + (row.date < today ? row.unpaidMinor : 0), 0),
    depositsHeldMinor: sum("deposit", through) - sum("deposit-return", through),
  };
}

export function rentalRecordError(value: RentalRecord, today: string) {
  const leases = new Map(value.leases.map((lease) => [lease.key, lease]));
  if (value.leases.some((lease) => lease.ends < lease.firstDue)) return "Choose a lease end on or after the first rent date.";
  const deposits = new Map<string, number>();
  for (const entry of [...value.entries].sort((a, b) => a.date.localeCompare(b.date) || Number(a.kind === "deposit-return") - Number(b.kind === "deposit-return"))) {
    if (entry.date > today) return "Record cash activity only after it occurs.";
    if (entry.kind === "expense") continue;
    const lease = leases.get(entry.lease);
    if (!lease) return "Choose an existing lease for every rent and deposit entry.";
    if (entry.kind === "rent") {
      if (entry.rentDue < lease.firstDue || entry.rentDue > lease.ends) return "Assign rent to an installment within its lease.";
      const offset = (Number(entry.rentDue.slice(0, 4)) - Number(lease.firstDue.slice(0, 4))) * 12 + Number(entry.rentDue.slice(5, 7)) - Number(lease.firstDue.slice(5, 7));
      if (addMonths(lease.firstDue, offset) !== entry.rentDue) return "Assign rent to the scheduled monthly due date.";
    } else {
      const balance = (deposits.get(entry.lease) ?? 0) + (entry.kind === "deposit" ? entry.amountMinor : -entry.amountMinor);
      if (balance < 0) return "A deposit return cannot exceed the amount held for that lease.";
      deposits.set(entry.lease, balance);
    }
  }
  return null;
}

export type CommerceRecord = {
  kind: "commerce";
  provider: "amazon" | "venmo";
  rows: Array<{ key: string; reference: string; orderId?: string; date: string; currency: string; amountMinor: number; description: string; transactionId: string; venmo?: VenmoDetails }>;
  groups?: ChargeGroup[];
};

type VenmoDetails = { from?: string; to?: string; type?: string; fundingSource?: string; destination?: string; feeMinor?: number };
type CommerceColumn = "reference" | "date" | "amount" | "currency" | "description" | "status" | "orderId" | "from" | "to" | "type" | "fundingSource" | "destination" | "fee";
export type CommerceColumns = Record<"reference" | "date" | "amount" | "currency" | "description" | "status", number> & Partial<Record<CommerceColumn, number>>;
export type MatchableTransaction = { id: string; date: string; currency: string; amountMinor: number; payee: string };

export function commerceReference(row: Pick<CommerceRecord["rows"][number], "reference" | "orderId" | "amountMinor">, provider: CommerceRecord["provider"]) {
  return provider === "amazon" ? JSON.stringify([row.orderId === row.reference ? "" : row.orderId ?? "", row.reference, Math.sign(row.amountMinor)]) : row.reference;
}

export type WalletBook = { kind: "wallet-book"; wallets: Array<{ key: string; label: string; chain: "bitcoin" | "solana" | "ethereum"; address: string; tokenAddress?: string }> };
export type FundReview = { kind: "fund-review"; assessments: Array<{ key: string; holdingId: string; expenseBps: number | null; stressBps: number | null; source: string;
  constituents?: Array<{ symbol: string; weightBps: number }>; profileObservedAt?: string }> };

export function portfolioCoverage(positions: Array<{ holdingId: string; symbol: string; marketValueMinor: number | null }>, review: FundReview) {
  const assessments = new Map(review.assessments.map((item) => [item.holdingId, item]));
  const symbols = new Map<string, bigint>();
  const constituents = new Map<string, bigint>();
  let total = 0n, feeCoverage = 0n, expense = 0n, stressCoverage = 0n, shock = 0n, underlyingCoverage = 0n;
  for (const { holdingId, symbol, marketValueMinor } of positions) {
    if (marketValueMinor == null || !Number.isSafeInteger(marketValueMinor) || marketValueMinor <= 0) continue;
    const value = BigInt(marketValueMinor);
    const detail = assessments.get(holdingId);
    total += value;
    symbols.set(symbol, (symbols.get(symbol) ?? 0n) + value);
    for (const row of detail?.constituents ?? []) {
      const exposure = value * BigInt(row.weightBps);
      constituents.set(row.symbol, (constituents.get(row.symbol) ?? 0n) + exposure);
      underlyingCoverage += exposure;
    }
    if (detail?.expenseBps != null && Number.isInteger(detail.expenseBps)) {
      feeCoverage += value;
      expense += value * BigInt(detail.expenseBps);
    }
    if (detail?.stressBps != null && Number.isInteger(detail.stressBps)) {
      stressCoverage += value;
      shock += value * BigInt(detail.stressBps);
    }
  }
  function safe(value: bigint) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  }
  return {
    totalMinor: safe(total), annualFeeMinor: feeCoverage ? safe(divRoundHalfAway(expense, 10_000n)) : null,
    feeBps: feeCoverage ? safe(divRoundHalfAway(expense, feeCoverage)) : null,
    feeCoverageBps: total ? safe(divRoundHalfAway(feeCoverage * 10_000n, total)) : null,
    stressChangeMinor: stressCoverage ? safe(divRoundHalfAway(shock, 10_000n)) : null,
    stressCoverageBps: total ? safe(divRoundHalfAway(stressCoverage * 10_000n, total)) : null,
    underlyingCoverageBps: total ? safe(divRoundHalfAway(underlyingCoverage, total)) : null,
    underlying: [...constituents.entries()].map(([symbol, weighted]) => ({ symbol, weightBps: Number(divRoundHalfAway(weighted, total)) }))
      .sort((a, b) => b.weightBps - a.weightBps || a.symbol.localeCompare(b.symbol)),
    concentration: [...symbols.entries()].map(([symbol, value]) => ({ symbol, weightBps: Number(divRoundHalfAway(value * 10_000n, total)) }))
      .sort((a, b) => b.weightBps - a.weightBps || a.symbol.localeCompare(b.symbol)),
  };
}

export function isPublicWalletAddress(chain: WalletBook["wallets"][number]["chain"], address: string) {
  if (chain === "ethereum") return /^0x[0-9a-fA-F]{40}$/.test(address);
  if (chain === "solana") return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  return /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address) || /^bc1[qp][023456789acdefghjklmnpqrstuvwxyz]{11,71}$/.test(address);
}

export function isWalletAsset(chain: WalletBook["wallets"][number]["chain"], address: string, tokenAddress?: string) {
  return isPublicWalletAddress(chain, address) && (!tokenAddress || (chain !== "bitcoin" && isPublicWalletAddress(chain, tokenAddress)));
}

export function walletAssetKey(chain: WalletBook["wallets"][number]["chain"], address: string, tokenAddress = "") {
  const identity = `${chain}:${address}:${tokenAddress}`;
  return chain === "ethereum" ? identity.toLowerCase() : identity;
}

export function formatChainUnits(raw: string, decimals: number) {
  const value = BigInt(raw);
  const factor = 10n ** BigInt(decimals);
  const absolute = value < 0n ? -value : value;
  const fraction = String(absolute % factor).padStart(decimals, "0").replace(/0+$/, "");
  return `${value < 0n ? "-" : ""}${absolute / factor}${fraction ? `.${fraction}` : ""}`;
}

function statementNumber(value: string, currency: string) {
  const number = value.trim().replace(/[\s,$£€]/g, "").replace(/^\((.+)\)$/, "-$1").replace(/^\+/, "");
  if (!/^-?\d+(\.\d+)?$/.test(number)) throw new Error("Use a decimal amount.");
  const parsed = multiplyDecimalByMinor(number, minorFactor(currency));
  if (!Number.isSafeInteger(parsed) || Math.abs(parsed) > 1e13) throw new Error("Enter an amount in range.");
  return parsed;
}

export function maskPaymentReference(value: string) {
  return value.replace(/\d(?:[ -]?\d){7,}/g, (match) => `•••• ${match.replace(/\D/g, "").slice(-4)}`);
}

export function commerceCsvRows(rows: string[][], columns: CommerceColumns, provider: CommerceRecord["provider"], currency: string, positiveRefunds = false) {
  const output: CommerceRecord["rows"] = [];
  const references = new Set<string>();
  const errors: Array<{ row: number; message: string }> = [];
  let ignored = 0;
  let duplicate = 0;
  for (const [index, row] of rows.entries()) {
    const cell = (key: CommerceColumn) => row[columns[key] ?? -1]?.trim() || "";
    const reference = cell("reference");
    if (!reference) { ignored++; continue; }
    try {
      const status = cell("status").toLowerCase();
      if (status && !["complete", "completed", "posted", "shipped", "delivered", "settled", "fulfilled", "refunded", "closed"].includes(status)) { ignored++; continue; }
      const dayText = cell("date");
      const iso = dayText.match(/^\d{4}-\d{2}-\d{2}(?=$|[T ])/);
      const us = dayText.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?=$| )/);
      const date = iso?.[0] ?? (us ? `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}` : "");
      if (!isIsoDate(date)) throw new Error("Use an ISO or U.S. date.");
      const unit = (cell("currency") || currency).toUpperCase();
      if (!/^[A-Z]{3}$/.test(unit)) throw new Error("Use a three-letter currency.");
      const parsed = statementNumber(cell("amount"), unit);
      if (!parsed) throw new Error("Enter a nonzero amount.");
      const amountMinor = provider === "amazon" ? positiveRefunds ? Math.abs(parsed) : -parsed : parsed;
      if (reference.length > 150) throw new Error("Shorten the source reference.");
      const orderId = provider === "amazon" ? cell("orderId") || undefined : undefined;
      if (orderId && orderId.length > 150) throw new Error("Shorten the order ID.");
      const identity = commerceReference({ reference, orderId, amountMinor }, provider);
      if (references.has(identity)) { duplicate++; continue; }
      const details: VenmoDetails = {};
      if (provider === "venmo") {
        for (const key of ["from", "to", "type", "fundingSource", "destination"] as const) {
          const detail = cell(key);
          if (detail) details[key] = (key === "fundingSource" || key === "destination" ? maskPaymentReference(detail) : detail).slice(0, 150);
        }
        const fee = cell("fee");
        if (fee && !/^(?:[-—]|n\/?a)$/i.test(fee)) details.feeMinor = Math.abs(statementNumber(fee, unit));
      }
      references.add(identity);
      output.push({ key: `row-${index + 1}`, reference, ...(orderId ? { orderId } : {}), date, currency: unit, amountMinor,
        description: cell("description").slice(0, 500), transactionId: "", ...(Object.keys(details).length ? { venmo: details } : {}) });
    } catch (error) { errors.push({ row: index + 1, message: error instanceof Error ? error.message : "Invalid row." }); }
  }
  return { output, errors, ignored, duplicate };
}

export function commerceCandidates(row: CommerceRecord["rows"][number], provider: CommerceRecord["provider"], ledger: MatchableTransaction[]) {
  const merchant = provider === "amazon" ? /amazon|amzn/i : /venmo/i;
  return ledger.flatMap((txn) => {
    if (txn.amountMinor !== row.amountMinor || txn.currency !== row.currency) return [];
    const distance = Math.abs(daysBetween(row.date, txn.date));
    return distance <= 10 ? [{ id: txn.id, date: txn.date, amountMinor: txn.amountMinor, currency: txn.currency, payee: txn.payee, distance, merchantMatch: merchant.test(txn.payee) }] : [];
  }).sort((a, b) => Number(b.merchantMatch) - Number(a.merchantMatch) || a.distance - b.distance || a.id.localeCompare(b.id)).slice(0, 10);
}
