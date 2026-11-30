export function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function divide(value: number, divisor: number, label: string) {
  requireValue(divisor !== 0, `${label} must be greater than zero for this calculation.`);
  return value / divisor;
}

export function growth(rate: number, periods: number) {
  requireValue(rate > -1, "The interest or return rate per period must be above −100%.");
  return Math.exp(periods * Math.log1p(rate));
}

export function annuity(rate: number, periods: number, beginning = false) {
  const factor = rate === 0 ? periods : Math.expm1(periods * Math.log1p(rate)) / rate;
  return factor * (beginning ? 1 + rate : 1);
}

export function periodicRate(annualPercent: number, compound: number, payments: number) {
  requireValue(annualPercent / 100 / compound > -1, "The rate per compounding period must be above −100%.");
  return Math.expm1(Math.log1p(annualPercent / 100 / compound) * compound / payments);
}

export function loanPayment(balance: number, rate: number, periods: number, balloon = 0) {
  requireValue(periods > 0 && balloon <= balance, "Enter a positive term and a balloon no larger than the loan.");
  return rate === 0 ? (balance - balloon) / periods : rate * (balance - balloon / growth(rate, periods)) / -Math.expm1(-periods * Math.log1p(rate));
}

export function payoff(balance: number, payment: number, rate: number, limit = 1200, allowBalloon = false) {
  const rows: Array<{ paid: number; interest: number; balance: number }> = [];
  if (!allowBalloon && payment <= balance * rate && balance > 0) return { rows, balance, paid: 0, interest: 0 };
  let paid = 0;
  let interest = 0;
  while (balance > 0.000001 && rows.length < limit) {
    const charge = balance * rate;
    const applied = Math.min(payment, balance + charge);
    balance = Math.max(0, balance + charge - applied);
    paid += applied;
    interest += charge;
    rows.push({ paid: applied, interest: charge, balance });
  }
  return { rows, balance, paid, interest };
}

export function presentValue(cashFlows: number[], rate: number) {
  requireValue(rate > -1, "Discount rate must be above −100% per period.");
  return cashFlows.reduceRight((sum, cash) => cash + sum / (1 + rate), 0);
}

export function cashFlowYield(cashFlows: number[]) {
  const nonzero = cashFlows.filter((value) => value !== 0);
  const signChanges = nonzero.slice(1).filter((value, index) => Math.sign(nonzero[index]) !== Math.sign(value)).length;
  requireValue(signChanges === 1, "Enter cash flows with exactly one sign change to calculate a unique rate.");
  let low = -0.9999;
  let high = 1;
  const valueAt = (rate: number) => rate < 0
    ? cashFlows.reduce((value, cash) => value * (1 + rate) + cash, 0)
    : presentValue(cashFlows, rate);
  const sign = Math.sign(valueAt(low));
  while (Math.sign(presentValue(cashFlows, high)) === sign && high < 1e6) high = high * 2 + 1;
  requireValue(Math.sign(presentValue(cashFlows, high)) !== sign, "The implied rate is outside the supported range.");
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const middle = (high + low) / 2;
    const value = valueAt(middle);
    if (value === 0) return middle;
    if (Math.sign(value) === sign) low = middle;
    else high = middle;
  }
  return (high + low) / 2;
}

export function numberList(input: string, label: string) {
  const entries = input.split(/[\n,;]/).map((entry) => entry.trim()).filter(Boolean);
  requireValue(entries.length > 0 && entries.length <= 600, `${label} needs 1 to 600 entries.`);
  const values = entries.map(Number);
  requireValue(values.every((value) => Number.isFinite(value) && Math.abs(value) <= 1e12), `${label} contains an invalid number.`);
  return values;
}

export function progressiveTax(income: number, brackets: [number, number][]) {
  requireValue(brackets.length > 0 && brackets[0][0] === 0, "Start the bracket schedule at 0.");
  let tax = 0;
  let marginal = 0;
  brackets.forEach(([start, rate], index) => {
    const next = brackets[index + 1]?.[0] ?? Infinity;
    requireValue(rate >= 0 && rate <= 100 && next > start, "Use increasing bracket thresholds and rates from 0% to 100%.");
    tax += Math.max(0, Math.min(income, next) - start) * rate / 100;
    if (income >= start) marginal = rate;
  });
  return { tax, marginal };
}

export function debtPlan(initial: Array<{ balance: number; rate: number; minimum: number }>, extra: number, avalanche: boolean) {
  const debts = initial.map((debt) => ({ ...debt }));
  const budget = extra + debts.reduce((sum, debt) => sum + debt.minimum, 0);
  let interest = 0;
  let paid = 0;
  let months = 0;
  while (months < 1200 && debts.some((debt) => debt.balance > 0.000001)) {
    let remaining = budget;
    for (const debt of debts) {
      const charge = debt.balance * debt.rate / 1200;
      interest += charge;
      debt.balance += charge;
      const minimum = Math.min(debt.minimum, debt.balance);
      debt.balance -= minimum;
      remaining -= minimum;
    }
    const ordered = debts.filter((debt) => debt.balance > 0).sort((a, b) => avalanche ? b.rate - a.rate || a.balance - b.balance : a.balance - b.balance || b.rate - a.rate);
    for (const debt of ordered) {
      const payment = Math.min(debt.balance, Math.max(0, remaining));
      debt.balance -= payment;
      remaining -= payment;
    }
    paid += budget - remaining;
    months += 1;
  }
  return { months, paid, interest, remaining: debts.reduce((sum, debt) => sum + debt.balance, 0) };
}
