import { categorySignals, categoryWords as words, fuelSignal, merchantText } from "./category-signals.js";
import { spendingMerchantName } from "./merchant-names.js";
import type { Bucket, Transaction } from "./types.js";

type Candidate = Pick<Transaction, "accountId" | "amountMinor" | "type" | "payee" | "originalDescription">;
type Kind = "income" | "expense";
const estimateBases = ["fallback", "learned merchant pattern", "merchant", "bank category", "fuel description", "reviewed merchant history", "account history"] as const;
export type CategoryEstimate = { bucketId: string; basis: typeof estimateBases[number] };

export function categoryEstimateStrength(basis: string): number {
  return estimateBases.findIndex(value => value === basis);
}

export function missingCategorySuggestions(buckets: Bucket[]): Bucket[] {
  const names = new Set(buckets.map(bucket => words(bucket.name)));
  const expense = ["Medical", "Pets", "Clothing", "Software", "Child Care", "Education", "Travel", "Bank Fees", "Taxes"];
  const income = ["Other Income"];
  const suggestions: Bucket[] = [];
  for (const [kind, choices] of [["expense", expense], ["income", income]] as const) {
    for (const name of choices) {
      const key = words(name);
      if (names.has(key)) continue;
      suggestions.push({ id: `suggested:${key}`, name, kind, group: kind === "income" ? "Income" : "Spending",
        flexRole: kind === "income" ? "income" : "flexible", envelopeStyle: kind === "income" ? "none" : "regular",
        rollover: kind === "income" ? "none" : "both" });
    }
  }
  return suggestions;
}

function kindOf(txn: Candidate): Kind | undefined {
  if (txn.type === "income" && txn.amountMinor > 0) return "income";
  if (["expense", "fee"].includes(txn.type) && txn.amountMinor < 0) return "expense";
}

export function canEstimateCategory(txn: Transaction, revisit = false): boolean {
  const kind = kindOf(txn);
  return !!kind && txn.reviewStatus === "needs_review"
    && txn.bankStatus === "posted" && !txn.deleted && !txn.categoryLockedByUser && !txn.counterAccountId
    && !txn.excludeFromReports && !txn.locked && !txn.reconciled
    && !txn.accountId.startsWith("redacted:")
    && (!txn.splits.length || (txn.splits.length === 1 && (!txn.splits[0].bucketId || (revisit && !!txn.tags?.includes("category-estimate")))
      && txn.splits[0].role === kind && txn.splits[0].amountMinor === Math.abs(txn.amountMinor)));
}

export function canEstimateImportedCategory(txn: Transaction, revisit = false): boolean {
  return !!(txn.importBatchId || txn.providerTransactionId) && canEstimateCategory(txn, revisit);
}

// Merchant correction rules persist these keys. Keep their original normalization.
const correctionWords = (value: string) => value.normalize("NFKC").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function warehouseKey(txn:Candidate) {
  const description=correctionWords(txn.payee+" "+(txn.originalDescription??""));
  const brand=/\bsams(?:\s*club(?:gas|fuel)?|\s+(?:gas|fuel))\b/.test(description) ? "samsclub" : /\b(costco|walmart|kroger)\b/.exec(description)?.[1];
  const fuel=/\b(?:fuel|gas|gasoline|pump)\b|samsclub(?:gas|fuel)/.test(description);
  return brand ? {brand,fuel} : undefined;
}
function merchantKeys(txn: Candidate) {
  const warehouse=warehouseKey(txn);
  if(warehouse) return [warehouse.fuel ? "fuel:"+warehouse.brand : warehouse.brand];
  const raw = [txn.payee, txn.originalDescription ?? ""]
    .map(value => correctionWords(value).replace(/^(?:(?:pos|debit card|checkcard|check card|card purchase|purchase|point of sale)\s+)+/, "")
      .replace(/\s+(?:store\s+)?\d{3,}(?:\s.*)?$/, ""));
  const brands = [txn.payee, txn.originalDescription ?? ""].map(value => correctionWords(spendingMerchantName(value)));
  const keys = [...new Set([...raw, ...brands])].filter(key => /[a-z]{3}/.test(key)
    && !/^(?:unknown merchant|unknown|imported|check(?: \d+)?|withdrawal|deposit|transfer|ach|debit|credit|payment)$/.test(key));
  const isFuel = keys.some(key => /\b(?:gas|fuel|pay at (?:the )?pump)\b/.test(key));
  // Keep fuel purchases at warehouse clubs distinct from their regular store purchases.
  return keys.map(key => isFuel ? `fuel:${key}` : key);
}

const financialMovement = /\b(?:transfer|xfer|credit card payment|card payment|payment thank you|p2p|peer to peer|zelle|venmo|cash app|atm withdrawal|cash withdrawal|cash advance|cash deposit|payment from wallet|reversal|chargeback)\b/;
const balanceMovement = /^(?:online payment|mobile payment|payment received|remote deposit|mobile deposit|check deposit|deposit|withdrawal|cash|check(?: \d+)?|payment|ach|ach debit|ach credit)$/;

function isMovement(descriptors: string[], label = ""): boolean {
  return [label, ...descriptors].some(text => financialMovement.test(text) || balanceMovement.test(text)
    || /^loan payments? (?:credit card|other payment)/.test(text)
    || /\brefund\b/.test(text) && !/\btax (?:ref|refund)\b/.test(text));
}

function evidenceKeys(txn: Candidate): string[] {
  const legacyKeys = merchantKeys(txn);
  if (warehouseKey(txn)) return legacyKeys;
  const names = [txn.payee, txn.originalDescription ?? ""].map(merchantText).filter(name => (
    /[a-z]{3}/.test(name) && !/^(?:unknown merchant|unknown|imported|debit|credit|online|pending)$/.test(name)
  ));
  const fuel = legacyKeys.some(key => key.startsWith("fuel:"));
  return [...new Set([...names.map(name => fuel ? "fuel:" + name : name), ...legacyKeys])];
}

function merchantPattern(key: string): string | undefined {
  if (key.includes(":")) return;
  const [first, second, third] = merchantText(key).split(" ");
  if (!first || !second || !/^[a-z]+$/.test(first) || !/^[a-z]+$/.test(second) || first.length + second.length < 8
    || /^(?:the|first|united|national|city|county|state|university|bank|department|family|general|savings|online|mobile|bankcard|check|card|debit|credit|payment|purchase)$/.test(first)
    || /^(?:of|the|and|inc|llc|com|pos|ach|payment)$/.test(second)) return;
  return second.length < 3 && third ? [first, second, third].join(" ") : [first, second].join(" ");
}

type Votes = Map<string, Map<string, number>>;
function recordVotes(history: Votes, keys: string[], bucketId: string) {
  for (const key of new Set(keys)) {
    const counts = history.get(key) ?? new Map<string, number>();
    counts.set(bucketId, (counts.get(bucketId) ?? 0) + 1);
    history.set(key, counts);
  }
}

function historyChoice(history: Votes, keys: string[], minimum: number, unanimous: boolean) {
  const votes = keys.map(key => history.get(key)).filter(votes => votes !== undefined);
  const winners = votes.map(counts => {
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    return [...counts].find(([, count]) => count >= minimum && (unanimous ? count === total : count * 2 > total))?.[0];
  });
  const winner = winners[0];
  return { hasHistory: votes.length > 0, bucketId: winner && winners.every(value => winner === value) ? winner : undefined };
}

export function importedCategoryEstimator(buckets: Bucket[], transactions: Transaction[]) {
  const active = buckets.filter(bucket => !bucket.archived && !bucket.hidden && !bucket.systemRole);
  const byId = new Map(active.map(bucket => [bucket.id, bucket]));
  const byName = new Map<string, Bucket[]>();
  for (const bucket of active) {
    const key = bucket.kind + ":" + words(bucket.name);
    const matches = byName.get(key) ?? [];
    matches.push(bucket);
    byName.set(key, matches);
  }

  const inAccount: Votes = new Map();
  const acrossAccounts: Votes = new Map();
  const patterns: Votes = new Map();
  const exactKey = (kind: Kind, key: string) => kind + ":" + key;
  const accountKey = (accountId: string, kind: Kind, key: string) => JSON.stringify([accountId, kind, key]);
  const patternKeys = (kind: Kind, keys: string[]) => [...new Set(keys.flatMap(key => {
    const pattern = merchantPattern(key);
    return pattern ? [exactKey(kind, pattern)] : [];
  }))];

  for (const txn of transactions) {
    const kind = kindOf(txn);
    if (!kind || txn.bankStatus !== "posted" || txn.deleted || txn.excludeFromReports || txn.counterAccountId
      || txn.accountId.startsWith("redacted:") || !(txn.reviewStatus === "reviewed" || txn.categoryLockedByUser)
      || txn.splits.length !== 1 || isMovement([words(txn.payee), words(txn.originalDescription ?? "")])) continue;
    const { bucketId, role, amountMinor } = txn.splits[0];
    if (!bucketId || byId.get(bucketId)?.kind !== kind || role !== kind || amountMinor !== Math.abs(txn.amountMinor)) continue;
    const keys = evidenceKeys(txn);
    recordVotes(inAccount, keys.map(key => accountKey(txn.accountId, kind, key)), bucketId);
    recordVotes(acrossAccounts, keys.map(key => exactKey(kind, key)), bucketId);
    recordVotes(patterns, patternKeys(kind, keys), bucketId);
  }

  return (txn: Candidate, bankCategory?: string, fallback?: Partial<Record<Kind, string>>): CategoryEstimate | undefined => {
    const kind = kindOf(txn);
    if (!kind) return;
    const choose = (names: readonly string[]) => {
      for (const name of names) {
        const matches = byName.get(exactKey(kind, name));
        if (matches?.length === 1) return matches[0].id;
      }
    };
    const label = words(bankCategory ?? "");
    const descriptors = [txn.payee, txn.originalDescription ?? ""];
    if (isMovement(descriptors.map(words), label)) return;

    const keys = evidenceKeys(txn);
    const local = historyChoice(inAccount, keys.map(key => accountKey(txn.accountId, kind, key)), 1, false);
    if (local.bucketId) return { bucketId: local.bucketId, basis: "account history" };
    if (local.hasHistory) return;

    const reviewed = historyChoice(acrossAccounts, keys.map(key => exactKey(kind, key)), 1, true);
    const reviewedBucket = reviewed.bucketId;
    if (reviewedBucket && keys.some(key => (acrossAccounts.get(exactKey(kind, key))?.get(reviewedBucket) ?? 0) >= 2)) {
      return { bucketId: reviewedBucket, basis: "reviewed merchant history" };
    }
    if (reviewed.hasHistory && !reviewed.bucketId) return;

    if (kind === "expense" && warehouseKey(txn)?.fuel && !fuelSignal.labels.test(label)) {
      const bucketId = choose(fuelSignal.names);
      if (bucketId) return { bucketId, basis: "fuel description" };
    }
    if (label) {
      const signal = categorySignals.find(entry => entry.labels.test(label));
      const bucketId = choose([label]) ?? choose(signal?.names ?? []);
      if (bucketId) return { bucketId, basis: "bank category" };
    }
    const merchant = descriptors.map(merchantText).filter(Boolean);
    // A clean payee is preferred over trailing processor metadata. A more specific descriptor
    // can still identify the purchase when the payee is a shared processor or a retail brand.
    const signals = merchant.map(value => categorySignals.find(entry => entry.merchant.test(value)));
    const store = categorySignals.find(entry => entry.names[0] === "shopping");
    const signal = signals.find(entry => entry && entry !== store) ?? signals.find(Boolean);
    const bucketId = choose(signal?.names ?? []);
    if (bucketId) return { bucketId, basis: "merchant" };

    const learned = historyChoice(patterns, patternKeys(kind, keys), 2, true);
    if (learned.bucketId) return { bucketId: learned.bucketId, basis: "learned merchant pattern" };
    const fallbackId = fallback?.[kind];
    if (fallbackId && byId.get(fallbackId)?.kind === kind) return { bucketId: fallbackId, basis: "fallback" };
  };
}

/** Same-account correction key. Keep warehouse fuel apart even when the identifying word follows a store number. */
export function correctionMerchant(txn: Candidate): string | undefined {
  const kind = kindOf(txn);
  if (!kind) return;
  const descriptors = [txn.payee,txn.originalDescription ?? ""].map(correctionWords);
  if (descriptors.some(s=>/\b(?:transfer|xfer|zelle|venmo|cash app|withdrawal|refund|reversal|payment thank you)\b/.test(s))) return;
  const keys = merchantKeys(txn);
  if (!keys.length) return;
  const brand = correctionWords(spendingMerchantName(txn.payee));
  const key = brand !== correctionWords(txn.payee) && keys.some(k=>k.replace(/^fuel:/,"")===brand) ? brand : keys[0].replace(/^fuel:/,"");
  const warehouse=warehouseKey(txn)?.brand;
  const fuel = descriptors.some(d=>/\b(?:fuel|gas|gasoline|pump)\b/.test(d) || /samsclub(?:gas|fuel)/.test(d));
  return [kind, warehouse ?? key, fuel ? "fuel" : "store"].join("|");
}
