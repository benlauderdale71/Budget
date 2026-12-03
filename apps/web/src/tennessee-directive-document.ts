import { escapeEstateText, printableEstateDocument } from "./estate-print.js";

export const qualityOfLife = [
  ["unconscious", "Permanent unconsciousness"],
  ["confused", "Permanent confusion"],
  ["dependent", "Dependence in all activities of daily living"],
  ["endStage", "End-stage illness"],
] as const;
export const treatments = [
  ["resuscitation", "CPR"],
  ["lifeSupport", "Life support or other artificial support"],
  ["newConditions", "Treatment of new conditions"],
  ["nutrition", "Tube feeding or IV fluids"],
] as const;
export const authorityLabels = {
  undecided: "Undecided",
  "when-incapacitated": "Only when I cannot make health care decisions",
  "any-time": "May also act while I have capacity",
} as const;
type Choice = "yes" | "no" | "undecided";
export type CareKey = (typeof qualityOfLife | typeof treatments)[number][0];
export type Agent = { name: string; relationship: string; phones: string; address: string };
export type TennesseeDirective = {
  form: "tn-advance-directive";
  declarant: string;
  agent: Agent | null;
  alternate: Agent | null;
  agentAuthority: keyof typeof authorityLabels;
  care: Record<CareKey, Choice>;
  additionalDirections: string;
  donation: string;
};

export function tennesseeDirectiveDocument(value:TennesseeDirective) {
  const e=escapeEstateText;
  const careEntries=[...qualityOfLife,...treatments];
  const hasDirections=careEntries.some(([key])=>value.care[key]!=="undecided");
  if((!value.agent&&!hasDirections&&!value.additionalDirections.trim())||
    (hasDirections&&careEntries.some(([key])=>value.care[key]==="undecided"))||
    (value.agent&&(value.agentAuthority==="undecided"||!value.agent.phones.trim()||!value.agent.address.trim()))||
    (value.alternate&&(!value.alternate.phones.trim()||!value.alternate.address.trim()))) {
    throw new Error("Complete agent contact and authority details or finish the care-choice section before printing.");
  }
  const agent=(label:string,person:Agent)=>`<p class="free-text"><strong>${label}</strong> · ${e(person.name)}<br>
    ${e(person.relationship)}<br>${e(person.phones)}<br>${e(person.address)}</p>`;
  return printableEstateDocument("Tennessee Advance Directive for Health Care",`
    <p>I, ${e(value.declarant)}, state my health care directions for when I can no longer make those decisions myself.</p>
    ${value.agent?`<h2>Health care agent</h2>${agent("Primary agent",value.agent)}
      ${value.alternate?agent("Alternate agent",value.alternate):""}
      <p>I appoint the primary agent, or my alternate if the primary agent cannot or will not act. My agent can make health care decisions and access information needed to act, subject to my directions and Tennessee law.</p>
      <p>My instructions for when my agent may act: ${authorityLabels[value.agentAuthority]}.</p>`:""}
    ${hasDirections?`<h2>Quality of life</h2><p>With appropriate comfort care, I would accept the conditions marked Yes.</p>
      <ul>${qualityOfLife.map(([key,label])=>`<li>${label} · ${value.care[key]==="yes"?"Yes":"No"}</li>`).join("")}</ul>
      <h2>Treatment choices</h2><p>If my condition is irreversible and results in a quality of life I indicated I would find unacceptable, follow these choices for medically appropriate treatments.</p>
      <ul>${treatments.map(([key,label])=>`<li>${label} · ${value.care[key]==="yes"?"Yes":"No"}</li>`).join("")}</ul>`:""}
    ${value.additionalDirections?`<h2>Additional directions</h2><p class="free-text">${e(value.additionalDirections)}</p>`:""}
    ${value.donation?`<h2>Donation preferences</h2><p class="free-text">${e(value.donation)}</p>`:""}
    <section><h2>Signature</h2><p>Signed by ${e(value.declarant)}: _______________________ Date ______________</p>
    <h2>Choose one method to witness the signature</h2>
    <h3>Two adult witnesses</h3>
    <p>Each witness confirms that they are competent, are an adult, are not a named agent or alternate, and witnessed the patient sign.</p>
    <p>Witness 1 signature _________________________ Printed name _________________________</p>
    <p>Witness 2 signature _________________________ Printed name _________________________</p>
    <p>Witness 2 also confirms that they are unrelated to the patient by blood, marriage or adoption and are not entitled to any of the patient’s estate.</p>
    <h3>Or notarial acknowledgment</h3>
    <p>State of Tennessee · County ____________________</p>
    <p>On ____________________, ${e(value.declarant)} personally appeared and signed or acknowledged this directive before me.
    I confirm identity and attest under penalty of perjury that the signer appeared to act voluntarily, with capacity and without duress, fraud or undue influence.</p>
    <p>Notary signature _________________________ Commission expires ______________ Seal ____________</p>
    </section>`);
}
