import { historicalMixError, replayHistoricalMix, type HistoricalMix } from "./historical-stress.js";
export { historicalMixError, replayHistoricalMix, stressFunds, stressFirstYear, stressLastYear, type HistoricalMix } from "./historical-stress.js";

export type PlanYearOverride = {
  key: string;
  year: number;
  incomeMinor?: number;
  spendingMinor?: number;
  healthcareMinor?: number;
  subsidyMinor?: number;
  deductionMinor?: number;
  traditionalDrawMinor?: number;
  conversionMinor?: number;
  oneTimeMinor?: number;
};

export type LongPlan = {
  kind: "long-plan";
  currency: string;
  startYear: number;
  years: number;
  retirementYear: number;
  cashMinor: number;
  investmentsMinor: number;
  traditionalMinor: number;
  rothMinor: number;
  debtMinor: number;
  annualDebtPaymentMinor: number;
  debtBps: number;
  workingIncomeMinor: number;
  retirementIncomeMinor: number;
  livingMinor: number;
  healthMinor: number;
  postRetirementHealthMinor: number;
  reserveMinor: number;
  growthBps: number;
  inflationBps: number;
  stateTaxBps: number;
  terminalTaxBps: number;
  deductionMinor: number;
  brackets: Array<{ key: string; startsMinor: number; rateBps: number }>;
  overrides: PlanYearOverride[];
  history: Array<{ year: number; returnBps: number; inflationBps: number }>;
  historicalMix?: HistoricalMix;
};

export function longPlanError(plan: LongPlan): string | null {
  if (!Number.isInteger(plan.startYear) || plan.startYear < 1900 || plan.startYear > 2200 || !Number.isInteger(plan.years) || plan.years < 1 || plan.years > 80) return "Use a start year between 1900 and 2200 and a horizon of 1 to 80 years.";
  const last = plan.startYear + plan.years - 1;
  if (last > 2200) return "End the projection by 2200.";
  if (plan.growthBps < -10000 || plan.growthBps > 50000 || plan.inflationBps < -5000 || plan.inflationBps > 15000
    || [plan.debtBps, plan.stateTaxBps, plan.terminalTaxBps, ...plan.brackets.map((row) => row.rateBps)].some((rate) => !Number.isFinite(rate) || rate < 0 || rate > 10000)) return "Enter rates within their displayed limits.";
  if (plan.brackets.length && plan.brackets[0].startsMinor !== 0) return "The first tax band must start at zero.";
  if (plan.brackets.some((row, index) => index > 0 && row.startsMinor <= plan.brackets[index - 1].startsMinor)) return "Enter tax bands in ascending threshold order.";
  if (plan.overrides.some((row) => row.year < plan.startYear || row.year > last) || new Set(plan.overrides.map((row) => row.year)).size !== plan.overrides.length) return "Use one override per year within this plan.";
  if (plan.history.some((row, index) => index > 0 && row.year !== plan.history[index - 1].year + 1)) return "Historical years must be unique, consecutive, and in ascending order.";
  if (plan.historicalMix) return historicalMixError(plan.historicalMix, plan.currency);
  return null;
}

function checked(amount: number) {
  const rounded = Math.round(amount);
  if (!Number.isSafeInteger(rounded)) throw new RangeError("The projected amounts exceed the supported range. Lower the growth, amounts, or number of years.");
  return rounded;
}

export function projectLongPlan(plan: LongPlan, options: { replay?: boolean | "mix"; conversionBand?: number } = {}) {
  const invalid = longPlanError(plan);
  if (invalid) throw new RangeError(invalid);
  let cash = plan.cashMinor, invested = plan.investmentsMinor, traditional = plan.traditionalMinor, roth = plan.rothMinor, debt = plan.debtMinor;
  let inflation = 1, unpaid = 0, taxes = 0;
  const rows = [];
  const overrides = new Map(plan.overrides.map((row) => [row.year, row]));
  const sequence = options.replay === "mix" && plan.historicalMix ? replayHistoricalMix(plan.historicalMix) : options.replay ? plan.history : undefined;
  const count = sequence ? Math.min(plan.years, sequence.length) : plan.years;
  for (let index = 0; index < count; index++) {
    const year = plan.startYear + index;
    const override = overrides.get(year);
    const history = sequence?.[index];
    const rate = (history?.returnBps ?? plan.growthBps) / 10000;
    const inflate = (minor: number) => checked(minor * inflation);
    const retired = year >= plan.retirementYear;
    invested = checked(invested * (1 + rate));
    traditional = checked(traditional * (1 + rate));
    roth = checked(roth * (1 + rate));
    const incomeMinor = override?.incomeMinor ?? inflate(retired ? plan.retirementIncomeMinor : plan.workingIncomeMinor);
    const livingMinor = override?.spendingMinor ?? inflate(plan.livingMinor);
    const grossHealth = override?.healthcareMinor ?? inflate(retired ? plan.postRetirementHealthMinor : plan.healthMinor);
    const healthMinor = Math.max(0, grossHealth - (override?.subsidyMinor ?? 0));
    const deduction = override?.deductionMinor ?? inflate(plan.deductionMinor);
    const interestMinor = checked(debt * (plan.debtBps / 10000));
    const debtDue = checked(debt + interestMinor);
    const paymentTarget = Math.min(debtDue, plan.annualDebtPaymentMinor);
    const withdrawalMinor = Math.min(traditional, override?.traditionalDrawMinor ?? 0);
    traditional -= withdrawalMinor;
    const band = options.conversionBand == null ? undefined : plan.brackets[options.conversionBand + 1];
    const room = band ? Math.max(0, inflate(band.startsMinor) + deduction - incomeMinor - withdrawalMinor) : 0;
    const convertedMinor = Math.min(traditional, options.conversionBand == null ? override?.conversionMinor ?? 0 : retired ? room : 0);
    traditional -= convertedMinor;
    roth = checked(roth + convertedMinor);
    const taxable = Math.max(0, incomeMinor + withdrawalMinor + convertedMinor - deduction);
    const progressive = plan.brackets.reduce((total, bracket, i) => {
      const next = plan.brackets[i + 1];
      const upper = next ? Math.min(taxable, inflate(next.startsMinor)) : taxable;
      return total + Math.max(0, upper - inflate(bracket.startsMinor)) * (bracket.rateBps / 10000);
    }, 0);
    const taxMinor = checked(progressive + taxable * (plan.stateTaxBps / 10000));
    const afterLiving = checked(cash + incomeMinor + withdrawalMinor + (override?.oneTimeMinor ?? 0) - livingMinor - healthMinor - taxMinor);
    const debtPaidMinor = Math.min(paymentTarget, Math.max(0, checked(afterLiving + invested)));
    debt = debtDue - debtPaidMinor;
    let remainder = checked(afterLiving - debtPaidMinor);
    if (remainder < 0) {
      const transfer = Math.min(-remainder, invested);
      remainder += transfer;
      invested -= transfer;
    }
    const unfundedMinor = checked(Math.max(0, -remainder) + paymentTarget - debtPaidMinor);
    const reserve = inflate(plan.reserveMinor);
    cash = Math.min(Math.max(0, remainder), reserve);
    invested = checked(invested + Math.max(0, remainder - reserve));
    unpaid = checked(unpaid + unfundedMinor);
    taxes = checked(taxes + taxMinor);
    const endingAfterTaxMinor = checked(cash + invested + roth + traditional * (1 - plan.terminalTaxBps / 10000) - debt);
    rows.push({ year, historicalYear: history?.year, historicalReturnBps: history?.returnBps, historicalInflationBps: history?.inflationBps,
      beginningWeights: history && "beginningWeights" in history ? history.beginningWeights as number[] : undefined,
      incomeMinor, livingMinor, healthMinor, taxMinor, debtPaidMinor, debtMinor: debt,
      withdrawalMinor, convertedMinor, cashMinor: cash, investedMinor: invested, traditionalMinor: traditional, rothMinor: roth,
      unfundedMinor, endingAfterTaxMinor });
    inflation *= 1 + (history?.inflationBps ?? plan.inflationBps) / 10000;
  }
  return { rows, taxes, unpaid, terminalAfterTaxMinor: rows.at(-1)?.endingAfterTaxMinor ?? 0 };
}

export function compareConversionBands(plan: LongPlan) {
  const baseline = projectLongPlan(plan);
  const choices = plan.brackets.slice(0, -1).map((row, band) => {
    const result = projectLongPlan(plan, { conversionBand: band });
    return { band, rateBps: row.rateBps, convertedMinor: checked(result.rows.reduce((sum, year) => sum + year.convertedMinor, 0)), ...result };
  });
  return { baseline, choices: choices.sort((a, b) => a.unpaid - b.unpaid || b.terminalAfterTaxMinor - a.terminalAfterTaxMinor) };
}
