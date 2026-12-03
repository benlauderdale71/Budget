export const stressFunds = [
  ["g", "Government securities (G Fund)"],
  ["f", "Broad U.S. bonds (F Fund)"],
  ["c", "Large U.S. stocks (C Fund)"],
  ["s", "Small and mid-sized U.S. stocks (S Fund)"],
  ["i", "International stocks (I Fund)"],
] as const;
type Fund = typeof stressFunds[number][0];
export type HistoricalMix = {
  series: "tsp-cpi-u-2025";
  first: number;
  last: number;
  weights: Record<Fund, number>;
  rebalance: "annual" | "drift";
};

// Calendar-year TSP net fund returns (G, F, C, S, I), in basis points.
// Last column is the BLS annual-average CPI-U index scaled by 1,000.
// Sources and year mapping are documented in docs/FINANCE_EXPANSION.md.
const annual = [
  [2006, 493, 440, 1579, 1530, 2632, 86237],
  [2007, 487, 709, 554, 549, 1143, 89004],
  [2008, 375, 545, -3699, -3832, -4243, 92422],
  [2009, 297, 599, 2668, 3485, 3004, 92093],
  [2010, 281, 671, 1506, 2906, 794, 93603],
  [2011, 245, 789, 211, -338, -1181, 96558],
  [2012, 147, 429, 1607, 1857, 1862, 98556],
  [2013, 189, -168, 3245, 3835, 2213, 100000],
  [2014, 231, 673, 1378, 780, -527, 101622],
  [2015, 204, 91, 146, -292, -51, 101743],
  [2016, 182, 291, 1201, 1635, 210, 103027],
  [2017, 233, 382, 2182, 1822, 2542, 105221],
  [2018, 291, 15, -441, -926, -1343, 107791],
  [2019, 224, 868, 3145, 2797, 2247, 109745],
  [2020, 97, 750, 1831, 3185, 817, 111098],
  [2021, 138, -146, 2868, 1245, 1145, 116318],
  [2022, 298, -1283, -1813, -2626, -1394, 125626],
  [2023, 422, 558, 2625, 2530, 1838, 130797],
  [2024, 440, 133, 2496, 1693, 427, 134655],
  [2025, 444, 721, 1785, 1138, 3245, 138289],
] as const;
export const stressFirstYear = annual[0][0];
export const stressLastYear = annual.at(-1)![0];

export function historicalMixError(mix: HistoricalMix, currency: string): string | null {
  if (currency !== "USD") return "The built-in history uses USD. Upload returns in your plan currency to replay other portfolios.";
  if (mix.series !== "tsp-cpi-u-2025" || !Number.isInteger(mix.first) || !Number.isInteger(mix.last) ||
    mix.first < stressFirstYear || mix.last > stressLastYear || mix.first > mix.last) return "Choose an available range of historical years.";
  if (mix.rebalance !== "annual" && mix.rebalance !== "drift") return "Choose annual rebalancing or drifting weights.";
  const weights = stressFunds.map(([fund]) => mix.weights[fund]);
  if (weights.some((weight) => !Number.isInteger(weight) || weight < 0 || weight > 10000) ||
    weights.reduce((sum, weight) => sum + weight, 0) !== 10000) return "Historical allocation weights must add up to 100%.";
  return null;
}

export function replayHistoricalMix(mix: HistoricalMix) {
  const error = historicalMixError(mix, "USD");
  if (error) throw new RangeError(error);
  const targets = stressFunds.map(([fund]) => mix.weights[fund] / 10000);
  let weights = targets;
  return annual.flatMap(([year, g, f, c, s, i, cpi], index) => {
    if (year < mix.first || year > mix.last) return [];
    const returns = [g, f, c, s, i];
    const returnBps = weights.reduce((sum, weight, fund) => sum + weight * returns[fund], 0);
    const beginningWeights = weights;
    if (mix.rebalance === "drift") weights = weights.map((weight, fund) => weight * (10000 + returns[fund]) / (10000 + returnBps));
    const priorCpi = index ? annual[index - 1][6] : 83679;
    return [{ year, returnBps, inflationBps: ((cpi - priorCpi) / priorCpi) * 10000, beginningWeights }];
  });
}
