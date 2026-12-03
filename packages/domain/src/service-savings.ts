export type ServiceOffer = {
  key: string;
  provider: string;
  link: string;
  monthlyMinor: number;
  introductoryMinor: number;
  introductoryMonths: number;
  upfrontMinor: number;
  exitMinor: number;
  expires: string;
};
export type ServiceSavings = {
  kind: "service-savings";
  intent: "cancel" | "negotiate" | "switch";
  provider: string;
  currency: string;
  currentMonthlyMinor: number;
  horizonMonths: number;
  supportLink: string;
  supportEmail: string;
  offers: ServiceOffer[];
  selectedOffer: string;
  activity: Array<{ key: string; date: string; status: "requested" | "followed-up" | "confirmed" | "declined"; evidence: string }>;
  effectiveDate: string;
  confirmedMonthlyMinor: number | null;
};

export function serviceOfferCost(offer: ServiceOffer, months: number) {
  const introductory = Math.min(months, offer.introductoryMonths);
  return introductory * offer.introductoryMinor + (months - introductory) * offer.monthlyMinor + offer.upfrontMinor + offer.exitMinor;
}

export function serviceContactUrl(value: string) {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}
