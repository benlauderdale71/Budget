import { annuity, cashFlowYield, debtPlan, divide, growth, loanPayment, numberList, payoff, periodicRate, presentValue, progressiveTax, requireValue } from "./financial-math.ts";
import { evaluateFinancialFormula } from "./financial-formula.ts";

export type Unit = "money" | "percent" | "number" | "months" | "years" | "periods";
type Result = { label: string; value: number; unit: Unit };
type NumericField = { label: string; initial: number; unit?: Unit; min?: number; max?: number; integer?: boolean; choices?: string[] };
type TextField = { label: string; initial: string; hint: string };
type Field = NumericField | TextField;
export type Calculation = { metrics: Result[]; table?: { headings: string[]; rows: number[][]; units: Unit[] }; note?: string };
export type Calculator = {
  id: string; title: string; description: string; fields: Field[];
  calculate: (input: string[]) => Calculation;
};

const money = (label: string, value: number): Result => ({ label, value, unit: "money" });
const pct = (label: string, value: number): Result => ({ label, value, unit: "percent" });
const qty = (label: string, value: number, unit: Unit = "number"): Result => ({ label, value, unit });
const metrics = (...results: Result[]): Calculation => ({ metrics: results });
const dollars = (label: string, initial: number, min = 0): NumericField => ({ label, initial, min, unit: "money" });
const percent = (label: string, initial: number, min = 0, max = 1000): NumericField => ({ label, initial, min, max, unit: "percent" });
const count = (label: string, initial: number, min = 1, max = 1200): NumericField => ({ label, initial, min, max, integer: true });
const choice = (label: string, initial: number, ...choices: string[]): NumericField => ({ ...count(label, initial, 0, choices.length - 1), choices });
const decimal = (label: string, initial: number, min = 0): NumericField => ({ label, initial, min });
const years = (label: string, initial: number, min = 0): NumericField => ({ label, initial, min, max: 100, unit: "years" });
const months = (label: string, initial: number, min = 1): NumericField => ({ ...count(label, initial, min), unit: "months" });
const signed = (label: string, initial: number) => dollars(label, initial, -1e12);
const text = (label: string, initial: string, hint: string): TextField => ({ label, initial, hint });
const list = (label: string, initial: string) => text(label, initial, "Separate amounts with a comma or a new line. Enter amounts without digit separators.");
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const monthRate = (rate: number) => rate / 1200;
const sumList = (input: string, label: string) => sum(numberList(input, label));

function readNumber(field: NumericField, raw: string) {
  const value = Number(raw);
  const min = field.min ?? -1e12;
  const max = field.max ?? 1e12;
  requireValue(raw.trim() !== "" && Number.isFinite(value) && value >= min && value <= max && (!field.integer || Number.isInteger(value)),
    `${field.label} must be ${field.integer ? "a whole number" : "a number"} from ${min.toLocaleString()} to ${max.toLocaleString()}.`);
  return value;
}

function calculator<T extends Field[]>(id: string, title: string, description: string, fields: [...T],
  run: (values: { [K in keyof T]: T[K] extends TextField ? string : number }) => Calculation): Calculator {
  return { id, title, description, fields, calculate(input) {
    const values = fields.map((field, index) => typeof field.initial === "number" ? readNumber(field as NumericField, input[index] ?? "") : input[index] ?? "");
    const result = run(values as Parameters<typeof run>[0]);
    requireValue(result.metrics.every(({ value }) => Number.isFinite(value)), "These inputs produce a result outside the supported range.");
    return result;
  } };
}

function loanSummary(balance: number, annual: number, term: number, frequency: number, extra: number, fee: number, balloon: number): Calculation {
  const rate = annual / 100 / frequency;
  const scheduled = loanPayment(balance, rate, term, balloon);
  const payment = scheduled + extra;
  const { rows } = payoff(balance, payment, rate, term, true);
  const last = rows.at(-1);
  const final = last?.balance ?? 0;
  const interest = sum(rows.map((row) => row.interest));
  const total = sum(rows.map((row) => row.paid)) + final;
  const schedule = rows.map((row, index) => {
    const residual = index === rows.length - 1 ? final : 0;
    return [index + 1, row.paid + residual, row.interest, row.paid - row.interest + residual, row.balance - residual];
  });
  return { metrics: [money("Scheduled payment", scheduled), money("Interest over term", interest), money("Final balloon", final), money("Total including upfront fees", total + fee), qty("Payments", rows.length, "periods")],
    table: { headings: ["Payment", "Amount", "Interest", "Principal", "Balance"], rows: schedule, units: ["number", "money", "money", "money", "money"] } };
}

const budget = [
  calculator("monthly-budget", "Budget surplus or shortfall", "Compare take-home income with fixed costs, variable spending, debt and savings.",
    [dollars("Take-home income", 5000), dollars("Fixed expenses", 2200), dollars("Variable expenses", 1250), dollars("Debt payments", 400), dollars("Planned savings", 500)],
    ([income, fixed, variable, debt, save]) => metrics(money("Left after allocations", income - fixed - variable - debt - save), money("Total allocated", fixed + variable + debt + save), money("Left before savings", income - fixed - variable - debt))),
  calculator("budget-split", "Budget percentage split", "Split income between needs, wants and savings using your own percentages.",
    [dollars("Take-home income", 5000), percent("Needs", 50, 0, 100), percent("Wants", 30, 0, 100), percent("Savings and extra debt", 20, 0, 100)],
    ([income, needs, wants, saving]) => metrics(money("Needs", income * needs / 100), money("Wants", income * wants / 100), money("Savings and extra debt", income * saving / 100), money("Unallocated or overallocated", income * (100 - needs - wants - saving) / 100))),
  calculator("emergency-fund", "Emergency fund and runway", "Estimate how many months your reserve covers and what it takes to reach your target.",
    [dollars("Essential monthly expenses", 3000), dollars("Monthly income available during emergency", 0), dollars("Current emergency fund", 5000), months("Target coverage", 6, 0), dollars("Monthly contribution", 350)],
    ([expenses, income, balance, target, contribution]) => {
      const need = Math.max(0, expenses - income);
      const gap = Math.max(0, target * need - balance);
      return { metrics: [money("Target reserve", target * need), money("Remaining to save", gap), ...(need > 0 ? [qty("Current coverage", balance / need, "months")] : []), ...(contribution > 0 ? [qty("Time to target", Math.ceil(gap / contribution), "months")] : [])], note: need === 0 ? "Entered emergency income covers the entered expenses." : undefined };
    }),
  calculator("net-worth", "Net worth and liquid net worth", "Add lists of financial assets, physical assets and liabilities.",
    [list("Liquid or investable assets", "15000, 42000"), list("Other assets", "210000, 12000"), list("Liabilities", "155000, 5000")],
    ([liquid, other, debt]) => {
      const assets = sumList(liquid, "Liquid assets"), property = sumList(other, "Other assets"), liabilities = sumList(debt, "Liabilities");
      requireValue(liabilities >= 0, "Enter liabilities as positive balances.");
      return metrics(money("Net worth", assets + property - liabilities), money("Liquid assets less total debt", assets - liabilities), money("Total assets", assets + property), money("Total debt", liabilities));
    }),
  calculator("savings-rate", "Savings rate", "Calculate how much of your income you save, including optional employer contributions.",
    [dollars("Income for the period", 5000), dollars("Personal contributions", 600), dollars("Employer contributions", 150)],
    ([income, savings, match]) => metrics(pct("Personal savings rate", divide(savings, income, "Income") * 100), pct("Rate including employer contributions", (savings + match) / (income + match) * 100))),
  calculator("sinking-fund", "Sinking fund payment", "Divide a future bill into any number of remaining contributions.",
    [dollars("Amount due", 1200), dollars("Already reserved", 250), count("Contributions remaining", 8)],
    ([target, saved, payments]) => metrics(money("Each contribution", Math.max(0, target - saved) / payments), money("Still needed", Math.max(0, target - saved)))),
  calculator("subscription-cost", "Subscription and recurring cost", "Convert any renewal frequency into annual, monthly and multi-year costs.",
    [dollars("Cost per billing period", 20), decimal("Payments per year", 12), years("Projection years", 5), percent("Yearly price increase", 3, -99)],
    ([price, frequency, term, increase]) => metrics(money("Current annual cost", price * frequency), money("Monthly equivalent", price * frequency / 12), money("Projected total", price * frequency * annuity(increase / 100, term)))),
  calculator("household-split", "Bill split and tip", "Split a bill, tax and tip equally or find one household member’s share.",
    [dollars("Bill before tax", 100), percent("Sales tax", 8), percent("Tip on pre-tax bill", 20), count("People splitting equally", 4), percent("Custom share", 50, 0, 100)],
    ([subtotal, tax, tip, people, share]) => {
      const total = subtotal * (1 + (tax + tip) / 100);
      return metrics(money("Total bill", total), money("Equal share per person", total / people), money("Custom share", total * share / 100));
    }),
  calculator("unit-price", "Unit price and bulk purchase", "Compare two package sizes and prices using the same unit.",
    [dollars("First price", 7.49), decimal("First quantity", 24), dollars("Second price", 11.99), decimal("Second quantity", 40)],
    ([a, aQty, b, bQty]) => {
      const first = divide(a, aQty, "First quantity"), second = divide(b, bQty, "Second quantity");
      return metrics(money("First cost per unit", first), money("Second cost per unit", second), money("Difference per unit", first - second));
    }),
  calculator("discounts", "Discounts, coupons and cash-back", "Compare sequential discounts, a coupon, sales tax and cash-back on a purchase.",
    [dollars("Original price", 200), percent("First discount", 20, 0, 100), percent("Second discount", 10, 0, 100), dollars("Additional coupon", 5), percent("Sales tax", 8), percent("Cash-back on pretax purchase", 2, 0, 100)],
    ([price, first, second, coupon, tax, rewards]) => {
      const subtotal = Math.max(0, price * (1 - first / 100) * (1 - second / 100) - coupon);
      return metrics(money("Checkout total", subtotal * (1 + tax / 100)), money("Cash-back", subtotal * rewards / 100), money("Net effective cost", subtotal * (1 + (tax - rewards) / 100)), money("Discount before tax and cash-back", price - subtotal));
    }),
];

const borrowing = [
  calculator("loan-payment", "Loan payment and amortization", "Personal, auto, boat, motorcycle, equipment, student or other fixed-rate installment loans.",
    [dollars("Amount financed", 25000), percent("Annual interest rate", 7), count("Scheduled payments", 60), count("Payments per year", 12, 1, 365), dollars("Extra per payment", 0), dollars("Upfront fees", 0), dollars("Scheduled balloon", 0)],
    ([balance, rate, term, frequency, extra, fees, balloon]) => loanSummary(balance, rate, term, frequency, extra, fees, balloon)),
  calculator("mortgage", "Mortgage and full housing payment", "Fixed-rate mortgage with property tax, homeowners insurance, PMI and association dues.",
    [dollars("Purchase price", 300000), dollars("Down payment", 60000), dollars("Financed fees", 0), percent("Annual interest rate", 6.5), months("Loan term", 360), dollars("Annual property tax", 2400), dollars("Annual insurance", 1500), dollars("Monthly mortgage insurance", 0), dollars("Monthly association dues", 0)],
    ([price, down, fees, rate, term, tax, insurance, pmi, hoa]) => {
      requireValue(down <= price, "Down payment cannot exceed the purchase price.");
      const balance = price - down + fees;
      const payment = loanPayment(balance, monthRate(rate), term);
      return metrics(money("Full monthly housing payment", payment + (tax + insurance) / 12 + pmi + hoa), money("Principal and interest", payment), money("Amount financed", balance), money("Loan interest", payment * term - balance));
    }),
  calculator("loan-affordability", "Loan and home affordability", "Find principal supported by an affordable payment. Include housing costs to estimate a home price.",
    [dollars("Monthly payment budget", 2200), dollars("Monthly taxes, insurance and dues", 450), percent("Annual rate", 6.5), months("Term", 360), dollars("Down payment", 50000)],
    ([budget, costs, rate, term, down]) => {
      const principal = Math.max(0, budget - costs) / loanPayment(1, monthRate(rate), term);
      return metrics(money("Supported principal", principal), money("Estimated purchase price", principal + down), money("Available for principal and interest", Math.max(0, budget - costs)));
    }),
  calculator("extra-payments", "Extra payments and early payoff", "Compare a fixed monthly payment with an extra principal payment.",
    [dollars("Balance", 180000), percent("Annual rate", 6.25), dollars("Current principal and interest payment", 1200), dollars("Extra monthly principal", 250)],
    ([balance, rate, payment, extra]) => {
      const a = payoff(balance, payment, monthRate(rate)), b = payoff(balance, payment + extra, monthRate(rate));
      requireValue(b.balance < 0.01, "The increased payment does not pay off this balance within 100 years.");
      return { metrics: [qty("Months with extra payment", b.rows.length, "months"), money("Interest with extra payment", b.interest), ...(a.balance < 0.01 ? [qty("Months saved", a.rows.length - b.rows.length, "months"), money("Interest saved", a.interest - b.interest)] : [])], note: a.balance >= 0.01 ? "The baseline payment does not pay off the balance within 100 years." : undefined };
    }),
  calculator("refinance", "Refinance and break-even", "Compare the remaining cost of the old loan with the new loan and closing costs.",
    [dollars("Balance remaining", 180000), percent("Current annual rate", 7), months("Current remaining term", 264), percent("New annual rate", 5.75), months("New term", 240), dollars("Cash closing costs", 3500), dollars("Financed closing costs", 0)],
    ([balance, oldRate, oldTerm, rate, term, cashFees, financedFees]) => {
      const before = loanPayment(balance, monthRate(oldRate), oldTerm), after = loanPayment(balance + financedFees, monthRate(rate), term), savings = before - after;
      return { metrics: [money("Current monthly payment", before), money("New monthly payment", after), money("Monthly savings", savings), money("Lifetime savings after fees", before * oldTerm - after * term - cashFees), ...(savings > 0 ? [qty("Simple cash-fee break-even", Math.ceil(cashFees / savings), "months")] : [])], note: "The simple break-even divides upfront cash fees by initial payment savings. Lifetime savings includes both loan terms and financed fees." };
    }),
  calculator("credit-card-payoff", "Credit card payoff", "Model a fixed monthly payment or find the payment needed by a deadline. Assumes no new purchases.",
    [dollars("Card balance", 4500), percent("Annual percentage rate", 24), dollars("Fixed monthly payment", 200), months("Desired payoff term", 18)],
    ([balance, rate, payment, term]) => {
      const plan = payoff(balance, payment, monthRate(rate));
      return { metrics: [money("Payment needed for your term", loanPayment(balance, monthRate(rate), term)), ...(plan.balance < 0.01 ? [qty("Months at your payment", plan.rows.length, "months"), money("Total interest", plan.interest), money("Total paid", plan.paid)] : [])], note: plan.balance >= 0.01 ? "The entered payment does not clear the balance within 100 years." : undefined };
    }),
  calculator("debt-strategies", "Debt snowball, avalanche and consolidation", "Compare payoff order with the same monthly budget and an optional consolidation loan.",
    [text("Debts", "4500,24,150\n11000,8,240\n2000,18,65", "One debt per line: balance, annual rate %, minimum monthly payment."), dollars("Extra monthly payment", 200), percent("Consolidation annual rate", 11), dollars("Financed consolidation fee", 250)],
    ([input, extra, consolidationRate, fee]) => {
      const rows = input.trim().split(/\r?\n/).filter((row) => row.trim() !== "");
      requireValue(rows.length > 0 && rows.length <= 100, "Enter 1 to 100 debts.");
      const debts = rows.map((row, index) => {
        const values = row.split(",");
        requireValue(values.length === 3, `Debt ${index + 1} needs a balance, rate and minimum.`);
        const [balance, rate, minimum] = values.map((value, column) => readNumber({ ...decimal(`Debt ${index + 1} ${["balance", "rate", "minimum"][column]}`, 0), max: column === 1 ? 1000 : 1e12 }, value));
        return { balance, rate, minimum };
      });
      const avalanche = debtPlan(debts, extra, true), snowball = debtPlan(debts, extra, false);
      const combined = payoff(sum(debts.map((debt) => debt.balance)) + fee, sum(debts.map((debt) => debt.minimum)) + extra, monthRate(consolidationRate));
      const results = [avalanche, snowball].flatMap((plan, index) => {
        const label = index === 0 ? "Avalanche" : "Snowball";
        return plan.remaining < 0.01 ? [qty(`${label} payoff`, plan.months, "months"), money(`${label} interest`, plan.interest)] : [money(`${label} remaining at 100 years`, plan.remaining)];
      });
      return { metrics: [...results, ...(combined.balance < 0.01 ? [qty("Consolidation payoff", combined.rows.length, "months"), money("Consolidation interest and fee", combined.interest + fee)] : [])], note: combined.balance >= 0.01 ? "The consolidation payment does not clear the balance within 100 years." : undefined };
    }),
  calculator("balance-transfer", "Credit card balance transfer", "Compare paying an existing card with transferring to a promotional rate and later rate.",
    [dollars("Balance", 6000), percent("Current rate", 24), percent("Transfer fee", 3), percent("Promo rate", 0), months("Promo duration", 15, 0), percent("Rate after promo", 24), dollars("Monthly payment", 400)],
    ([balance, rate, fee, promo, term, later, payment]) => {
      const older = payoff(balance, payment, monthRate(rate));
      const charged = balance * fee / 100;
      const intro = payoff(balance + charged, payment, monthRate(promo), term, true);
      const finish = payoff(intro.balance, payment, monthRate(later), 1200 - intro.rows.length);
      requireValue(finish.balance < 0.01, "The transfer payment does not clear the balance within 100 years.");
      return metrics(money("Fee", charged), money("Balance at promo end", intro.balance), money("Transfer cost including fee", charged + intro.interest + finish.interest), qty("Transfer payoff", intro.rows.length + finish.rows.length, "months"), ...(older.balance < 0.01 ? [money("Savings versus keeping current card", older.interest - charged - intro.interest - finish.interest)] : []));
    }),
  calculator("loan-yield", "Loan APR estimate from cash flows", "Compare what you receive after fees against all repayments, including a balloon. Reports an implied rate, which may differ from regulated APR disclosures.",
    [dollars("Net proceeds received", 10000), dollars("Regular payment", 323), count("Payments", 36, 1, 600), count("Payments per year", 12, 1, 365), dollars("Extra final payment", 0)],
    ([proceeds, payment, periods, frequency, balloon]) => {
      const flows = [proceeds, ...Array.from({ length: periods }, () => -payment)];
      flows[periods] -= balloon;
      const rate = cashFlowYield(flows);
      return metrics(pct("Nominal annualized rate", rate * frequency * 100), pct("Effective annual rate", (growth(rate, frequency) - 1) * 100), money("Total paid above proceeds", payment * periods + balloon - proceeds));
    }),
  calculator("interest-only", "Interest-only loan and HELOC", "Compare the interest-only draw period with the payment when repayment begins.",
    [dollars("Outstanding balance", 40000), percent("Draw period annual rate", 8), months("Interest-only term", 60, 0), percent("Repayment annual rate", 9), months("Repayment term", 120)],
    ([balance, first, draw, later, term]) => {
      const before = balance * monthRate(first), after = loanPayment(balance, monthRate(later), term);
      return metrics(money("Interest-only monthly payment", before), money("Repayment monthly payment", after), money("Total interest across both phases", before * draw + after * term - balance));
    }),
  calculator("adjustable-loan", "Adjustable or step-rate loan", "Model one rate change and the remaining payment at your new rate.",
    [dollars("Starting balance", 250000), percent("Initial annual rate", 5), months("Initial rate lasts", 60), months("Total loan term", 360), percent("Annual rate after reset", 7.5)],
    ([balance, first, initial, term, later]) => {
      requireValue(initial < term, "Initial rate term must be shorter than the loan term.");
      const rate = monthRate(first), payment = loanPayment(balance, rate, term);
      const resetBalance = payoff(balance, payment, rate, initial, true).balance;
      const next = loanPayment(resetBalance, monthRate(later), term - initial);
      return metrics(money("Initial payment", payment), money("Balance at reset", resetBalance), money("Payment after reset", next), money("Payment change", next - payment));
    }),
  calculator("credit-ratios", "Debt-to-income, loan-to-value and utilization", "Calculate common lending and credit ratios from your inputs.",
    [dollars("Gross monthly income", 6500), dollars("Total monthly debt payments", 2200), dollars("Loan balance", 240000), dollars("Collateral value", 300000), dollars("Revolving balance", 3500), dollars("Total revolving limit", 15000)],
    ([income, payments, balance, collateral, used, limit]) => metrics(pct("Debt-to-income", divide(payments, income, "Gross income") * 100), pct("Loan-to-value", divide(balance, collateral, "Collateral value") * 100), pct("Credit utilization", divide(used, limit, "Credit limit") * 100))),
];

const depositFields = [dollars("Starting amount", 10000), signed("Contribution per period", 250), percent("Nominal annual rate", 5, -99), years("Years", 10), count("Compounds per year", 12, 1, 365), count("Contributions per year", 12, 1, 365), choice("Contribution timing", 0, "End of period", "Beginning of period")] as const;

const saving = [
  calculator("compound-interest", "Compound interest and future value", "Project savings with configurable compound and deposit frequencies or model recurring withdrawals.", [...depositFields],
    ([initial, deposit, annual, term, compound, frequency, beginning]) => {
      const rate = periodicRate(annual, compound, frequency), periods = term * frequency;
      requireValue(Math.abs(periods - Math.round(periods)) < 0.000001, "Choose a term that yields a whole number of contribution periods.");
      const future = initial * growth(rate, periods) + deposit * annuity(rate, periods, !!beginning);
      return { metrics: [money("Future value", future), money("Net contributions including starting amount", initial + deposit * periods), money("Growth", future - initial - deposit * periods), pct("Effective annual rate", (growth(rate, frequency) - 1) * 100)], note: deposit < 0 ? "Withdrawals continue as entered even if the modeled balance goes below zero." : undefined };
    }),
  calculator("savings-goal", "Savings goal contribution", "Find the deposit needed to reach a savings goal with interest and a starting balance.",
    [dollars("Target amount", 30000), dollars("Already saved", 5000), percent("Nominal annual rate", 4, -99), count("Contribution periods", 48), count("Contributions per year", 12, 1, 365), count("Compounds per year", 12, 1, 365), choice("Contribution timing", 0, "End of period", "Beginning of period")],
    ([target, initial, annual, periods, frequency, compound, beginning]) => {
      const rate = periodicRate(annual, compound, frequency), seed = initial * growth(rate, periods);
      const required = Math.max(0, (target - seed) / annuity(rate, periods, !!beginning));
      return metrics(money("Required each contribution", required), money("Starting balance at target date", seed), money("Total new contributions", required * periods));
    }),
  calculator("time-to-goal", "Time to reach a savings goal", "Use a fixed monthly contribution and constant annual effective return.",
    [dollars("Target", 20000), dollars("Already saved", 4000), dollars("Monthly deposit", 300), percent("Effective annual return", 4, -99)],
    ([target, initial, deposit, annual]) => {
      const rate = Math.expm1(Math.log1p(annual / 100) / 12);
      let amount = initial, elapsed = 0;
      while (amount < target && elapsed < 1200) { amount = amount * (1 + rate) + deposit; elapsed += 1; }
      requireValue(amount >= target, "This goal is not reached within 100 years with the entered assumptions.");
      return metrics(qty("Time to goal", elapsed, "months"), money("Balance when reached", amount), money("New deposits", deposit * elapsed));
    }),
  calculator("apy", "APY, APR and effective rate conversion", "Convert a nominal rate to effective APY and an effective APY back to a nominal rate.",
    [percent("Nominal annual rate", 5, -99), percent("Effective annual yield", 5.12, -99), count("Compounds per year", 12, 1, 365)],
    ([nominal, effective, frequency]) => metrics(pct("Effective annual yield from nominal", periodicRate(nominal, frequency, 1) * 100), pct("Nominal annual rate from yield", Math.expm1(Math.log1p(effective / 100) / frequency) * frequency * 100))),
  calculator("simple-interest", "Simple and per-diem interest", "Calculate non-compounding interest using your own day-count convention.",
    [dollars("Principal", 10000), percent("Annual interest rate", 6), count("Elapsed days", 90, 0, 36500), count("Day-count basis", 365, 1, 366)],
    ([principal, rate, days, basis]) => {
      const charge = principal * rate / 100 / basis;
      return metrics(money("Daily interest", charge), money("Accrued interest", charge * days), money("Principal plus interest", principal + charge * days));
    }),
  calculator("cd", "CD and term deposit", "Estimate maturity value and an optional early withdrawal with a simple-interest penalty.",
    [dollars("Deposit", 10000), percent("Nominal annual rate", 4.5), count("Compounds per year", 365, 1, 365), months("Maturity term", 24), months("Early withdrawal month", 12, 0), count("Penalty days (365-day basis)", 90, 0, 3650), percent("Tax rate on positive interest", 22, 0, 100)],
    ([deposit, annual, frequency, maturity, early, penalty, tax]) => {
      requireValue(early <= maturity, "Early withdrawal timing cannot exceed maturity.");
      const rate = periodicRate(annual, frequency, 12), maturityGain = deposit * (growth(rate, maturity) - 1);
      const penaltyCost = early < maturity ? deposit * annual / 100 * penalty / 365 : 0;
      const earlyGain = deposit * (growth(rate, early) - 1) - penaltyCost;
      return metrics(money("Maturity value before tax", deposit + maturityGain), money("Maturity value after entered tax", deposit + maturityGain * (1 - tax / 100)), money("Early withdrawal penalty", penaltyCost), money("Withdrawal value after penalty and entered tax", deposit + earlyGain - Math.max(0, earlyGain) * tax / 100));
    }),
  calculator("inflation", "Inflation and purchasing power", "Translate a present amount into future nominal dollars and vice versa using a custom inflation rate.",
    [dollars("Amount", 10000), percent("Annual inflation", 3, -99), years("Years", 15)],
    ([value, rate, term]) => metrics(money("Future cost of today's amount", value * growth(rate / 100, term)), money("Today's purchasing power of future amount", value / growth(rate / 100, term)), pct("Cumulative price change", (growth(rate / 100, term) - 1) * 100))),
  calculator("education-savings", "Education and 529 savings", "Estimate future education costs with tuition inflation, existing savings and grants.",
    [dollars("Annual cost today", 22000), percent("Annual education inflation", 4, -99), count("Years until enrollment", 10, 0, 100), count("Years of school", 4, 1, 20), dollars("Annual aid in future dollars", 3000), dollars("Already saved", 10000), percent("Effective annual savings return", 5, -99)],
    ([cost, inflation, start, term, aid, savings, annual]) => {
      const rate = annual / 100;
      const atStart = sum(Array.from({ length: term }, (_, index) => Math.max(0, cost * growth(inflation / 100, start + index) - aid) / growth(rate, index)));
      const gap = Math.max(0, atStart - savings * growth(rate, start));
      return metrics(money("Needed at enrollment", atStart), money("Funding gap at enrollment", gap), ...(start > 0 ? [money("Monthly contribution needed", gap / annuity(periodicRate(annual, 1, 12), start * 12))] : []));
    }),
  calculator("present-value", "Present value and discounting", "Discount one future amount and a series of equal end-of-period payments.",
    [dollars("Future lump sum", 100000), dollars("Recurring payment", 500), percent("Discount rate per period", 0.5, -99), count("Periods", 120, 0)],
    ([future, payment, rate, term]) => {
      const discount = growth(rate / 100, term);
      return metrics(money("Present value", (future + payment * annuity(rate / 100, term)) / discount), money("Present value of lump sum", future / discount));
    }),
  calculator("doubling-time", "Investment doubling time and Rule of 72", "Compare exact doubling time with the Rule of 72 at a constant positive effective annual return.",
    [percent("Effective annual return", 6, 0.0001)],
    ([rate]) => metrics(qty("Exact doubling time", Math.LN2 / Math.log1p(rate / 100), "years"), qty("Rule of 72 estimate", 72 / rate, "years"))),
];

const investment = [
  calculator("roi", "ROI, annualized return and real return", "Compare total investment gains, annualized growth and inflation-adjusted return.",
    [dollars("Initial cost", 10000), dollars("Ending value", 14500), dollars("Distributions received", 600), dollars("Additional fees", 100), years("Years held", 5, 0.001), percent("Annual inflation", 3, -99)],
    ([start, end, distributions, fees, term, inflation]) => {
      const proceeds = end + distributions;
      const multiple = divide(proceeds, start + fees, "Initial cost plus fees"), annual = multiple ** (1 / term);
      return { metrics: [money("Gain after fees", proceeds - start - fees), pct("Total return", (multiple - 1) * 100), pct("Annualized return", (annual - 1) * 100), pct("Real annualized return", (annual / (1 + inflation / 100) - 1) * 100)], note: "Annualization treats fees as part of initial cost and distributions as received at the end. Use IRR for dated stages with equal spacing." };
    }),
  calculator("npv-irr", "Cash-flow NPV, IRR and payback", "Enter any equally spaced positive or negative cash flows. Include the time-zero cash flow first.",
    [list("Cash flows", "-10000, 3500, 4000, 4500"), percent("Discount rate per period", 8, -99), count("Periods per year", 1, 1, 365)],
    ([input, discount, frequency]) => {
      const flows = numberList(input, "Cash flows");
      const results = [money("Net present value", presentValue(flows, discount / 100)), money("Undiscounted net cash flow", sum(flows))];
      let note: string | undefined;
      try {
        const rate = cashFlowYield(flows);
        const annual = (growth(rate, frequency) - 1) * 100;
        results.push(pct("IRR per period", rate * 100));
        if (Number.isFinite(annual)) results.push(pct("Annualized effective IRR", annual));
      } catch (error) { note = error instanceof Error ? error.message : "IRR is unavailable."; }
      let cumulative = flows[0];
      if (cumulative < 0) {
        const breakeven = flows.findIndex((cash, index) => index > 0 && (cumulative += cash) >= 0);
        if (breakeven > 0) results.push(qty("First whole payback period", breakeven, "periods"));
      }
      return { metrics: results, note };
    }),
  calculator("stock-profit", "Stock, ETF and crypto trade profit", "Calculate trade proceeds, fees, return, break-even price and an optional estimated tax on gains.",
    [decimal("Shares or units", 100), dollars("Average entry price", 40), dollars("Exit price", 50), dollars("Total fees", 10), dollars("Cash distributions", 0), percent("Tax rate on positive trading gain", 15, 0, 100)],
    ([units, entry, exit, fees, distributions, rate]) => {
      const cost = units * entry + fees, gain = units * exit + distributions - cost;
      return metrics(money("Profit before entered tax", gain), money("After-tax profit", gain - Math.max(0, units * (exit - entry) - fees) * rate / 100), money("Break-even exit price", Math.max(0, divide(cost - distributions, units, "Units"))), pct("Return on cost", divide(gain, cost, "Total cost") * 100));
    }),
  calculator("portfolio-cost", "Average cost basis and dollar-cost averaging", "Enter partial shares, buy prices and optional fees for any number of purchases.",
    [text("Purchases", "10,45,1\n15,50,1\n5,42,1", "One purchase per line: units, price per unit, fee."), dollars("Current unit price", 55)],
    ([input, current]) => {
      const entries = input.trim().split(/\r?\n/).filter((line) => line.trim());
      requireValue(entries.length >= 1 && entries.length <= 600, "Enter 1 to 600 purchase rows.");
      const purchases = entries.map((line) => {
        const values = line.split(",");
        requireValue(values.length === 3, "Each line needs units, unit price and fee.");
        return values.map((value) => readNumber(decimal("Purchase value", 0), value));
      });
      const units = sum(purchases.map(([quantity]) => quantity));
      const cost = sum(purchases.map(([quantity, price, fee]) => quantity * price + fee));
      return metrics(money("Average cost per unit", divide(cost, units, "Total units")), money("Total cost basis", cost), qty("Total units", units), money("Unrealized gain or loss", units * current - cost));
    }),
  calculator("dividend", "Dividend income and yield", "Calculate income, yield on cost, current yield and approximate reinvestment at a constant yield.",
    [decimal("Shares held", 100), dollars("Price per share today", 50), dollars("Average cost per share", 42), dollars("Distribution per share per payment", 0.5), count("Payments per year", 4, 1, 365), years("Years reinvested", 10)],
    ([shares, price, cost, distribution, frequency, term]) => {
      const annual = distribution * frequency, rate = divide(distribution, price, "Current price");
      return metrics(money("Annual dividend income", shares * annual), pct("Current annualized dividend yield", rate * frequency * 100), pct("Yield on cost", divide(annual, cost, "Cost per share") * 100), money("Value after reinvestment at constant price", shares * price * growth(rate, frequency * term)));
    }),
  calculator("bond", "Bond price, yield to maturity and duration", "Price a fixed-coupon bond and estimate yield from an entered market price. Uses full coupon periods and excludes accrued interest.",
    [dollars("Face value", 1000), percent("Annual coupon", 5), percent("Requested annual yield", 6, -99), count("Remaining coupon periods", 20, 1, 600), count("Coupons per year", 2, 1, 12), dollars("Market clean price at coupon date", 950)],
    ([face, coupon, annual, term, frequency, paid]) => {
      const payment = face * coupon / 100 / frequency, rate = annual / 100 / frequency;
      const flows = Array.from({ length: term }, (_, index) => payment + (index === term - 1 ? face : 0));
      const value = presentValue([0, ...flows], rate);
      const duration = sum(flows.map((cash, index) => (index + 1) * cash / growth(rate, index + 1)));
      return metrics(money("Price at requested yield", value), pct("Current yield", divide(payment * frequency, paid, "Market price") * 100), pct("Nominal yield to maturity", cashFlowYield([-paid, ...flows]) * frequency * 100), qty("Macaulay duration", divide(duration, value, "Calculated price") / frequency, "years"));
    }),
  calculator("investment-fees", "Investment fee drag", "Compare two fund costs and find the difference in projected returns.",
    [dollars("Current investment", 25000), dollars("Annual contribution", 6000), percent("Annual gross return", 7, -95), percent("First annual fee", 0.1, 0, 100), percent("Second annual fee", 1.2, 0, 100), count("Years", 30, 1, 100)],
    ([start, deposit, gross, first, second, term]) => {
      const future = (fee: number) => { const net = (1 + gross / 100) * (1 - fee / 100) - 1; return start * growth(net, term) + deposit * annuity(net, term); };
      const a = future(first), b = future(second);
      return metrics(money("First ending value", a), money("Second ending value", b), money("Ending value difference", a - b));
    }),
  calculator("tax-equivalent-yield", "Tax-equivalent yield", "Compare taxable and tax-exempt yields at your own effective marginal rate.",
    [percent("Tax-exempt yield", 3.7), percent("Taxable yield", 5), percent("Applicable marginal tax rate", 28, 0, 99.99)],
    ([exempt, taxable, tax]) => metrics(pct("Taxable yield to match exempt yield", exempt / (1 - tax / 100)), pct("Taxable yield after entered tax", taxable * (1 - tax / 100)))),
  calculator("portfolio-return", "Portfolio weighted return and rebalancing", "Find projected weighted return and the first holding's adjustment to a target weight.",
    [list("Holding values", "20000, 10000, 5000"), list("Expected returns (%) in the same order", "7, 4, 2"), percent("Target allocation for first holding", 50, 0, 100)],
    ([balances, returns, target]) => {
      const values = numberList(balances, "Holding values"), rates = numberList(returns, "Returns");
      requireValue(values.length === rates.length && values.every((value) => value >= 0), "Use matching lists and nonnegative holding values.");
      const total = sum(values);
      return metrics(pct("Weighted expected return", divide(sum(values.map((value, index) => value * rates[index])), total, "Total value")), money("Total value", total), money("First holding buy (+) or sell (−)", total * target / 100 - values[0]));
    }),
  calculator("trade-risk", "Position size, stop-loss and reward-to-risk", "Use intended entry and exits to estimate position size. Assumes your stop executes at the entered price.",
    [dollars("Portfolio value", 20000), percent("Risk budget per trade", 1, 0, 100), dollars("Entry price", 50), dollars("Stop price", 47.5), dollars("Target price", 57.5), dollars("Estimated round-trip fee per unit", 0.05)],
    ([portfolio, fraction, entry, stop, target, fee]) => {
      requireValue((target - entry) * (entry - stop) > 0, "Place the target and stop on opposite sides of the entry.");
      const perUnit = Math.abs(entry - stop) + fee, risk = portfolio * fraction / 100;
      const units = Math.floor(risk / perUnit);
      return metrics(qty("Maximum whole units by risk", units), money("Estimated risk at stop", units * perUnit), money("Position notional", units * entry), qty("Reward-to-risk ratio", (Math.abs(target - entry) - fee) / perUnit));
    }),
  calculator("options", "Option payoff at expiration", "Model long or short calls or puts at a selected expiration price. Excludes premium financing and contract-specific margin.",
    [choice("Option type", 1, "Put", "Call"), choice("Position", 0, "Long", "Short"), dollars("Strike price", 100), dollars("Premium per share", 4), dollars("Underlying at expiration", 110), count("Contracts", 1), count("Units per contract", 100), dollars("Total fees", 2)],
    ([call, short, strike, premium, end, contracts, size, fees]) => {
      const intrinsic = Math.max(0, call ? end - strike : strike - end), direction = short ? -1 : 1;
      const breakEven = strike + (call ? 1 : -1) * (premium + direction * fees / (contracts * size));
      return metrics(money("Net profit or loss", direction * (intrinsic - premium) * contracts * size - fees), money("Intrinsic value per unit", intrinsic), money("Break-even underlying price", breakEven));
    }),
];

const property = [
  calculator("down-payment", "Down payment, closing costs and cash to close", "Estimate buyer cash needs with a percentage down payment, credits, reserves and fixed costs.",
    [dollars("Purchase price", 325000), percent("Down payment", 10, 0, 100), percent("Percentage closing costs", 3), dollars("Fixed closing costs and prepaids", 1900), dollars("Seller or lender credits", 2000), dollars("Deposit already paid", 3000), dollars("Required cash reserves", 4000)],
    ([price, downRate, closing, fixed, credits, deposit, reserve]) => {
      const down = price * downRate / 100, fees = price * closing / 100 + fixed;
      return metrics(money("Estimated cash at closing", down + fees - credits - deposit), money("Down payment", down), money("Total cash target with reserves", down + fees - credits - deposit + reserve), money("Estimated loan principal", price - down));
    }),
  calculator("home-equity", "Home equity and HELOC capacity", "Compare home value with all secured balances and your chosen loan-to-value limit.",
    [dollars("Home value", 325000), dollars("First mortgage balance", 220000), dollars("Other secured debt", 15000), percent("Maximum combined LTV", 80, 0, 100)],
    ([value, first, other, limit]) => metrics(money("Home equity", value - first - other), money("Possible additional borrowing", Math.max(0, value * limit / 100 - first - other)), pct("Current combined LTV", divide(first + other, value, "Home value") * 100))),
  calculator("rent-vs-buy", "Rent vs. buy", "Compare ending wealth at the same horizon. Invest upfront and monthly cash-flow differences at your chosen return.",
    [dollars("Home price", 300000), dollars("Down payment", 60000), dollars("Buyer closing costs", 8000), percent("Mortgage rate", 6.3), months("Loan term", 360), dollars("Initial monthly rent", 1800), dollars("Initial monthly owner costs beyond mortgage", 650), percent("Annual rent growth", 3, -99), percent("Annual owner cost growth", 3, -99), percent("Annual home appreciation", 3, -99), percent("Effective annual investment return", 5, -99), percent("Selling costs", 6, 0, 100), months("Comparison horizon", 120)],
    ([price, down, fees, mortgage, term, rent, ownerCost, rentGrowth, costGrowth, appreciation, opportunity, saleCost, horizon]) => {
      requireValue(down <= price, "Down payment cannot exceed the purchase price.");
      const principal = price - down, loanRate = monthRate(mortgage), investRate = periodicRate(opportunity, 1, 12);
      const payment = loanPayment(principal, loanRate, term);
      const plan = payoff(principal, payment, loanRate, Math.min(term, horizon), true);
      let renterFund = down + fees, buyerFund = 0;
      for (let month = 0; month < horizon; month += 1) {
        const year = Math.floor(month / 12);
        const difference = ownerCost * growth(costGrowth / 100, year) + (plan.rows[month]?.paid ?? 0) - rent * growth(rentGrowth / 100, year);
        renterFund = renterFund * (1 + investRate) + Math.max(0, difference);
        buyerFund = buyerFund * (1 + investRate) + Math.max(0, -difference);
      }
      const equity = price * growth(appreciation / 100, horizon / 12) * (1 - saleCost / 100) - (horizon >= term ? 0 : plan.balance);
      return { metrics: [money("Renter ending investment value", renterFund), money("Buyer ending value after sale", buyerFund + equity), money("Buyer advantage (+) or disadvantage (−)", buyerFund + equity - renterFund)], note: "Uses nominal cash flows and excludes taxes on home gains and investments. Monthly maintenance, insurance and property taxes belong in owner costs." };
    }),
  calculator("rental-property", "Rental property cash flow and cap rate", "Enter vacancy, operating expenses, debt service and invested cash to compare rental returns.",
    [dollars("Property market value", 250000), dollars("Scheduled monthly rent", 2100), percent("Vacancy", 5, 0, 100), dollars("Annual operating expenses", 6500), dollars("Annual debt service", 11200), dollars("Cash invested", 55000)],
    ([value, rent, vacancy, expenses, debt, cash]) => {
      const noi = rent * 12 * (1 - vacancy / 100) - expenses;
      return metrics(money("Net operating income", noi), money("Monthly cash flow after debt", (noi - debt) / 12), pct("Capitalization rate", divide(noi, value, "Property value") * 100), pct("Cash-on-cash return", divide(noi - debt, cash, "Cash invested") * 100), ...(debt > 0 ? [qty("Debt service coverage", noi / debt)] : []));
    }),
  calculator("home-sale", "Home sale proceeds and break-even", "Subtract the payoff, concessions, commission and closing costs from your intended sale price.",
    [dollars("Sale price", 320000), dollars("Mortgage and lien payoffs", 204000), percent("Commission and percentage costs", 6, 0, 99.99), dollars("Other closing costs and concessions", 5500), dollars("Cash proceeds target", 100000)],
    ([price, mortgage, rate, fees, target]) => metrics(money("Estimated net proceeds before tax", price * (1 - rate / 100) - mortgage - fees), money("Sale price required for your target", (mortgage + fees + target) / (1 - rate / 100)))),
  calculator("property-flip", "Property flip, rehab and maximum offer", "Work backward from resale proceeds, carrying costs and your target profit.",
    [dollars("Expected resale price", 250000), dollars("Purchase price", 160000), dollars("Repairs and contingency", 30000), dollars("Acquisition, financing and holding costs", 18000), percent("Resale closing costs", 7, 0, 100), dollars("Profit target", 27000)],
    ([sale, purchase, rehab, fees, saleRate, target]) => {
      const available = sale * (1 - saleRate / 100) - rehab - fees;
      return metrics(money("Estimated pretax profit", available - purchase), money("Maximum offer at profit target", available - target), pct("Return on total invested cost", divide(available - purchase, purchase + rehab + fees, "Total invested cost") * 100));
    }),
  calculator("vehicle-lease", "Vehicle lease payment", "Estimate lease depreciation, finance charge and tax using an editable money factor and residual.",
    [dollars("Negotiated price", 34000), dollars("Fees added to lease", 900), dollars("Capitalized cost reduction", 2500), dollars("Residual value", 20500), months("Term", 36), decimal("Money factor", 0.002), percent("Tax on monthly payment", 8, 0, 100), dollars("Additional upfront costs", 500)],
    ([price, fees, down, residual, term, factor, tax, upfront]) => {
      const adjusted = price + fees - down;
      requireValue(adjusted >= residual, "Adjusted capitalized cost must be at least the residual value for this estimate.");
      const depreciation = (adjusted - residual) / term, rent = (adjusted + residual) * factor;
      const payment = (depreciation + rent) * (1 + tax / 100);
      return { ...metrics(money("Monthly payment with entered tax", payment), money("Monthly depreciation", depreciation), money("Monthly finance charge", rent), money("Total payments and upfront costs", payment * term + upfront + down)), note: "Tax is modeled on monthly payments. Your jurisdiction may tax the lease differently." };
    }),
  calculator("vehicle-ownership", "Vehicle ownership cost and depreciation", "Compare purchase and resale value, financing interest, fuel, insurance and other ownership costs.",
    [dollars("Purchase price", 30000), dollars("Resale value", 15000), dollars("Total financing interest and fees", 3500), years("Years owned", 5, 0.001), decimal("Annual miles or kilometers", 12000), decimal("Distance per fuel or energy unit", 32), dollars("Fuel or energy price per unit", 3.25), dollars("Annual maintenance, insurance and taxes", 2200)],
    ([price, end, interest, term, distance, efficiency, fuel, other]) => {
      const yearly = divide(distance, efficiency, "Efficiency") * fuel + other, total = price - end + interest + term * yearly;
      return metrics(money("Total ownership cost", total), money("Average monthly cost", total / (term * 12)), money("Depreciation", price - end), ...(distance > 0 ? [money("Cost per mile or kilometer", total / (distance * term))] : []));
    }),
];

const retirement = [
  calculator("retirement-projection", "Retirement savings and income projection", "Grow contributions through retirement and estimate an inflation-linked drawdown over a fixed term.",
    [dollars("Current retirement savings", 120000), dollars("Annual contribution including match", 14000), count("Years until retirement", 25, 0, 100), percent("Annual return before retirement", 7, -99), percent("Annual return in retirement", 5, -99), percent("Annual inflation", 3, -99), count("Years in retirement", 30, 1, 100), dollars("Annual reliable income in today's money", 25000)],
    ([start, savings, until, annual, retiredReturn, inflation, retiredYears, income]) => {
      const nominal = start * growth(annual / 100, until) + savings * annuity(annual / 100, until);
      const real = nominal / growth(inflation / 100, until);
      const realReturn = (1 + retiredReturn / 100) / (1 + inflation / 100) - 1;
      const draw = loanPayment(real, realReturn, retiredYears);
      return { ...metrics(money("Projected balance at retirement", nominal), money("Retirement balance in today's money", real), money("Estimated annual portfolio draw in today's money", draw), money("Total monthly income in today's money", (draw + income) / 12)), note: "Models constant returns, fixed nominal contributions and inflation-adjusted withdrawals. Portfolio value reaches zero at the end of the entered term." };
    }),
  calculator("fire", "Financial independence and FIRE target", "Estimate the portfolio needed to cover spending, then project how long reaching it would take.",
    [dollars("Annual expenses in today's money", 60000), dollars("Reliable annual income", 10000), percent("Chosen initial withdrawal rate", 4, 0.01, 100), dollars("Current invested assets", 180000), dollars("Annual real savings", 24000), percent("Real annual return", 4, -99)],
    ([expenses, income, rate, invested, deposits, growthRate]) => {
      const target = Math.max(0, expenses - income) / (rate / 100);
      let amount = invested, term = 0;
      while (amount < target && term < 100) { amount = amount * (1 + growthRate / 100) + deposits; term += 1; }
      return { metrics: [money("Portfolio target", target), money("Gap today", Math.max(0, target - invested)), ...(amount >= target ? [qty("First modeled year at goal", term, "years")] : [])], note: amount < target ? "The target is not reached within 100 years at these assumptions." : "Your chosen withdrawal rate sets the target. This calculation does not model market variability." };
    }),
  calculator("retirement-withdrawal", "Withdrawal rate and portfolio longevity", "Estimate how long a portfolio covers inflation-adjusted spending after steady income.",
    [dollars("Starting portfolio", 900000), dollars("Annual spending in today's money", 62000), dollars("Annual pension or other income", 25000), percent("Nominal investment return", 5, -99), percent("Inflation", 3, -99)],
    ([balance, spending, income, nominal, inflation]) => {
      const net = Math.max(0, spending - income), rate = (1 + nominal / 100) / (1 + inflation / 100) - 1;
      const last = payoff(balance, net, rate, 100);
      return { metrics: [money("First annual draw", net), ...(balance > 0 ? [pct("Initial withdrawal rate", net / balance * 100)] : []), ...(net > 0 && last.balance < 0.01 ? [qty("Years through final draw", last.rows.length, "years")] : [])], note: net === 0 ? "Entered income covers spending." : last.balance >= 0.01 ? "No depletion within the 100-year model." : undefined };
    }),
  calculator("employer-match", "Employer match and 401(k) contribution", "Model one employer match tier. Optionally cap your employee contributions.",
    [dollars("Annual eligible compensation", 85000), percent("Employee contribution rate", 8, 0, 100), percent("Match rate on eligible contribution", 50, 0, 1000), percent("Compensation eligible for matching", 6, 0, 100), dollars("Employee dollar limit (0 for none)", 0)],
    ([income, elected, match, cap, limit]) => {
      const own = Math.min(income * elected / 100, limit || Infinity), employer = Math.min(own, income * cap / 100) * match / 100;
      return metrics(money("Employee contribution", own), money("Employer match", employer), money("Total annual contribution", own + employer), money("Unused potential match", income * cap * match / 10000 - employer));
    }),
  calculator("roth-traditional", "Roth vs. traditional contributions", "Compare the same pretax contribution budget under your current and future tax rates.",
    [dollars("Annual pretax contribution budget", 8000), percent("Marginal tax rate today", 24, 0, 100), percent("Marginal tax rate at withdrawal", 22, 0, 100), percent("Annual investment return", 7, -99), count("Years of contributions", 25, 1, 100)],
    ([deposit, currentTax, futureTax, rate, term]) => {
      const preTax = deposit * annuity(rate / 100, term), roth = preTax * (1 - currentTax / 100), traditional = preTax * (1 - futureTax / 100);
      return { ...metrics(money("Roth after-tax value", roth), money("Traditional after-tax value", traditional), money("Roth advantage (+) or disadvantage (−)", roth - traditional)), note: "Assumes eligible contributions, qualified Roth withdrawals and the entered flat marginal rates. Account limits and employer matches are separate." };
    }),
  calculator("pension", "Pension or annuity vs. lump sum", "Compare a lump sum with the discounted value of an income stream, including an optional annual increase.",
    [dollars("Lump sum offered", 350000), dollars("Starting monthly payment", 2300), count("Payment years", 25, 1, 100), percent("Annual effective discount rate", 4, -99), percent("Annual cost-of-living increase", 2, -99), count("Years until payments start", 0, 0, 100)],
    ([lump, monthly, term, discount, increase, wait]) => {
      const rate = periodicRate(discount, 1, 12);
      const payments = Array.from({ length: term * 12 }, (_, month) => monthly * growth(increase / 100, Math.floor(month / 12)));
      const value = sum(payments.map((payment, month) => payment / growth(rate, wait * 12 + month + 1)));
      return metrics(money("Present value of income", value), money("Difference versus lump sum", value - lump), money("Undiscounted income", sum(payments)));
    }),
  calculator("benefit-break-even", "Social Security or pension claiming break-even", "Compare two benefit start dates using estimates you enter. Accepts fractional ages.",
    [decimal("Earlier claiming age", 62), dollars("Earlier monthly benefit", 1650), decimal("Later claiming age", 67), dollars("Later monthly benefit", 2350)],
    ([earlyAge, early, lateAge, late]) => {
      requireValue(lateAge > earlyAge && late > early, "The later option needs a later start age and a higher monthly benefit.");
      const missed = (lateAge - earlyAge) * 12 * early;
      return { ...metrics(qty("Undiscounted break-even age", lateAge + missed / (late - early) / 12, "years"), money("Benefits received before later start", missed), money("Extra monthly income after later start", late - early)), note: "Uses benefit estimates you supply. Taxes, cost-of-living adjustments, survivor benefits and discounting may change the comparison." };
    }),
  calculator("rmd", "Required minimum distribution estimate", "Divide the applicable prior year-end balance by the distribution factor you supply.",
    [dollars("Applicable prior year-end account balance", 400000), decimal("Distribution period from applicable table", 26.5), dollars("Qualifying withdrawals already taken", 3000)],
    ([balance, factor, taken]) => { const required = divide(balance, factor, "Distribution period"); return metrics(money("Estimated distribution", required), money("Remaining to withdraw", Math.max(0, required - taken))); }),
];

const tax = [
  calculator("income-tax", "Progressive income tax and effective tax rate", "Apply custom tax bands to taxable income after deductions, then subtract credits and prepayments.",
    [dollars("Income subject to this tax before deductions", 85000), dollars("Deductions", 15000), text("Bracket floors and percentages", "0,10\n12000,12\n49000,22\n105000,24", "Example rates only. Enter the applicable floor and rate in percent on each line, starting at 0."), dollars("Nonrefundable credits", 1000), dollars("Refundable credits", 0), dollars("Withholding and payments made", 9000)],
    ([income, deductions, bands, credit, refundable, withheld]) => {
      const lines = bands.trim().split(/\r?\n/).filter((line) => line.trim());
      requireValue(lines.length > 0 && lines.length <= 100, "Enter 1 to 100 bracket rows.");
      const brackets = lines.map((line, index): [number, number] => {
        const [floor, rate, ...extra] = line.split(",");
        requireValue(rate !== undefined && extra.length === 0, `Bracket ${index + 1} needs a floor and a rate.`);
        return [readNumber(dollars("Bracket floor", 0), floor), readNumber(percent("Bracket rate", 0, 0, 100), rate)];
      });
      const taxable = Math.max(0, income - deductions), result = progressiveTax(taxable, brackets);
      const net = Math.max(0, result.tax - credit) - refundable;
      return { ...metrics(money("Taxable income", taxable), money("Tax after credits", net), money("Estimated amount due (+) or refund (−)", net - withheld), pct("Marginal bracket rate", result.marginal), ...(income > 0 ? [pct("Effective tax rate on income", net / income * 100)] : [])), note: "Uses your entered brackets and credits. Verify the filing year, filing status and jurisdiction before entering rates." };
    }),
  calculator("paycheck", "Paycheck, take-home pay and gross-up", "Use gross pay, pretax deductions, withholding, payroll taxes and post-tax deductions for any pay frequency.",
    [dollars("Gross pay per period", 3000), dollars("Income-tax pretax deductions per period", 200), dollars("Payroll-tax pretax deductions per period", 100), percent("Effective income withholding rate", 16, 0, 100), percent("Effective payroll tax rate", 7.65, 0, 100), dollars("Post-tax deductions per period", 50), count("Pay periods per year", 26, 1, 366), dollars("Target take-home pay per period", 2400)],
    ([gross, pretax, payrollDeduction, incomeRate, payrollRate, post, frequency, target]) => {
      requireValue(payrollDeduction <= pretax, "Payroll-tax pretax deductions must be included in total pretax deductions.");
      const net = (value: number) => value - Math.min(value, pretax) - Math.max(0, value - pretax) * incomeRate / 100 - Math.max(0, value - payrollDeduction) * payrollRate / 100 - post;
      const combined = (incomeRate + payrollRate) / 100;
      const estimate = target === 0 && post === 0 ? 0 : combined < 1 ? (target + pretax * (1 - incomeRate / 100) - payrollDeduction * payrollRate / 100 + post) / (1 - combined) : null;
      return { ...metrics(money("Net pay per period", net(gross)), money("Estimated annual net pay", net(gross) * frequency), ...(estimate != null ? [money("Gross pay for take-home target", estimate)] : [])), note: "Uses effective rates you supply. It does not apply tax brackets or automatic wage caps." };
    }),
  calculator("salary-hourly", "Salary, hourly and overtime pay", "Convert hours and wages to annual, monthly and pay-period equivalents, with overtime, bonuses and unpaid weeks.",
    [dollars("Base hourly wage", 26), decimal("Regular hours per working week", 40), decimal("Overtime hours per working week", 5), decimal("Overtime multiplier", 1.5), decimal("Working weeks per year", 50), dollars("Annual bonus", 2000), count("Pay periods per year", 26, 1, 366)],
    ([wage, hours, overtime, multiplier, weeks, bonus, periods]) => {
      const total = (hours + overtime * multiplier) * wage * weeks + bonus;
      return metrics(money("Annual gross pay", total), money("Monthly average gross pay", total / 12), money("Gross per pay period", total / periods), ...((hours + overtime) * weeks > 0 ? [money("Effective gross hourly rate", total / ((hours + overtime) * weeks))] : []));
    }),
  calculator("bonus", "Bonus, commission and raise take-home", "Find your new base salary, additional gross and effective take-home using editable withholding assumptions.",
    [dollars("Current annual base salary", 72000), percent("Raise", 4, -99), dollars("Bonus", 5000), dollars("Commissionable sales", 35000), percent("Commission", 8), percent("Effective withholding on added pay", 30, 0, 100)],
    ([salary, raise, bonus, sales, commission, withholding]) => {
      const adjusted = salary * (1 + raise / 100), increase = adjusted - salary + bonus + sales * commission / 100;
      return metrics(money("New base salary", adjusted), money("Total additional gross", increase), money("Estimated additional take-home", increase * (1 - withholding / 100)));
    }),
  calculator("sales-tax", "Sales tax, VAT and reverse tax", "Calculate discounts, tax-inclusive prices and the pretax amount of a tax-inclusive total.",
    [dollars("Listed pretax price", 120), percent("Discount", 15, 0, 100), percent("Sales tax or VAT", 8), dollars("Separate tax-inclusive price to reverse", 108)],
    ([price, discount, taxRate, inclusive]) => {
      const pretax = price * (1 - discount / 100), factor = 1 + taxRate / 100, reverse = inclusive / factor;
      return metrics(money("Discounted price with tax", pretax * factor), money("Tax on discounted price", pretax * (factor - 1)), money("Pretax portion of inclusive price", reverse), money("Tax portion of inclusive price", inclusive - reverse));
    }),
  calculator("capital-gains", "Capital gains and net proceeds estimate", "Enter gain rates, offsetting losses, selling fees and your adjusted cost basis.",
    [dollars("Sale proceeds", 45000), dollars("Cost basis including acquisition fees", 30000), dollars("Selling fees", 500), dollars("Allowable loss offsets", 1500), percent("Applicable estimated gain tax rate", 15, 0, 100)],
    ([proceeds, basis, fees, losses, rate]) => {
      const gain = proceeds - fees - basis, taxable = Math.max(0, gain - losses), charge = taxable * rate / 100;
      return metrics(money("Gain or loss before offsets", gain), money("Estimated taxable gain", taxable), money("Estimated tax", charge), money("Cash proceeds after fees and tax", proceeds - fees - charge));
    }),
  calculator("self-employed-tax", "Freelance and self-employment tax reserve", "Estimate how much to reserve using separate adjustable income and self-employment assumptions.",
    [dollars("Projected revenue", 90000), dollars("Deductible expenses", 23000), percent("Net profit subject to self-employment rate", 92.35, 0, 100), percent("Effective self-employment tax rate", 15.3, 0, 100), percent("Effective income tax rate on net profit", 17, 0, 100), dollars("Estimated tax already paid", 3300), count("Remaining payments", 3, 1, 100)],
    ([revenue, expenses, applicable, se, income, paid, periods]) => {
      const profit = revenue - expenses, self = Math.max(0, profit) * applicable * se / 10000, taxEstimate = self + Math.max(0, profit) * income / 100;
      return { ...metrics(money("Business profit", profit), money("Modeled self-employment tax", self), money("Total estimated tax", taxEstimate), money("To reserve per remaining payment", Math.max(0, taxEstimate - paid) / periods)), note: "Choose effective assumptions that reflect your wage caps, other income, deductions and local rules." };
    }),
  calculator("estate", "Estate and inheritance planning estimate", "Estimate distributable estate, example tax, and one beneficiary's share with editable exemptions and expenses.",
    [dollars("Gross estate", 900000), dollars("Debts and final expenses", 80000), dollars("Other deductions and transfers", 20000), dollars("Applicable exemption", 500000), percent("Effective tax on amount above exemption", 12, 0, 100), percent("Beneficiary share", 33.33, 0, 100)],
    ([estate, debt, deductions, exempt, rate, share]) => {
      const net = Math.max(0, estate - debt - deductions), charge = Math.max(0, net - exempt) * rate / 100;
      return metrics(money("Estate after modeled tax", net - charge), money("Modeled estate tax", charge), money("Beneficiary share", (net - charge) * share / 100));
    }),
  calculator("tax-loss", "Tax-loss harvesting scenario", "Estimate a current-year tax effect with separate user-entered amounts offsetting gains and ordinary income.",
    [dollars("Loss recognized", 6000), dollars("Amount usable against gains", 4000), percent("Tax rate on gains offset", 15, 0, 100), dollars("Amount usable against ordinary income", 1500), percent("Marginal income tax rate", 22, 0, 100), dollars("Transaction and replacement costs", 50)],
    ([loss, againstGains, gainsTax, againstIncome, incomeTax, fees]) => {
      requireValue(againstGains + againstIncome <= loss, "Offsets cannot exceed the recognized loss.");
      const savings = (againstGains * gainsTax + againstIncome * incomeTax) / 100;
      return { ...metrics(money("Estimated tax savings this period", savings), money("Savings after replacement costs", savings - fees), money("Loss beyond entered offsets", loss - againstGains - againstIncome)), note: "Enter amounts eligible under the applicable rules. This calculation omits future basis effects and does not determine wash-sale eligibility." };
    }),
];

const business = [
  calculator("markup-margin", "Markup, margin and selling price", "Compare markup and margin, and work backward from a desired margin.",
    [dollars("Unit cost", 45), dollars("Selling price", 75), percent("Target gross margin", 40, -99, 99.99)],
    ([cost, price, target]) => metrics(money("Gross profit per unit", price - cost), pct("Markup on cost", divide(price - cost, cost, "Unit cost") * 100), pct("Gross margin", divide(price - cost, price, "Selling price") * 100), money("Price at target margin", cost / (1 - target / 100)))),
  calculator("break-even", "Business break-even and target profit", "Find sales volume and revenue needed given variable costs and fixed costs.",
    [dollars("Fixed costs for the period", 12000), dollars("Selling price per unit", 72), dollars("Variable cost per unit", 32), dollars("Target operating profit", 3000), count("Expected sales units", 450, 0, 1e12)],
    ([fixed, price, cost, target, volume]) => {
      const contribution = price - cost;
      requireValue(contribution > 0, "Selling price must exceed variable cost for a finite break-even.");
      const required = Math.ceil(fixed / contribution);
      return metrics(qty("Break-even units", required), money("Break-even revenue at whole units", required * price), qty("Units for target profit", Math.ceil((fixed + target) / contribution)), money("Profit at expected sales", volume * contribution - fixed));
    }),
  calculator("business-profit", "Gross profit, operating profit, EBITDA and net margin", "Build a simple income statement with separate operating costs, depreciation, interest and taxes.",
    [dollars("Revenue", 150000), dollars("Direct costs", 65000), dollars("Cash operating expenses", 45000), dollars("Depreciation and amortization", 8000), dollars("Interest expense", 3500), dollars("Income tax expense", 5000)],
    ([revenue, cogs, operating, dep, interest, taxes]) => {
      const gross = revenue - cogs, ebitda = gross - operating, net = ebitda - dep - interest - taxes;
      return metrics(money("Gross profit", gross), money("EBITDA", ebitda), money("Operating profit", ebitda - dep), money("Net profit", net), pct("Net margin", divide(net, revenue, "Revenue") * 100));
    }),
  calculator("runway", "Cash burn and runway", "Measure the period in which cash supports operating spending and your minimum reserve.",
    [dollars("Cash available", 75000), dollars("Monthly receipts", 20000), dollars("Monthly disbursements", 28000), dollars("Minimum operating reserve", 15000)],
    ([balance, receipts, disbursements, reserve]) => {
      const burn = disbursements - receipts, available = Math.max(0, balance - reserve);
      return { metrics: [money("Net monthly cash burn", burn), money("Cash available above reserve", available), ...(burn > 0 ? [qty("Estimated runway", available / burn, "months")] : [])], note: burn <= 0 ? "Entered receipts cover disbursements." : undefined };
    }),
  calculator("working-capital", "Working capital, current and quick ratios", "Measure short-term liquidity from cash, receivables and other current assets and liabilities.",
    [dollars("Cash and short-term investments", 40000), dollars("Receivables", 35000), dollars("Inventory", 22000), dollars("Other current assets", 5000), dollars("Current liabilities", 55000)],
    ([cash, invoice, inventory, other, debt]) => {
      const total = cash + invoice + inventory + other;
      return metrics(money("Working capital", total - debt), qty("Current ratio", divide(total, debt, "Current liabilities")), qty("Quick ratio", (cash + invoice) / debt), qty("Cash ratio", cash / debt));
    }),
  calculator("cash-conversion", "Inventory turnover and cash conversion cycle", "Estimate days inventory, receivable and payable using averages for the same period.",
    [dollars("Cost of goods sold", 400000), dollars("Net credit sales", 600000), dollars("Credit purchases", 380000), dollars("Average inventory", 70000), dollars("Average receivables", 45000), dollars("Average payables", 40000), count("Days in period", 365, 1, 366)],
    ([cost, sales, buys, inventory, receivables, payables, days]) => {
      const dio = divide(inventory * days, cost, "Cost of goods"), dso = divide(receivables * days, sales, "Credit sales"), dpo = divide(payables * days, buys, "Credit purchases");
      return metrics(qty("Inventory days", dio), qty("Receivable days", dso), qty("Payable days", dpo), qty("Cash conversion days", dio + dso - dpo), ...(inventory > 0 ? [qty("Inventory turns", cost / inventory)] : []));
    }),
  calculator("depreciation", "Depreciation and book value", "Compare straight-line, declining-balance with a switch to straight-line, and units-of-production depreciation.",
    [dollars("Capitalized cost", 30000), dollars("Expected salvage value", 3000), count("Useful life in years", 5, 1, 100), count("Year to report", 2, 1, 100), decimal("Declining balance factor", 2), decimal("Lifetime production units", 50000), decimal("Cumulative units used", 13000)],
    ([cost, salvage, life, year, factor, lifetime, units]) => {
      requireValue(salvage <= cost && year <= life && units <= lifetime, "Check salvage, useful life, reported year and production units.");
      const basis = cost - salvage, straight = basis / life;
      let book = cost, charge = 0;
      for (let index = 0; index < year; index += 1) { charge = Math.min(book - salvage, Math.max(book * factor / life, (book - salvage) / (life - index))); book -= charge; }
      return { ...metrics(money("Straight-line annual depreciation", straight), money("Straight-line book value", cost - straight * year), money("Declining-balance charge in selected year", charge), money("Declining-balance book value", book), money("Units-of-production book value", cost - divide(units, lifetime, "Lifetime units") * basis)), note: "Uses book depreciation assumptions. Statutory tax schedules and conventions may differ." };
    }),
  calculator("business-value", "Business valuation and enterprise value", "Estimate an enterprise value from earnings and an editable market multiple.",
    [dollars("Normalized annual EBITDA", 240000), decimal("Enterprise value multiple", 4.5), dollars("Operating cash surplus and other additions", 65000), dollars("Debt and other deductions", 220000)],
    ([earnings, multiple, cash, debt]) => metrics(money("Estimated enterprise value", earnings * multiple), money("Estimated equity value", earnings * multiple + cash - debt))),
  calculator("freelance-rate", "Freelance hourly and project pricing", "Work back from annual take-home, overhead, taxes and billable hours.",
    [dollars("Desired after-tax annual pay", 65000), dollars("Annual business overhead", 9000), percent("Effective tax on profit", 25, 0, 99.99), decimal("Annual billable hours", 1250), decimal("Project billable hours", 40), dollars("Project-specific expenses", 150)],
    ([target, overhead, taxRate, hours, project, direct]) => {
      const needed = target / (1 - taxRate / 100) + overhead, rate = divide(needed, hours, "Annual billable hours");
      return metrics(money("Minimum modeled hourly rate", rate), money("Project price at that rate", rate * project + direct), money("Annual revenue required", needed));
    }),
  calculator("invoice-discount", "Early-payment discount and factoring cost", "Compare the cash cost and simple annualized rate of accepting early payment or financing an invoice.",
    [dollars("Invoice face value", 20000), percent("Discount or factoring fee", 2, 0, 99.99), dollars("Other fees", 25), count("Days to early payment", 10, 0), count("Days to normal payment", 45)],
    ([invoice, discount, fees, early, normal]) => {
      const charge = invoice * discount / 100 + fees, received = invoice - charge;
      requireValue(normal > early && received > 0, "Normal payment must be later, and net proceeds must be positive.");
      return metrics(money("Cash received", received), money("Cost of accelerating payment", charge), pct("Simple annualized cost", charge / received * 36500 / (normal - early)));
    }),
  calculator("buy-vs-lease-equipment", "Buy vs. lease equipment", "Compare discounted ownership and lease cash flows over a common term.",
    [dollars("Purchase price", 35000), dollars("Expected resale value", 11000), dollars("Monthly ownership expenses", 175), dollars("Monthly lease payment including expenses", 750), dollars("Upfront lease fees", 1400), months("Comparison term", 60), percent("Annual effective discount rate", 6, -99)],
    ([price, resale, expense, lease, costs, term, rate]) => {
      const monthly = periodicRate(rate, 1, 12), factor = growth(monthly, term), payments = annuity(monthly, term) / factor;
      const buyCost = price + expense * payments - resale / factor, leaseCost = costs + lease * payments;
      return metrics(money("Present cost of buying", buyCost), money("Present cost of leasing", leaseCost), money("Buying savings (+) or premium (−)", leaseCost - buyCost));
    }),
];

const insurance = [
  calculator("life-insurance", "Life insurance needs and income replacement", "Estimate the coverage gap after debts, expenses, survivor income, assets and existing coverage.",
    [dollars("Annual income to replace", 65000), dollars("Reliable annual survivor income", 25000), count("Years of income replacement", 20, 0, 100), percent("Real discount rate", 2, -99), dollars("Debt, education and other lump sums", 150000), dollars("Liquid resources and current coverage", 100000)],
    ([income, survivor, term, rate, lump, coverage]) => {
      const incomeNeed = Math.max(0, income - survivor) * annuity(rate / 100, term) / growth(rate / 100, term);
      return metrics(money("Income replacement present value", incomeNeed), money("Total modeled need", lump + incomeNeed), money("Additional coverage gap", Math.max(0, lump + incomeNeed - coverage)));
    }),
  calculator("health-plan", "Health insurance plan cost comparison", "Compare two plans under one annual medical and employer contribution scenario.",
    [dollars("Expected allowed in-network charges", 6000), dollars("Plan A monthly premium", 220), dollars("Plan A deductible", 1800), percent("Plan A coinsurance after deductible", 20, 0, 100), dollars("Plan A out-of-pocket maximum", 6000), dollars("Plan A annual employer account contribution", 0), dollars("Plan B monthly premium", 150), dollars("Plan B deductible", 3500), percent("Plan B coinsurance after deductible", 25, 0, 100), dollars("Plan B out-of-pocket maximum", 7500), dollars("Plan B annual employer account contribution", 700)],
    ([claims, ap, ad, ar, am, ae, bp, bd, br, bm, be]) => {
      const cost = (premium: number, deductible: number, coinsurance: number, max: number, employer: number) => premium * 12 + Math.min(max, Math.min(deductible, claims) + Math.max(0, claims - deductible) * coinsurance / 100) - employer;
      const a = cost(ap, ad, ar, am, ae), b = cost(bp, bd, br, bm, be);
      return { ...metrics(money("Plan A net annual cost", a), money("Plan B net annual cost", b), money("Plan A minus Plan B", a - b), money("Plan A maximum modeled annual cost", ap * 12 + am - ae), money("Plan B maximum modeled annual cost", bp * 12 + bm - be)), note: "Assumes one deductible and coinsurance schedule. Separate copays, uncovered services and out-of-network billing may affect actual cost." };
    }),
  calculator("insurance-deductible", "Insurance deductible and expected claim cost", "Compare two premium and deductible options with an annual probability for one representative claim.",
    [dollars("Annual premium A", 1800), dollars("Deductible A", 500), dollars("Annual premium B", 1400), dollars("Deductible B", 1500), dollars("Covered loss if a claim occurs", 4000), percent("Annual chance of this claim", 15, 0, 100)],
    ([pa, da, pb, db, loss, chance]) => {
      const first = Math.min(da, loss), second = Math.min(db, loss), a = pa + first * chance / 100, b = pb + second * chance / 100;
      const crossover = second !== first ? (pa - pb) / (second - first) : -1;
      return metrics(money("Expected annual cost A", a), money("Expected annual cost B", b), money("A minus B if claim occurs", pa + first - pb - second), ...(crossover >= 0 && crossover <= 1 ? [pct("Break-even claim probability", crossover * 100)] : []));
    }),
  calculator("disability", "Disability income and coverage gap", "Compare after-tax benefits and other income with essential monthly expenses.",
    [dollars("Monthly income before disability", 6500), percent("Income replacement rate", 60, 0, 100), dollars("Monthly benefit cap", 5000), percent("Effective tax on benefit", 20, 0, 100), dollars("Other monthly income", 600), dollars("Essential monthly expenses", 3800), months("Waiting period", 3, 0)],
    ([income, replacement, cap, taxRate, other, expenses, wait]) => {
      const benefit = Math.min(cap, income * replacement / 100) * (1 - taxRate / 100);
      return metrics(money("Net monthly disability benefit", benefit), money("Monthly essential-expense gap", Math.max(0, expenses - other - benefit)), money("Reserve needed for waiting period", Math.max(0, expenses - other) * wait));
    }),
  calculator("long-term-care", "Long-term care funding", "Estimate future care costs, insurance offsets and reserve needed for a chosen care duration.",
    [dollars("Current monthly cost of care", 6500), percent("Annual care cost inflation", 4, -99), years("Years until care begins", 20), months("Months of care", 36), dollars("Monthly insurance benefit at time of care", 3000), months("Months before benefits begin", 3, 0), percent("Effective annual investment return", 4, -99)],
    ([cost, inflation, until, term, insured, wait, rate]) => {
      const monthly = periodicRate(rate, 1, 12);
      const charges = Array.from({ length: term }, (_, month) => Math.max(0, cost * growth(inflation / 100, until + month / 12) - (month >= wait ? insured : 0)));
      const need = sum(charges.map((charge, index) => charge / growth(monthly, index)));
      return metrics(money("Total projected out-of-pocket care costs", sum(charges)), money("Reserve at start of care", need), money("Reserve required today", need / growth(rate / 100, until)));
    }),
  calculator("hsa-fsa", "HSA and FSA contribution benefit", "Compare estimated tax savings, amounts used and unused FSA money under an entered carryover rule.",
    [dollars("Your annual contribution", 2500), dollars("Employer contribution", 400), dollars("Expected qualified spending", 2000), percent("Effective taxes avoided on your contribution", 28, 0, 100), dollars("Eligible FSA carryover limit", 660)],
    ([own, employer, spending, rate, carry]) => {
      const left = Math.max(0, own + employer - spending), taxSavings = own * rate / 100, forfeiture = Math.max(0, left - carry);
      return { ...metrics(money("Estimated tax savings", taxSavings), money("Unspent balance in an HSA model", left), money("Potential FSA forfeiture", forfeiture), money("Estimated FSA benefit after forfeiture", taxSavings + employer - forfeiture)), note: "Use the applicable plan contribution, carryover and eligibility rules. Investment growth and reimbursement deadlines are outside this estimate." };
    }),
];

const custom = [
  calculator("currency", "Currency conversion and exchange fees", "Use a quote you supply. The exchange rate is target units per one source unit.",
    [decimal("Amount in source units", 1000), decimal("Target units per source unit", 0.92), percent("Percentage fee charged in source units", 1.5, 0, 100), decimal("Fixed source-currency fee", 3), decimal("Fixed target-currency fee", 0)],
    ([amount, rate, fee, fixed, targetFee]) => {
      requireValue(rate > 0 && amount * (1 - fee / 100) >= fixed, "Enter a positive quote and an amount that covers the source-currency fees.");
      const target = (amount * (1 - fee / 100) - fixed) * rate - targetFee;
      requireValue(target >= 0, "Target-currency fees exceed the amount converted.");
      return metrics(qty("Target currency received", target), qty("Source currency fees", amount * fee / 100 + fixed), ...(amount > 0 ? [qty("Effective target units per source unit", target / amount)] : []));
    }),
  calculator("purchasing-power", "Cost of living and currency-adjusted salary", "Translate income between locations using your own price indexes and exchange quote.",
    [dollars("Income in source currency", 80000), decimal("Source location price index", 100), decimal("Target location price index", 120), decimal("Target units per source unit", 1)],
    ([income, base, target, exchange]) => metrics(qty("Equivalent salary in target units", income * divide(target, base, "Source index") * exchange), pct("Local cost difference before exchange", (target / base - 1) * 100))),
  calculator("energy-payback", "Energy upgrade or solar payback", "Estimate payback, lifetime savings and present value for an efficiency or energy investment.",
    [dollars("Installed cost", 18500), dollars("Incentives and rebates applied upfront", 4500), dollars("First-year energy savings", 1600), dollars("Annual operating costs", 200), percent("Annual energy price growth", 2, -99), percent("Annual performance loss", 0.5, 0, 100), count("Project years", 20, 1, 100), percent("Effective annual discount rate", 5, -99)],
    ([cost, incentives, annual, maintenance, increases, losses, term, discount]) => {
      const upfront = cost - incentives;
      const annualNet = Array.from({ length: term }, (_, index) => annual * ((1 + increases / 100) * (1 - losses / 100)) ** index - maintenance);
      let cumulative = -upfront;
      const payback = upfront <= 0 ? 0 : annualNet.findIndex((value) => (cumulative += value) >= 0) + 1;
      return metrics(money("Initial net cost", upfront), money("Lifetime net savings", sum(annualNet) - upfront), money("Net present value", presentValue([-upfront, ...annualNet], discount / 100)), ...(payback > 0 || upfront <= 0 ? [qty("Payback at year end", payback, "years")] : []));
    }),
  calculator("custom-formula", "Custom financial formula", "Supply your own equation and input values to calculate scenarios outside the named tools.",
    [text("Formula", "x1 * growth(x2 / 100, x3)", "Use x1, x2, … with +, -, *, /, ^ and parentheses. Functions: abs, min, max, round, log, sqrt, growth(rate, periods), annuity(rate, periods), payment(balance, rate, periods). Rates in functions are decimals."), list("Variable values in order", "10000, 5, 10"), choice("Output format", 1, "Number", "Currency", "Percent")],
    ([formula, values, unit]) => {
      const result = evaluateFinancialFormula(formula, numberList(values, "Variable values"));
      return metrics(qty("Formula result", result, unit === 1 ? "money" : unit === 2 ? "percent" : "number"));
    }),
];

const specialized = [
  calculator("auto-trade-in", "Auto loan with trade-in and negative equity", "Estimate financing with a trade payoff, rebates, fees and an editable sales-tax base.",
    [dollars("Vehicle price before incentives", 35000), dollars("Trade-in value", 12000), dollars("Trade-in payoff", 15500), dollars("Cash down", 4000), dollars("Rebates", 1500), dollars("Taxable amount after applicable adjustments", 35000), percent("Sales tax", 8), dollars("Fees financed", 600), percent("Annual loan rate", 6.5), months("Loan term", 60)],
    ([price, trade, payoffAmount, down, rebates, taxBasis, rate, fees, interest, term]) => {
      const equity = trade - payoffAmount, taxAmount = taxBasis * rate / 100;
      const financed = Math.max(0, price - equity - down - rebates + taxAmount + fees);
      const payment = loanPayment(financed, monthRate(interest), term);
      return metrics(money("Net trade equity", equity), money("Sales tax on entered base", taxAmount), money("Amount financed", financed), money("Monthly loan payment", payment), money("Total interest", payment * term - financed));
    }),
  calculator("student-loan", "Student loan repayment, deferment and forgiveness scenario", "Compare a scheduled payment and a chosen payment, with capitalization during a no-payment period and an optional modeled forgiveness date.",
    [dollars("Current balance", 34000), percent("Annual interest rate", 5.8), months("Months without payments", 6, 0), choice("Interest while payments are paused", 1, "No accrual", "Simple interest accrues"), months("Standard repayment term", 120), dollars("Custom monthly payment", 300), months("Custom repayment months before evaluation", 240), percent("Effective tax on assumed forgiven balance", 0, 0, 100)],
    ([balance, rate, defer, accrues, term, payment, evaluation, taxRate]) => {
      const r = monthRate(rate), start = balance * (1 + (accrues ? r * defer : 0));
      const normal = loanPayment(start, r, term), customPlan = payoff(start, payment, r, evaluation, true);
      return { ...metrics(money("Balance entering repayment", start), money("Standard monthly payment", normal), money("Standard scheduled repayment total", normal * term), money("Custom payments made", customPlan.paid), money("Custom loan balance at evaluation", customPlan.balance), money("Modeled tax if remaining balance is forgiven", customPlan.balance * taxRate / 100)), note: "Deferment is modeled as simple accrued interest that capitalizes once. Forgiveness eligibility, subsidies and program rules are outside the calculation." };
    }),
  calculator("loan-comparison", "Compare two loan quotes including lender credits", "Compare fixed-rate quotes with different rates, monthly terms, origination fees and credits.",
    [dollars("Amount borrowed", 230000), percent("First annual rate", 6.5), months("First term", 360), signed("First net fees after credits", 1200), percent("Second annual rate", 6.125), months("Second term", 360), signed("Second net fees after credits", 4200), months("Expected months before sale or payoff", 84)],
    ([balance, ar, at, af, br, bt, bf, horizon]) => {
      const quote = (annual: number, term: number, fee: number) => {
        const rate = monthRate(annual), payment = loanPayment(balance, rate, term);
        const plan = payoff(balance, payment, rate, Math.min(term, horizon), true);
        return { payment, cost: plan.interest + fee, total: payment * term - balance + fee };
      };
      const a = quote(ar, at, af), b = quote(br, bt, bf);
      return metrics(money("First monthly payment", a.payment), money("Second monthly payment", b.payment), money("First borrowing cost through chosen horizon", a.cost), money("Second borrowing cost through chosen horizon", b.cost), money("First lifetime borrowing cost", a.total), money("Second lifetime borrowing cost", b.total));
    }),
  calculator("portfolio-risk", "Investment volatility, Sharpe and maximum drawdown", "Use an equally spaced series of period returns. Enter the period risk-free rate in the same units.",
    [list("Periodic returns (%)", "-5, 3, 7, -4, 2, 1"), count("Periods per year", 12, 1, 366), percent("Risk-free rate per period", 0.3, -99)],
    ([input, frequency, riskFree]) => {
      const returns = numberList(input, "Returns");
      requireValue(returns.length > 1 && returns.every((value) => value >= -100), "Enter at least two returns, each at or above −100%.");
      const mean = sum(returns) / returns.length;
      const deviation = Math.sqrt(sum(returns.map((value) => (value - mean) ** 2)) / (returns.length - 1));
      let value = 1, peak = 1, drawdown = 0;
      for (const rate of returns) { value *= 1 + rate / 100; peak = Math.max(peak, value); drawdown = Math.max(drawdown, 1 - value / peak); }
      return metrics(pct("Cumulative compounded return", (value - 1) * 100), pct("Annualized historical volatility", deviation * Math.sqrt(frequency)), pct("Maximum observed drawdown", drawdown * 100), ...(deviation > 0 ? [qty("Annualized historical Sharpe", (mean - riskFree) / deviation * Math.sqrt(frequency))] : []));
    }),
  calculator("options-strategy", "Multi-leg options strategy payoff", "Combine puts, calls and shares to evaluate spreads, condors, covered calls, straddles or other positions at expiration.",
    [text("Option legs", "call,100,4,1,100\ncall,110,1,-1,100", "One leg per line: call or put, strike, premium per unit, signed contracts (negative for short), units per contract."), dollars("Underlying at expiration", 108), signed("Underlying position units (negative for short)", 0), dollars("Entry price of underlying position", 100), dollars("Total fees", 2)],
    ([input, expiration, shares, entry, fees]) => {
      const lines = input.trim().split(/\r?\n/).filter((line) => line.trim());
      requireValue(lines.length > 0 && lines.length <= 100, "Enter 1 to 100 option legs.");
      const legs = lines.map((line) => {
        const [type, strike, premium, contracts, size, ...extra] = line.split(",").map((part) => part.trim().toLowerCase());
        requireValue((type === "call" || type === "put") && size !== undefined && extra.length === 0, "Each leg needs a call or put, strike, premium, signed contracts and units per contract.");
        return { type, strike: readNumber(dollars("Strike", 0), strike), premium: readNumber(dollars("Premium", 0), premium), contracts: readNumber(count("Signed contracts", 1, -1e6, 1e6), contracts), size: readNumber(count("Units per contract", 100, 1, 1e6), size) };
      });
      const premium = sum(legs.map((leg) => leg.premium * leg.contracts * leg.size));
      const intrinsic = sum(legs.map((leg) => Math.max(0, leg.type === "call" ? expiration - leg.strike : leg.strike - expiration) * leg.contracts * leg.size));
      const underlying = shares * (expiration - entry);
      return metrics(money("Net expiration profit or loss", intrinsic - premium + underlying - fees), money("Net premium paid (+) or received (−)", premium), money("Option exercise value net of short obligations", intrinsic), money("Underlying profit or loss", underlying));
    }),
  calculator("fx-futures", "Forex, futures or leveraged trade P&L", "Model a trade using quantity, contract value and conversion to your settlement currency.",
    [signed("Signed number of contracts or lots", 2), decimal("Contract multiplier", 100), decimal("Entry quote", 70), decimal("Exit quote", 72), decimal("Settlement units per quote unit", 1), dollars("Round-trip fees", 10), dollars("Margin posted", 2400)],
    ([size, multiplier, entry, exit, exchange, fees, margin]) => {
      const pnl = size * multiplier * (exit - entry) * exchange;
      return metrics(money("Gross gain or loss", pnl), money("Net gain or loss", pnl - fees), ...(margin > 0 ? [pct("Net return on posted margin", (pnl - fees) / margin * 100)] : []));
    }),
  calculator("margin-call", "Margin loan and maintenance threshold", "Estimate the long-position price where the equity fraction reaches a chosen maintenance requirement.",
    [decimal("Units held", 100), dollars("Current unit price", 50), dollars("Debit balance including accrued interest", 2400), percent("Maintenance margin requirement", 30, 0, 99.99)],
    ([units, price, debt, maintenance]) => {
      const value = units * price, threshold = debt / (1 - maintenance / 100);
      return metrics(money("Price at maintenance threshold", divide(threshold, units, "Units held")), money("Current position equity", value - debt), money("Current equity above maintenance requirement", value * (1 - maintenance / 100) - debt), ...(value > 0 ? [pct("Current margin equity percentage", (value - debt) / value * 100)] : []));
    }),
  calculator("royalty", "Royalty, commission and revenue share", "Calculate payments from gross revenue with deductions, multiple participants and optional minimums.",
    [dollars("Gross qualifying sales", 50000), dollars("Allowed revenue deductions", 2500), percent("Royalty or commission rate", 8, 0, 100), percent("Recipient share of payment", 50, 0, 100), dollars("Guaranteed payment to this recipient", 500), dollars("Recoupable advance remaining", 700)],
    ([sales, deductions, rate, share, guaranteed, advance]) => {
      const base = Math.max(0, sales - deductions), earned = base * rate * share / 10000;
      return metrics(money("Qualifying net revenue", base), money("Recipient royalty earned", earned), money("Current payment after recoupment and minimum", Math.max(guaranteed, earned - advance)), money("Advance remaining after earned royalty", Math.max(0, advance - earned)));
    }),
  calculator("business-funding", "Startup funding, dilution and ownership", "Estimate pre-money and post-money ownership for new investors and existing holders.",
    [dollars("Pre-money valuation", 4000000), dollars("New equity investment", 1000000), percent("Your existing ownership", 45, 0, 100), percent("New option pool issued after investment", 5, 0, 99.99)],
    ([before, funding, own, pool]) => {
      const after = before + funding, kept = 1 - pool / 100;
      return metrics(money("Post-money valuation before option pool", after), pct("New investor ownership after pool", divide(funding, after, "Post-money valuation") * kept * 100), pct("Your ownership after funding and pool", own * before / after * kept), pct("Your dilution in percentage points", own - own * before / after * kept));
    }),
  calculator("expected-value", "Expected value and probability scenarios", "Combine outcomes and their probabilities to quantify risk, cost or expected return.",
    [list("Outcome amounts", "-5000, 1000, 9000"), list("Corresponding probabilities (%)", "20, 50, 30")],
    ([input, probabilities]) => {
      const values = numberList(input, "Outcomes"), weights = numberList(probabilities, "Probabilities");
      requireValue(values.length === weights.length && weights.every((value) => value >= 0) && Math.abs(sum(weights) - 100) < 0.000001, "Match each outcome to a nonnegative probability. Probabilities must add to 100%.");
      const expected = sum(values.map((value, index) => value * weights[index] / 100));
      return metrics(money("Expected outcome", expected), money("Standard deviation", Math.sqrt(sum(values.map((value, index) => (value - expected) ** 2 * weights[index] / 100)))), pct("Probability of a negative outcome", sum(weights.filter((_, index) => values[index] < 0))));
    }),
  calculator("trade-expectancy", "Trade expectancy and break-even win rate", "Use winning frequency, typical payoff, fees and trade count to estimate average results.",
    [percent("Win rate", 48, 0, 100), dollars("Average winning trade before fees", 250), dollars("Average losing trade before fees", 150), dollars("Average fees per trade", 10), count("Number of trades", 100, 1, 1e6)],
    ([winRate, win, loss, fees, trades]) => {
      const expected = win * winRate / 100 - loss * (1 - winRate / 100) - fees;
      return metrics(money("Expected value per trade", expected), money("Modeled total over entered trades", expected * trades), pct("Required break-even win rate", divide(loss + fees, win + loss, "Combined win and loss sizes") * 100));
    }),
];

export const calculatorGroups = [
  { name: "Budget & spending", calculators: budget },
  { name: "Loans, credit & debt", calculators: borrowing },
  { name: "Savings & interest", calculators: saving },
  { name: "Investing & trading", calculators: investment },
  { name: "Home & vehicle", calculators: property },
  { name: "Retirement & benefits", calculators: retirement },
  { name: "Pay, tax & estate", calculators: tax },
  { name: "Business & self-employment", calculators: business },
  { name: "Insurance & health costs", calculators: insurance },
  { name: "Currency & custom planning", calculators: custom },
  { name: "Specialized finance", calculators: specialized },
];
