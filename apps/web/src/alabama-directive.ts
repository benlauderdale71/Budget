import { isIsoDate } from "@budgetcents/domain/dates";

export type Direction = "yes" | "no" | "undecided";
export type Directive = {
  form: "al-advance-directive";
  declarant: string;
  birthDate?: string;
  terminalTreatment: Direction;
  terminalNutrition: Direction;
  unconsciousTreatment: Direction;
  unconsciousNutrition: Direction;
  proxy: string;
  alternate: string;
  proxyContact?: string;
  alternateContact?: string;
  proxyAuthority: "undecided" | "no-proxy" | "follow-directions" | "unaddressed-decisions" | "override-directions";
  proxyNutrition: Direction;
  consultWith: string;
  additionalDirections: string;
};

export const careChoices = [
  ["terminalTreatment", "Life-sustaining treatment with a terminal condition"],
  ["terminalNutrition", "Tube or IV nutrition and hydration with a terminal condition"],
  ["unconsciousTreatment", "Life-sustaining treatment when permanently unconscious"],
  ["unconsciousNutrition", "Tube or IV nutrition and hydration when permanently unconscious"],
] as const;

export const proxyChoices = {
  undecided: "Undecided",
  "no-proxy": "I am not appointing a health care proxy.",
  "follow-directions": "My proxy may follow only the directions I have specified.",
  "unaddressed-decisions": "My proxy may follow my directions and decide matters I have not addressed.",
  "override-directions": "My proxy may make the final decision, including a decision that differs from my directions.",
};

export function directiveReady(value: Directive, today: string) {
  const birthDate = value.birthDate ?? "";
  if (!isIsoDate(birthDate) || !isIsoDate(today) || !value.declarant.trim()) return false;
  const age = Number(today.slice(0, 4)) - Number(birthDate.slice(0, 4));
  if (age < 19 || (age === 19 && today.slice(5) < birthDate.slice(5))) return false;
  if (careChoices.some(([key]) => value[key] === "undecided")) return false;
  if (!value.proxy) return value.proxyAuthority === "no-proxy" && !value.alternate;
  return !["undecided", "no-proxy"].includes(value.proxyAuthority) && value.proxyNutrition !== "undecided" &&
    Boolean(value.proxyContact?.trim()) && (!value.alternate || Boolean(value.alternateContact?.trim()));
}

const htmlChars: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (match) => htmlChars[match]);
const signature = (label: string) => `<p>${label} ________________________________ Date ______________</p>`;

export function alabamaDirectiveDocument(value: Directive, today: string) {
  if (!directiveReady(value, today)) throw new Error("Complete the signing details before printing.");
  const choices = careChoices.map(([key, label]) => `<li>${label} <strong>${value[key] === "yes" ? "Yes" : "No"}</strong> &nbsp; My initials ______</li>`).join("");
  const hasProxy = Boolean(value.proxy);
  const proxyText = hasProxy ? `<p>I appoint <strong>${escapeHtml(value.proxy)}</strong> as my health care proxy. Contact information: ${escapeHtml(value.proxyContact ?? "")}.</p>
    ${value.alternate ? `<p>If my first choice cannot serve, I appoint <strong>${escapeHtml(value.alternate)}</strong>. Contact information: ${escapeHtml(value.alternateContact ?? "")}.</p>` : ""}
    <p>${proxyChoices[value.proxyAuthority]} &nbsp; My initials ______</p>
    <p>My proxy ${value.proxyNutrition === "yes" ? "may" : "may not"} decide whether nutrition and fluids delivered by tube or IV should be provided, withheld or withdrawn. &nbsp; My initials ______</p>`
    : `<p>${proxyChoices["no-proxy"]} &nbsp; My initials ______</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>Alabama Advance Directive for Health Care</title><style>
    @page{margin: .65in}body{font:11pt/1.4 system-ui,sans-serif;max-width:8in;margin:1rem auto;color:#111}h1{font-size:20pt}h2{font-size:13pt}p,li{margin:.45em 0}
    section{break-inside:avoid} .directions{white-space:pre-wrap;overflow-wrap:anywhere} .lines{padding:.4em 0} @media print{body{max-width:none;margin:0}}
    </style></head><body><h1>Alabama Advance Directive for Health Care</h1><p>Living will and health care proxy · Alabama Code § 22-8A-4</p>
    <h2>1. Living will</h2>
    <p>I am ${escapeHtml(value.declarant)}, and I affirm that I am at least 19 and able to make these decisions. I direct my care team to follow these instructions when I can no longer communicate or make my own decisions, subject to Alabama law. I may revoke these directions in a manner allowed by Alabama law.</p>
    <p>My directions apply if the required physicians determine that I have an incurable terminal condition or am permanently unconscious, as defined by Alabama law. I want appropriate relief of pain and other measures to keep me comfortable.</p>
    <p>Initial each selected answer before signing. A “No” directs that the listed treatment or artificial nutrition and hydration be withheld or stopped in the stated circumstance.</p>
    <ul class="lines">${choices}</ul>
    <p class="directions">Other directions: ${escapeHtml(value.additionalDirections) || "None. My initials ______"}</p>
    <h2>2. Health care proxy</h2>${proxyText}
    <h2>3. Additional instructions</h2>
    <p>If my care team cannot follow my directions, I understand that Alabama law governs transfer to an appropriate provider. If I am pregnant, these directions are subject to Alabama’s restrictions on withholding or withdrawing care during pregnancy.</p>
    <p class="directions">Before stopping life-sustaining treatment or tube or IV nutrition and hydration, I ask my physician to discuss the decision and my wishes with my proxy, if named, and these people: ${escapeHtml(value.consultWith) || "No additional people named."}</p>
    <section><h2>4. My signature</h2><p>Name: ${escapeHtml(value.declarant)} &nbsp; Date of birth: ${escapeHtml(value.birthDate ?? "")}</p>
    ${signature("Declarant signature")}</section>
    <section><h2>5. Two witnesses</h2><p>Each undersigned witness confirms that they witnessed the declarant sign, believe the declarant is of sound mind, are at least 19, did not sign for the declarant, are not the proxy, are not related by blood, adoption or marriage, will not receive any part of the declarant’s estate, and are not directly responsible for the declarant’s medical expenses.</p>
    <p>First witness name ____________________________________</p>${signature("First witness signature")}
    <p>Second witness name __________________________________</p>${signature("Second witness signature")}</section>
    ${hasProxy ? `<section><h2>6. Proxy acceptance</h2><p>I, ${escapeHtml(value.proxy)}, agree to serve as the health care proxy.</p>${signature("Primary proxy signature")}
    ${value.alternate ? `<p>I, ${escapeHtml(value.alternate)}, agree to serve if the primary proxy cannot.</p>${signature("Alternate proxy signature")}` : ""}</section>` : ""}
    </body></html>`;
}
