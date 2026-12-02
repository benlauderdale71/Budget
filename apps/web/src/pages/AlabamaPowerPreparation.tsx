import { downloadBlob } from "../api.js";
import { ErrorNote, Field, useFormError } from "../ui.js";

const statutoryForm = "https://alison.legislature.state.al.us/code-of-alabama?section=26-1A-301";
const general = {
  "real-estate": "Real estate", "personal-property": "Tangible personal property", "stocks-bonds": "Stocks and bonds",
  commodities: "Commodities and options", banks: "Banks and other financial institutions", business: "Operating a business",
  insurance: "Insurance and annuities", estates: "Estates, trusts and beneficial interests", claims: "Claims and litigation",
  maintenance: "Personal and family expenses", benefits: "Government or service benefits", retirement: "Retirement plans",
  taxes: "Taxes", gifts: "Gifts within statutory limits",
} as const;
const specific = {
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
const roles: [Role, string][] = [
  ["principal", "Principal"], ["agent", "Primary agent"], ["successor", "Successor agent"],
  ["secondSuccessor", "Second successor agent"], ["conservator", "Estate conservator or guardian nominee"], ["guardian", "Personal guardian nominee"],
];

export function AlabamaPowerPreparation({ value, disabled, save }: {
  value?: AlabamaPower; disabled: boolean; save: (draft: object) => Promise<void>;
}) {
  const form = useFormError();
  return <section className="card">
    <h3>Alabama financial power of attorney worksheet</h3>
    <p>Save your draft choices and transfer them to Alabama’s statutory form. Review the grants and limitations in that form before initialing or signing it. Upload the final signed copy to this case.</p>
    <form onSubmit={(event) => form.run(event, async () => {
      const fields = new FormData(event.currentTarget);
      const read = (name: string) => String(fields.get(name) ?? "").trim();
      const contacts = Object.fromEntries(roles.map(([key, label]) => {
        const person = { name: read(key), address: read(key + "Address"), phone: read(key + "Phone") };
        if (!person.name && (person.address || person.phone)) throw new Error(`Enter a name for ${label.toLowerCase()}.`);
        return [key, person.name ? person : null];
      }));
      await save({ form: "al-financial-poa", ...contacts, general: fields.getAll("general"), specific: fields.getAll("specific"),
        instructions: read("instructions") });
    })}>
      {form.error && <ErrorNote message={form.error} />}
      <fieldset disabled={disabled}>
        {roles.map(([key, label]) => <fieldset key={key}>
          <legend>{label}</legend>
          <Field label="Name"><input name={key} maxLength={120} required={key === "principal" || key === "agent"} defaultValue={value?.[key]?.name} /></Field>
          <Field label="Address"><input name={key + "Address"} maxLength={240} defaultValue={value?.[key]?.address} /></Field>
          <Field label="Phone"><input name={key + "Phone"} type="tel" maxLength={120} defaultValue={value?.[key]?.phone} /></Field>
        </fieldset>)}
        <fieldset><legend>General authority to review</legend>
          {Object.entries(general).map(([key, label]) => <p key={key}><label>
            <input type="checkbox" name="general" value={key} defaultChecked={value?.general.some((choice) => choice === key)} /> {label}
          </label></p>)}
        </fieldset>
        <fieldset><legend>Specific authority to review individually</legend>
          {Object.entries(specific).map(([key, label]) => <p key={key}><label>
            <input type="checkbox" name="specific" value={key} defaultChecked={value?.specific.some((choice) => choice === key)} /> {label}
          </label></p>)}
        </fieldset>
        <Field label="Special instructions to review"><textarea name="instructions" maxLength={3000} defaultValue={value?.instructions} /></Field>
        <button className="btn-secondary">Save worksheet</button>
      </fieldset>
    </form>
    {value && <p><button type="button" className="btn-secondary" onClick={() => {
      const contacts = roles.flatMap(([key, label]) => {
        const person = value[key];
        return person ? [label, person.name, person.address, person.phone, ""] : [];
      });
      const lines = [
        "Alabama financial power of attorney preparation worksheet", statutoryForm, "",
        ...contacts, "General authority to review", ...value.general.map((key) => general[key]), "",
        "Specific authority to review", ...value.specific.map((key) => specific[key]), "",
        "Special instructions to review", value.instructions, "",
        "Transfer the reviewed choices to the statutory form and follow its execution instructions.",
      ];
      downloadBlob(new Blob([lines.join("\r\n")], { type: "text/plain;charset=utf-8" }), "alabama-financial-power-of-attorney-worksheet.txt");
    }}>Download preparation worksheet</button></p>}
    <p><a href={statutoryForm} target="_blank" rel="noreferrer">Open the Alabama statutory form</a></p>
  </section>;
}
