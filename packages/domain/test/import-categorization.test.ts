import { describe, expect, it } from "vitest";
import { canEstimateCategory, importedCategoryEstimator, missingCategorySuggestions } from "../src/import-categorization.js";
import type { Bucket, Transaction } from "../src/types.js";

function bucket(name: string, kind: Bucket["kind"] = "expense"): Bucket {
  return { id: name, name, kind, group: "Budget", flexRole: "flexible", envelopeStyle: "regular", rollover: "both" };
}

function purchase(payee: string, overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: payee, date: "2026-12-04", type: "expense", accountId: "checking", currency: "USD", payee,
    amountMinor: -1000, bankStatus: "posted", reviewStatus: "needs_review", splits: [], ...overrides,
  };
}

function reviewed(payee: string, category: string, accountId = "checking"): Transaction {
  return purchase(payee, { accountId, reviewStatus: "reviewed", splits: [{ bucketId: category, role: "expense", amountMinor: 1000 }] });
}

describe("merchant categorization", () => {
  const buckets = [
    ...["Fuel", "Groceries", "Dining Out", "Medical", "Car Maintenance", "Electricity", "Internet", "Subscriptions",
       "Software", "Shopping", "Pets", "Insurance", "Clothing", "Fun", "Transport", "Housing"].map(name => bucket(name)),
    bucket("Paychecks", "income"), bucket("Other Income", "income"),
  ];
  it.each([
    ["PURCHASE AUTHORIZED ON 12/04 PUBLIX #1042 FLORENCE", "Groceries"],
    ["DEBIT CARD SQ *MAPLE STREET CAFE FLORENCE AL", "Dining Out"],
    ["TST*LITTLE RIVER TAQUERIA", "Dining Out"],
    ["WALGREENS #01754", "Medical"],
    ["Jiffy Lube #0342", "Car Maintenance"],
    ["ACH DEBIT ALABAMA POWER 123456789", "Electricity"],
    ["Xfinity mobile internet", "Internet"],
    ["AMZN PRIME*12345", "Subscriptions"],
    ["RECURRING OPENAI CHATGPT SUBSCR", "Software"],
    ["WM SUPERCENTER #0475", "Shopping"],
    ["COSTCO WHSE #1086", "Shopping"],
    ["Chewy.com", "Pets"],
    ["GEICO AUTO BILL", "Insurance"],
    ["Old Navy #7", "Clothing"],
    ["DEBIT CARD PURCHASE MARATHON *** 448192", "Fuel"],
    ["ACH Withdrawal Company: Firecrawl.dev Entry: Purchase", "Software"],
    ["Payment to AT&T", "Housing"],
  ])("uses the merchant on %s", (payee, expected) => {
    expect(importedCategoryEstimator(buckets, [])(purchase(payee))).toMatchObject({ bucketId: expected, basis: "merchant" });
  });

  it("uses bank enrichment with the right category and keeps warehouse fuel distinct", () => {
    const estimate = importedCategoryEstimator(buckets, [reviewed("COSTCO WHSE #1086", "Shopping")]);
    expect(estimate(purchase("Merchant example"), "FOOD_AND_DRINK_GROCERIES")).toEqual({ bucketId: "Groceries", basis: "bank category" });
    expect(estimate(purchase("Costco #1086", { originalDescription: "POS COSTCO #1086 PAY AT PUMP" }), "GENERAL_MERCHANDISE_SUPERSTORES"))
      .toEqual({ bucketId: "Fuel", basis: "fuel description" });
    expect(estimate(purchase("Direct Deposit – ADP PAYROLL", { type: "income", amountMinor: 2500 })))
      .toMatchObject({ bucketId: "Paychecks" });
  });

  it("learns from confirmed categories and keeps conflicting merchant history for review", () => {
    const better = [...buckets, bucket("Art Supplies")];
    const history = [reviewed("Riverstone Studio Supply North", "Art Supplies"), reviewed("Riverstone Studio Depot South", "Art Supplies")];
    const estimate = importedCategoryEstimator(better, history);
    expect(estimate(purchase("Riverstone Studio Cooperative"))).toEqual({ bucketId: "Art Supplies", basis: "learned merchant pattern" });
    const elsewhere = importedCategoryEstimator(better, [
      reviewed("Kroger #123", "Shopping", "other"), reviewed("Kroger #124", "Shopping", "other"),
    ]);
    expect(elsewhere(purchase("Kroger #125"))).toEqual({ bucketId: "Shopping", basis: "reviewed merchant history" });
    const conflict = importedCategoryEstimator(better, [reviewed("Kroger", "Shopping"), reviewed("Kroger", "Groceries")]);
    expect(conflict(purchase("Kroger"))).toBeUndefined();
    const unconfirmed = importedCategoryEstimator(better, history.map(txn => ({ ...txn, reviewStatus: "needs_review" })));
    expect(unconfirmed(purchase("Riverstone Studio Cooperative"))).toBeUndefined();
  });

  it("proposes named categories for known merchants without duplicating archived names", () => {
    const current = [bucket("Household"), { ...bucket("Clothing"), archived: true }];
    const missing = missingCategorySuggestions(current);
    expect(missing.some(entry => entry.name === "Clothing")).toBe(false);
    const estimate = importedCategoryEstimator([...current, ...missing], []);
    expect(estimate(purchase("Petco"))?.bucketId).toBe("suggested:pets");
    expect(estimate(purchase("Christian School Tuition"))?.bucketId).toBe("suggested:education");
    expect(estimate(purchase("Unknown purchase"))).toBeUndefined();
  });

  it("uses existing broad categories when available and leaves unknown or protected items for review", () => {
    const estimate = importedCategoryEstimator([bucket("Fun"), bucket("Transport"), { ...bucket("Dining Out"), archived: true }], []);
    expect(estimate(purchase("Taco Bell"))?.bucketId).toBe("Fun");
    expect(estimate(purchase("AutoZone"))?.bucketId).toBe("Transport");
    expect(estimate(purchase("Unknown purchase"))).toBeUndefined();
    expect(estimate(purchase("Online transfer Costco"), undefined, { expense: "Fun" })).toBeUndefined();
    expect(estimate(purchase("Payment"), "TRANSFER_OUT_ACCOUNT_TRANSFER", { expense: "Fun" })).toBeUndefined();
    expect(canEstimateCategory(purchase("Walmart", { categoryLockedByUser: true }))).toBe(false);
    expect(canEstimateCategory(purchase("Walmart", { bankStatus: "pending" }))).toBe(false);
    expect(canEstimateCategory(purchase("Walmart", { splits: [
      { bucketId: "Fun", role: "expense", amountMinor: 600 }, { bucketId: null, role: "expense", amountMinor: 400 },
    ] }))).toBe(false);
  });
});
