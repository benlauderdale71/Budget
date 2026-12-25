import { currencyExponent } from "@budgetcents/domain/money";

export const exponent = currencyExponent;

export function formatMoney(minor: number, currency = "USD", hidden = false): string {
  if (hidden) return "••••";
  const factor = 10 ** exponent(currency);
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: exponent(currency), maximumFractionDigits: exponent(currency) }).format(minor / factor);
  } catch {
    return `${(minor / factor).toFixed(exponent(currency))} ${currency}`;
  }
}

export function parseAmount(text: string, currency = "USD"): number {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Enter an amount.");
  const places = exponent(currency);
  // Only accept en-US grouping; a decimal comma must never become thousands.
  const pattern = new RegExp(`^-?\\$?(?:\\d+|\\d{1,3}(?:,\\d{3})+)${places ? `(?:\\.\\d{0,${places}})?` : ""}$`);
  if (!pattern.test(trimmed)) throw new Error(places === 0 ? "Use a whole number with valid comma grouping." : `Use up to ${places} decimal places and valid comma grouping (1,234.56).`);
  const negative = trimmed.startsWith("-");
  const [whole, frac = ""] = trimmed.replace(/[-$,]/g, "").split(".");
  const minor = BigInt(whole) * 10n ** BigInt(places) + BigInt(frac.padEnd(places, "0") || "0");
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("That amount is too large.");
  return negative ? -Number(minor) : Number(minor);
}

export function minorToInput(minor: number, currency = "USD"): string {
  const places = exponent(currency);
  const factor = 10 ** places;
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / factor);
  const frac = String(abs % factor).padStart(places, "0");
  return places === 0 ? `${sign}${whole}` : `${sign}${whole}.${frac}`;
}

/** Basis points. 10.5% is 1050. More than two decimal places is rejected. */
export function percentBpsFromInput(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) throw new Error("Enter a percent from 0 to 100 with at most two decimal places.");
  const [whole, fraction = ""] = trimmed.split(".");
  const bps = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  if (bps > 10_000) throw new Error("Enter a percent from 0 to 100.");
  return bps;
}

export function todayISO(): string {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function monthLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  if (!year || !month) return period;
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}
