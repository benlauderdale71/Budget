export const filingStatuses = [
  ["single", "Single"],
  ["joint", "Married filing jointly or qualifying surviving spouse"],
  ["separate", "Married filing separately"],
  ["head", "Head of household"],
] as const;
export type FilingStatus = typeof filingStatuses[number][0];
const rates = [1000, 1200, 2200, 2400, 3200, 3500, 3700];
// IRS 2026 Form 1040-ES and Revenue Procedure 2026-35, sections 3.01 and 3.15.
const tables = {
  2026: {
    single: [16100, 12400, 50400, 105700, 201775, 256225, 640600],
    joint: [32200, 24800, 100800, 211400, 403550, 512450, 768700],
    separate: [16100, 12400, 50400, 105700, 201775, 256225, 384350],
    head: [24150, 17700, 67450, 105700, 201750, 256200, 640600],
  },
  2027: {
    single: [16600, 12800, 52025, 109125, 208325, 264550, 661375],
    joint: [33200, 25600, 104050, 218250, 416650, 529100, 793650],
    separate: [16600, 12800, 52025, 109125, 208325, 264550, 396825],
    head: [24925, 18250, 69650, 109100, 208300, 264550, 661350],
  },
} as const;

export function publishedFederalTable(year: number, filing: FilingStatus) {
  const entry = tables[year as keyof typeof tables]?.[filing];
  if (!entry) return null;
  const [deduction, ...thresholds] = entry;
  return { year, deductionMinor: deduction * 100,
    brackets: [0, ...thresholds].map((starts, index) => ({ key: `federal-${year}-${index}`, startsMinor: starts * 100, rateBps: rates[index] })) };
}
