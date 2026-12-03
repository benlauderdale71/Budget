import { escapeEstateText, printableEstateDocument } from "./estate-print.js";

export const general = {
  "real-estate": "Real estate", "personal-property": "Tangible personal property", "stocks-bonds": "Stocks and bonds",
  commodities: "Commodities and options", banks: "Banks and other financial institutions", business: "Operating a business",
  insurance: "Insurance and annuities", estates: "Estates, trusts and beneficial interests", claims: "Claims and litigation",
  maintenance: "Personal and family expenses", benefits: "Government or service benefits", retirement: "Retirement plans",
  taxes: "Taxes", gifts: "Gifts within statutory limits",
} as const;
export const specific = {
  trust: "Create, change, or end a living trust", "large-gifts": "Give gifts above statutory limits",
  survivorship: "Create or change survivorship rights", beneficiaries: "Create or change a beneficiary designation",
  delegate: "Delegate authority to someone else", "waive-survivor": "Waive survivor annuity or retirement benefits",
  fiduciary: "Exercise delegable fiduciary powers",
} as const;
type Person = { name: string; address: string; phone: string };
type Role = "principal" | "agent" | "successor" | "secondSuccessor" | "conservator" | "guardian";
export type AlabamaPower = {
  form: "al-financial-poa"; principal: Person; agent: Person;
  successor: Person | null; secondSuccessor: Person | null; conservator: Person | null; guardian: Person | null;
  general: (keyof typeof general)[]; specific: (keyof typeof specific)[]; instructions: string;
};
export const roles: [Role, string][] = [
  ["principal", "Principal"], ["agent", "Primary agent"], ["successor", "Successor agent"],
  ["secondSuccessor", "Second successor agent"], ["conservator", "Estate conservator or guardian nominee"], ["guardian", "Personal guardian nominee"],
];

export function alabamaPowerDocument(value:AlabamaPower) {
  if(!value.principal.name.trim()||!value.agent.name.trim()||value.general.length+value.specific.length===0||
    [value.principal,value.agent,value.successor,value.secondSuccessor,value.conservator,value.guardian]
      .some((person)=>person&&(!person.address.trim()||!person.phone.trim()))) {
    throw new Error("Complete contact information and choose authority before printing the signing copy.");
  }
  const e=escapeEstateText;
  const people=roles.flatMap(([key,label])=>{
    const person=value[key];
    return person?[ `<p class="free-text"><strong>${label}</strong> · ${e(person.name)}<br>${e(person.address)}<br>${e(person.phone)}</p>` ]:[];
  }).join("");
  return printableEstateDocument("Alabama Financial Power of Attorney",`
    <p>Alabama Uniform Power of Attorney Act, Title 26, Chapter 1A.</p>
    <p>I, ${e(value.principal.name)}, designate ${e(value.agent.name)} as my agent for the property and financial matters described below.
    Each named successor may serve in the order listed if the preceding agent cannot or will not serve.</p>
    ${people}
    <h2>General financial authority</h2>
    <p>I grant the authority described in Alabama Code §§ 26-1A-204 through 26-1A-217 only for the selected subjects I initial.</p>
    <ul>${value.general.map((key)=>`<li>Initials ______ · ${general[key]}</li>`).join("")}</ul>
    <h2>Specific grants</h2>
    <p>I grant only the specific powers I initial below, subject to Alabama law and the instructions in this document.</p>
    <ul>${value.specific.map((key)=>`<li>Initials ______ · ${specific[key]}</li>`).join("")}</ul>
    <h2>Limits and effective date</h2>
    <p>This document grants financial and property authority. Alabama law governs my agent's duties, limits and termination of authority.
    My agent may benefit themselves or a person they support only to the extent permitted by that law and any express instructions below.
    The authority begins upon execution unless these instructions specify otherwise and continues during incapacity unless expressly limited.</p>
    <p class="free-text">Special instructions: ${e(value.instructions)||"None."}</p>
    ${value.conservator||value.guardian?`<p>If a court must appoint a conservator or guardian, I nominate the person listed above for the corresponding role.</p>`:""}
    <section><h2>Principal signature</h2>
    <p>Printed name: ${e(value.principal.name)}</p><p>Signature __________________________________ Date ______________</p>
    <h2>Notarial acknowledgment</h2>
    <p>State ____________________ County ____________________</p>
    <p>On ____________________, ${e(value.principal.name)} acknowledged voluntary execution of this document before me.</p>
    <p>Notary signature ______________________________ Commission expires ____________</p><p>Seal:</p>
    </section>
    <p>The agent must follow the principal’s directions, act in good faith within the authority granted and comply with applicable duties under Alabama law.</p>
  `);
}
