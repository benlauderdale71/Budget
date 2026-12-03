import type { FilingStatus } from "./federal-tax-tables.js";
import { uniformLifetimeRmd } from "./rmd.js";

export type MarketplaceAssumptions = {
  size: number;
  eligible: boolean;
  months: number;
  benchmarkMonthlyMinor: number;
  planMonthlyMinor: number;
  povertyOverrideMinor?: number;
};

export type MedicareAssumptions = {
  months: number;
  beneficiaries: number;
  partD: boolean;
  separateLivedTogether?: boolean;
  priorMagiMinor?: number;
};

export type IraAssumptions = { birthYear: number; requiredAge: 72 | 73 | 75; basisMinor: number };

const published = {
  2026: {
    fpl: [15650, 5500],
    ptc: [[210, 210], [314, 419], [419, 660], [660, 844], [844, 996], [996, 996]],
    caps: [109000, 137000, 171000, 205000],
    separateTop: 391000,
    b: [20290, 28410, 40580, 52750, 64920, 68990],
    d: [0, 1450, 3750, 6040, 8330, 9100],
  },
  2027: {
    fpl: [15960, 5680],
    ptc: [[215, 215], [323, 430], [430, 678], [678, 866], [866, 1022], [1022, 1022]],
    caps: [112000, 141000, 177000, 212000],
    separateTop: 388000,
    b: [20940, 29310, 41880, 54440, 67000, 71180],
    d: [0, 1540, 3970, 6400, 8830, 9640],
  },
};

const bands = [100, 133, 150, 200, 250, 300, 400];
export function minimumIraDistribution(plan: IraAssumptions, year: number, previousEndingMinor: number) {
  const age = year - plan.birthYear;
  return age < plan.requiredAge ? 0 : uniformLifetimeRmd(previousEndingMinor, Math.min(age, 120)).amountMinor;
}

export function premiumTaxCredit(coverage: MarketplaceAssumptions, year: number, magiMinor: number, projectionFactor: number) {
  const table = published[year === 2026 ? 2026 : 2027];
  const poverty = coverage.povertyOverrideMinor ?? Math.round((table.fpl[0] + (coverage.size - 1) * table.fpl[1]) * 100 * projectionFactor);
  const ratio = 100 * (magiMinor / poverty);
  const premiums = coverage.planMonthlyMinor * coverage.months;
  if (!coverage.eligible || ratio < 100 || ratio > 400) return { creditMinor: 0, premiums, povertyPercent: ratio };
  const band = bands.findIndex((threshold, index) => index < bands.length - 1 && ratio >= threshold && (ratio < bands[index + 1] || index === 5));
  const [first, last] = table.ptc[band];
  const rateBps = first + (last - first) * (ratio - bands[band]) / (bands[band + 1] - bands[band]);
  const monthlyContribution = magiMinor * rateBps / 120000;
  const creditMinor = Math.min(premiums, Math.round(Math.max(0, coverage.benchmarkMonthlyMinor - monthlyContribution) * coverage.months));
  return { creditMinor, premiums, povertyPercent: ratio };
}

export function medicarePremium(coverage: MedicareAssumptions, year: number, filing: FilingStatus, magiMinor: number, projectionFactor: number) {
  const table = published[year === 2026 ? 2026 : 2027];
  const joint = filing === "joint";
  const threshold = (dollars: number) => Math.round(dollars * 100 * projectionFactor);
  const caps = table.caps.map((value) => threshold(value * (joint ? 2 : 1)));
  const cappedIndex = caps.findIndex((value) => magiMinor <= value);
  let band = cappedIndex >= 0 ? cappedIndex : magiMinor < threshold(joint ? 750000 : 500000) ? 4 : 5;
  if (filing === "separate" && coverage.separateLivedTogether) {
    band = magiMinor <= caps[0] ? 0 : magiMinor < threshold(table.separateTop) ? 4 : 5;
  }
  const premium = table.b[band] + (coverage.partD ? table.d[band] : 0);
  const count = coverage.months * coverage.beneficiaries * projectionFactor;
  return { costMinor: Math.round(premium * count), surchargeMinor: Math.round((premium - table.b[0]) * count) };
}
