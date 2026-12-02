import { downloadBlob } from "../api.js";
import { ErrorNote, Field, useFormError } from "../ui.js";

const officialForm = "https://www.tn.gov/content/dam/tn/health/documents/Advance_Directive_for_Health_Care.pdf";
const qualityOfLife = [
  ["unconscious", "Permanent unconsciousness"],
  ["confused", "Permanent confusion"],
  ["dependent", "Dependence in all activities of daily living"],
  ["endStage", "End-stage illness"],
] as const;
const treatments = [
  ["resuscitation", "CPR"],
  ["lifeSupport", "Life support or other artificial support"],
  ["newConditions", "Treatment of new conditions"],
  ["nutrition", "Tube feeding or IV fluids"],
] as const;
const authorityLabels = {
  undecided: "Undecided",
  "when-incapacitated": "Only when I cannot make health care decisions",
  "any-time": "May also act while I have capacity",
} as const;
type Choice = "yes" | "no" | "undecided";
type CareKey = (typeof qualityOfLife | typeof treatments)[number][0];
type Agent = { name: string; relationship: string; phones: string; address: string };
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

function AgentFields({ label, prefix, value }: { label: string; prefix: string; value?: Agent | null }) {
  return <fieldset>
    <legend>{label}</legend>
    <Field label="Name"><input name={prefix+"Name"} maxLength={120} defaultValue={value?.name} /></Field>
    <Field label="Relationship"><input name={prefix+"Relationship"} maxLength={120} defaultValue={value?.relationship} /></Field>
    <Field label="Phone numbers"><input name={prefix+"Phones"} maxLength={120} defaultValue={value?.phones} /></Field>
    <Field label="Address"><input name={prefix+"Address"} maxLength={240} defaultValue={value?.address} /></Field>
  </fieldset>;
}

function CareFields({ fields, value }: { fields: readonly (readonly [CareKey, string])[]; value?: TennesseeDirective }) {
  return fields.map(([key, label]) => <Field key={key} label={label}>
    <select name={key} defaultValue={value?.care[key] ?? "undecided"}>
      <option value="undecided">Undecided</option><option value="yes">Yes</option><option value="no">No</option>
    </select>
  </Field>);
}

function downloadWorksheet(value: TennesseeDirective) {
  const agentDetails = (label: string, person: Agent | null) => person
    ? [label, `Name: ${person.name}`, `Relationship: ${person.relationship}`, `Phone numbers: ${person.phones}`, `Address: ${person.address}`]
    : [`${label}: No agent recorded`];
  const lines = [
    "Tennessee advance directive preparation worksheet",
    `Official form: ${officialForm}`, "",
    `Name: ${value.declarant}`, "",
    ...agentDetails("Part 1 — Health care agent", value.agent), "",
    ...agentDetails("Alternate health care agent", value.alternate), "",
    `When authority starts: ${authorityLabels[value.agentAuthority]}`, "",
    "Part 2 — Acceptable quality of life",
    ...qualityOfLife.map(([key, label]) => `${label}: ${value.care[key]}`), "",
    "Treatment choices for an irreversible condition I consider unacceptable",
    ...treatments.map(([key, label]) => `${label}: ${value.care[key]}`), "",
    `Part 3 — Additional directions: ${value.additionalDirections}`,
    `Part 4 — Donation preferences: ${value.donation}`, "",
    "Transfer your choices to the official form and follow its signing directions in Part 5.",
  ];
  downloadBlob(new Blob([lines.join("\r\n")], { type: "text/plain;charset=utf-8" }), "Tennessee-advance-directive-worksheet.txt");
}

export function TennesseeDirectivePreparation({ value, disabled, save }: {
  value?: TennesseeDirective; disabled: boolean; save: (value: object) => Promise<void>;
}) {
  const form = useFormError();
  return <section className="card">
    <h3>Tennessee advance directive worksheet</h3>
    <p>Record your choices for the Tennessee form. After reviewing the worksheet, transfer the choices you want to use to the official form. Follow Part 5 to sign with eligible witnesses or a notary, then upload the signed copy here.</p>
    <form onSubmit={(event) => form.run(event, async () => {
      const fields = new FormData(event.currentTarget);
      const field = (name: string) => String(fields.get(name) ?? "").trim();
      const agent = (prefix: string) => {
        const person = {
          name: field(prefix+"Name"), relationship: field(prefix+"Relationship"),
          phones: field(prefix+"Phones"), address: field(prefix+"Address"),
        };
        if (person.name) return person;
        if (person.relationship || person.phones || person.address) throw new Error("Enter a name for each agent with contact details.");
        return null;
      };
      await save({
        form: "tn-advance-directive", declarant: field("declarant"), agent: agent("primary"), alternate: agent("alternate"),
        agentAuthority: field("agentAuthority"),
        care: Object.fromEntries([...qualityOfLife, ...treatments].map(([key]) => [key, field(key)])),
        additionalDirections: field("additionalDirections"), donation: field("donation"),
      });
    })}>
      {form.error && <ErrorNote message={form.error} />}
      <fieldset disabled={disabled}>
        <Field label="Your full name"><input name="declarant" required maxLength={120} defaultValue={value?.declarant} /></Field>
        <AgentFields label="Primary health care agent" prefix="primary" value={value?.agent} />
        <AgentFields label="Alternate health care agent" prefix="alternate" value={value?.alternate} />
        <Field label="When your agent may act"><select name="agentAuthority" defaultValue={value?.agentAuthority ?? "undecided"}>
          {Object.entries(authorityLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></Field>
        <fieldset><legend>Quality of life you would accept</legend><CareFields fields={qualityOfLife} value={value} /></fieldset>
        <fieldset><legend>Treatments you would want if your condition were irreversible and unacceptable to you</legend>
          <CareFields fields={treatments} value={value} />
        </fieldset>
        <Field label="Additional care and end-of-life directions"><textarea name="additionalDirections" maxLength={1500} defaultValue={value?.additionalDirections} /></Field>
        <Field label="Organ and tissue donation preferences"><textarea name="donation" maxLength={400} defaultValue={value?.donation} /></Field>
        <button className="btn-secondary">Save worksheet</button>
      </fieldset>
    </form>
    {value && <p><button type="button" className="btn-secondary" onClick={() => downloadWorksheet(value)}>Download worksheet</button></p>}
    <p><a href={officialForm} target="_blank" rel="noreferrer">Tennessee’s official advance directive form and signing instructions</a></p>
  </section>;
}
