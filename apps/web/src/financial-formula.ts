import { annuity, growth, loanPayment, requireValue } from "./financial-math.ts";

const functions = new Map<string, { arity: number; run: (...args: number[]) => number }>([
  ["abs", { arity: 1, run: Math.abs }],
  ["min", { arity: 2, run: Math.min }],
  ["max", { arity: 2, run: Math.max }],
  ["round", { arity: 1, run: Math.round }],
  ["log", { arity: 1, run: Math.log }],
  ["sqrt", { arity: 1, run: Math.sqrt }],
  ["growth", { arity: 2, run: growth }],
  ["annuity", { arity: 2, run: (rate, periods) => annuity(rate, periods) }],
  ["payment", { arity: 3, run: (principal, rate, periods) => loanPayment(principal, rate, periods) }],
]);
const precedence = new Map([["+", 1], ["-", 1], ["*", 2], ["/", 2], ["^", 3]]);

export function evaluateFinancialFormula(input: string, values: number[]) {
  requireValue(input.length > 0 && input.length <= 1000, "Enter a formula of 1 to 1,000 characters.");
  const matcher = /\s+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z][a-z0-9]*|[()+\-*/^,]/giy;
  const tokens: string[] = [];
  let offset = 0;
  while (offset < input.length) {
    const match = matcher.exec(input);
    requireValue(match, "The formula contains an unsupported character.");
    if (match[0].trim()) tokens.push(match[0].toLowerCase());
    offset = matcher.lastIndex;
  }
  requireValue(tokens.length <= 250, "Use at most 250 formula tokens.");
  let cursor = 0;

  function take(expected: string) {
    requireValue(tokens[cursor] === expected, `Expected ${expected} in the formula.`);
    cursor += 1;
  }

  function atom(): number {
    const token = tokens[cursor++];
    requireValue(token, "The formula is missing a number or expression.");
    if (token === "+" || token === "-") return (token === "-" ? -1 : 1) * expression(3);
    if (token === "(") { const value = expression(1); take(")"); return value; }
    if (/^(\d|\.)/.test(token)) return Number(token);
    if (/^x[1-9]\d*$/.test(token)) {
      const value = values[Number(token.slice(1)) - 1];
      requireValue(value !== undefined, `Enter a value for ${token}.`);
      return value;
    }
    const fn = functions.get(token);
    requireValue(fn, `Unsupported formula token ${token}.`);
    take("(");
    const args = Array.from({ length: fn.arity }, (_, index) => { if (index > 0) take(","); return expression(1); });
    take(")");
    return fn.run(...args);
  }

  function expression(minimum: number): number {
    let left = atom();
    while (cursor < tokens.length) {
      const operation = tokens[cursor];
      const priority = precedence.get(operation) ?? 0;
      if (priority < minimum) break;
      cursor += 1;
      const right = expression(priority + (operation === "^" ? 0 : 1));
      switch (operation) {
        case "+": left += right; break;
        case "-": left -= right; break;
        case "*": left *= right; break;
        case "/": left /= right; break;
        case "^": left **= right; break;
      }
    }
    requireValue(Number.isFinite(left), "The formula produced an undefined result or a number outside the supported range.");
    return left;
  }

  const answer = expression(1);
  requireValue(cursor === tokens.length, "The formula has extra or misplaced tokens.");
  return answer;
}
