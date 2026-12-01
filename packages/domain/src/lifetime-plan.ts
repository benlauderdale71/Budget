import { historicalMixError, replayHistoricalMix, type HistoricalMix } from "./historical-stress.js";
import { publishedFederalTable, type FilingStatus } from "./federal-tax-tables.js";
import { medicarePremium, minimumIraDistribution, premiumTaxCredit,
  type IraAssumptions, type MarketplaceAssumptions, type MedicareAssumptions } from "./us-retirement-benefits.js";
export { filingStatuses, publishedFederalTable, type FilingStatus } from "./federal-tax-tables.js";
export { requiredBeginningAge } from "./rmd.js";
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
  stateRateBps?: number;
  stateDeductionMinor?: number;
  magiAdjustmentMinor?: number;
  marketplace?: MarketplaceAssumptions;
  medicare?: MedicareAssumptions;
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
  federalFiling?: FilingStatus;
  rothBudget?: { first: number; last: number; extraTaxMinor: number; protectHealthBenefits?: boolean };
  ira?: IraAssumptions;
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
  if (plan.federalFiling && (plan.currency !== "USD" || !publishedFederalTable(plan.startYear, plan.federalFiling))) return "Use a published federal start year (2026 or 2027) for a USD plan.";
  const budget = plan.rothBudget;
  if (budget && (!Number.isInteger(budget.first) || !Number.isInteger(budget.last) || budget.first < plan.startYear || budget.first > budget.last ||
    budget.last > last || !Number.isSafeInteger(budget.extraTaxMinor) || budget.extraTaxMinor < 0 || budget.extraTaxMinor > 1e13)) return "Keep the Roth tax budget and its years within the plan.";
  if (plan.ira && (plan.currency !== "USD" || plan.startYear < 2022 || !Number.isInteger(plan.ira.birthYear) || plan.ira.birthYear < 1900 || plan.ira.birthYear > plan.startYear - 18 ||
    ![72, 73, 75].includes(plan.ira.requiredAge) || !Number.isSafeInteger(plan.ira.basisMinor) || plan.ira.basisMinor < 0 || plan.ira.basisMinor > plan.traditionalMinor)) {
    return "Use a U.S. plan starting in 2022 or later with an adult birth year and IRA basis within the starting traditional balance.";
  }
  for (const row of plan.overrides) {
    if (row.stateRateBps != null && (!Number.isInteger(row.stateRateBps) || row.stateRateBps < 0 || row.stateRateBps > 10000)) return "Use a state tax rate from 0 to 100%.";
    if (row.marketplace || row.medicare) {
      if (!plan.federalFiling || row.year < 2026) return "Choose the published U.S. federal filing status to model Marketplace or Medicare benefits.";
      const market = row.marketplace, medicare = row.medicare;
      if (market && (!Number.isInteger(market.size) || market.size < 1 || market.size > 20 || !Number.isInteger(market.months) || market.months < 1 || market.months > 12 ||
        market.planMonthlyMinor <= 0 || market.benchmarkMonthlyMinor <= 0 || (market.povertyOverrideMinor != null && market.povertyOverrideMinor <= 0))) {
        return "Enter household size, months of Marketplace coverage and positive monthly premiums.";
      }
      if (medicare && (!Number.isInteger(medicare.months) || medicare.months < 1 || medicare.months > 12 || !Number.isInteger(medicare.beneficiaries) ||
        medicare.beneficiaries < 1 || medicare.beneficiaries > 2 || (row.year < plan.startYear + 2 && medicare.priorMagiMinor == null))) {
        return "Enter Medicare months, beneficiaries and lookback income for years without a modeled lookback.";
      }
    }
  }
  if (plan.historicalMix) return historicalMixError(plan.historicalMix, plan.currency);
  return null;
}

function checked(amount: number) {
  const rounded = Math.round(amount);
  if (!Number.isSafeInteger(rounded)) throw new RangeError("The projected amounts exceed the supported range. Lower the growth, amounts, or number of years.");
  return rounded;
}

export function projectLongPlan(plan: LongPlan, options: { replay?: boolean | "mix"; conversionBand?: number; conversionTaxBudget?: boolean } = {}) {
  const invalid = longPlanError(plan);
  if (invalid) throw new RangeError(invalid);
  let cash = plan.cashMinor, invested = plan.investmentsMinor, traditional = plan.traditionalMinor, roth = plan.rothMinor, debt = plan.debtMinor;
  let inflation = 1, unpaid = 0, taxes = 0, iraBasis = plan.ira?.basisMinor ?? 0;
  let published: ReturnType<typeof publishedFederalTable> = null;
  let taxInflation = 1;
  let benefitInflation = 1;
  const rows = [];
  const overrides = new Map(plan.overrides.map((row) => [row.year, row]));
  const sequence = options.replay === "mix" && plan.historicalMix ? replayHistoricalMix(plan.historicalMix) : options.replay ? plan.history : undefined;
  const count = sequence ? Math.min(plan.years, sequence.length) : plan.years;
  const magiByYear = new Map<number, number>();
  for (let index = 0; index < count; index++) {
    const year = plan.startYear + index;
    const override = overrides.get(year);
    const history = sequence?.[index];
    const rate = (history?.returnBps ?? plan.growthBps) / 10000;
    const inflate = (minor: number) => checked(minor * inflation);
    const retired = year >= plan.retirementYear;
    const requiredDrawMinor = plan.ira ? minimumIraDistribution(plan.ira, year, traditional) : 0;
    invested = checked(invested * (1 + rate));
    traditional = checked(traditional * (1 + rate));
    roth = checked(roth * (1 + rate));
    const incomeMinor = override?.incomeMinor ?? inflate(retired ? plan.retirementIncomeMinor : plan.workingIncomeMinor);
    const livingMinor = override?.spendingMinor ?? inflate(plan.livingMinor);
    const grossHealth = override?.healthcareMinor ?? inflate(retired ? plan.postRetirementHealthMinor : plan.healthMinor);
    if (year <= 2027) benefitInflation = inflation;
    const benefitFactor = inflation / benefitInflation;
    if (plan.federalFiling) {
      const exact = publishedFederalTable(year, plan.federalFiling);
      if (exact) { published = exact; taxInflation = inflation; }
    }
    const taxAmount = (minor: number) => checked(minor * inflation / taxInflation);
    const deduction = override?.deductionMinor ?? taxAmount(published?.deductionMinor ?? plan.deductionMinor);
    const brackets = published?.brackets ?? plan.brackets;
    const withdrawalMinor = Math.min(traditional, Math.max(requiredDrawMinor, override?.traditionalDrawMinor ?? 0));
    const basisUsed = (amount: number) => !iraBasis || !traditional ? 0
      : Math.min(amount, iraBasis, checked(iraBasis * (amount / traditional)));
    const ordinaryFor = (conversion: number) => checked(incomeMinor + withdrawalMinor + conversion - basisUsed(withdrawalMinor + conversion));
    const magiFor = (conversion: number) => Math.max(0, checked(ordinaryFor(conversion) + (override?.magiAdjustmentMinor ?? 0)));
    const taxFor = (conversion: number) => {
      const ordinary = ordinaryFor(conversion);
      const taxable = Math.max(0, ordinary - deduction);
      const federal = brackets.reduce((total, bracket, i) => {
        const next = brackets[i + 1];
        const upper = next ? Math.min(taxable, taxAmount(next.startsMinor)) : taxable;
        return total + Math.max(0, upper - taxAmount(bracket.startsMinor)) * (bracket.rateBps / 10000);
      }, 0);
      const stateIncome = Math.max(0, ordinary - (override?.stateDeductionMinor ?? deduction));
      return checked(federal + stateIncome * ((override?.stateRateBps ?? plan.stateTaxBps) / 10000));
    };
    const interestMinor = checked(debt * (plan.debtBps / 10000));
    const debtDue = checked(debt + interestMinor);
    const paymentTarget = Math.min(debtDue, plan.annualDebtPaymentMinor);
    const band = options.conversionBand == null ? undefined : brackets[options.conversionBand + 1];
    const available = traditional - withdrawalMinor;
    const maximum = (accept: (amount: number) => boolean) => {
      let low = 0, high = available;
      while (low < high) {
        const amount = low + Math.ceil((high - low) / 2);
        if (accept(amount)) low = amount;
        else high = amount - 1;
      }
      return low;
    };
    let convertedMinor = options.conversionBand == null ? Math.min(available, override?.conversionMinor ?? 0) :
      retired && band ? maximum((amount) => ordinaryFor(amount) - deduction <= taxAmount(band.startsMinor)) : 0;
    const marketplace = override?.marketplace;
    const creditFor = (amount: number) => marketplace ? premiumTaxCredit(marketplace, year, magiFor(amount), benefitFactor).creditMinor : 0;
    const medicare = override?.medicare;
    const baselineTax = taxFor(0);
    if (options.conversionTaxBudget) {
      convertedMinor = 0;
      const budget = plan.rothBudget;
      if (budget && year >= budget.first && year <= budget.last) {
        const baseCredit = budget.protectHealthBenefits ? creditFor(0) : 0;
        const futureMedicare = budget.protectHealthBenefits ? overrides.get(year + 2)?.medicare : undefined;
        const futureFactor = benefitFactor * [index, index + 1].reduce((factor, i) => plan.startYear + i >= 2027
          ? factor * (1 + (sequence?.[i]?.inflationBps ?? plan.inflationBps) / 10000) : factor, 1);
        const surchargeFor = (amount: number) => futureMedicare && futureMedicare.priorMagiMinor == null && plan.federalFiling
          ? medicarePremium(futureMedicare, year + 2, plan.federalFiling, magiFor(amount), futureFactor).surchargeMinor : 0;
        const baseSurcharge = surchargeFor(0);
        convertedMinor = maximum((amount) => taxFor(amount) - baselineTax <= budget.extraTaxMinor &&
          (!baseCredit || creditFor(amount) >= baseCredit) && surchargeFor(amount) <= baseSurcharge);
      }
    }
    const totalDraw = withdrawalMinor + convertedMinor;
    const taxMinor = taxFor(convertedMinor);
    const magiMinor = magiFor(convertedMinor);
    magiByYear.set(year, magiMinor);
    const marketplaceCost = marketplace ? premiumTaxCredit(marketplace, year, magiMinor, benefitFactor) : undefined;
    const lookback = medicare?.priorMagiMinor ?? magiByYear.get(year - 2) ?? 0;
    const medical = medicare && plan.federalFiling ? medicarePremium(medicare, year, plan.federalFiling, lookback, benefitFactor) : undefined;
    const healthMinor = checked(Math.max(0, grossHealth - (override?.subsidyMinor ?? 0)) +
      (marketplaceCost ? marketplaceCost.premiums - marketplaceCost.creditMinor : 0) + (medical?.costMinor ?? 0));
    iraBasis -= basisUsed(totalDraw);
    traditional -= totalDraw;
    roth = checked(roth + convertedMinor);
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
    const endingAfterTaxMinor = checked(cash + invested + roth + traditional -
      (traditional - Math.min(traditional, iraBasis)) * plan.terminalTaxBps / 10000 - debt);
    rows.push({ year, historicalYear: history?.year, historicalReturnBps: history?.returnBps, historicalInflationBps: history?.inflationBps,
      beginningWeights: history && "beginningWeights" in history ? history.beginningWeights as number[] : undefined,
      incomeMinor, livingMinor, healthMinor, taxMinor, taxTableYear: published?.year, conversionTaxMinor: taxMinor - baselineTax, debtPaidMinor, debtMinor: debt,
      magiMinor, marketplaceCreditMinor: marketplaceCost?.creditMinor ?? 0, medicareSurchargeMinor: medical?.surchargeMinor ?? 0,
      requiredDrawMinor, remainingIraBasisMinor: iraBasis, withdrawalMinor, convertedMinor, cashMinor: cash, investedMinor: invested, traditionalMinor: traditional, rothMinor: roth,
      unfundedMinor, endingAfterTaxMinor });
    inflation *= 1 + (history?.inflationBps ?? plan.inflationBps) / 10000;
  }
  return { rows, taxes, unpaid, terminalAfterTaxMinor: rows.at(-1)?.endingAfterTaxMinor ?? 0 };
}

export function compareConversionBands(plan: LongPlan) {
  const baseline = projectLongPlan(plan);
  const brackets = plan.federalFiling ? publishedFederalTable(plan.startYear, plan.federalFiling)!.brackets : plan.brackets;
  const choices = brackets.slice(0, -1).map((row, band) => {
    const result = projectLongPlan(plan, { conversionBand: band });
    return { band, rateBps: row.rateBps, convertedMinor: checked(result.rows.reduce((sum, year) => sum + year.convertedMinor, 0)), ...result };
  });
  return { baseline, choices: choices.sort((a, b) => a.unpaid - b.unpaid || b.terminalAfterTaxMinor - a.terminalAfterTaxMinor) };
}
