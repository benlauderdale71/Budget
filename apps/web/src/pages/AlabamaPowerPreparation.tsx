import { downloadBlob } from "../api.js";
import { alabamaPowerDocument, general, roles, specific, type AlabamaPower } from "../alabama-power-document.js";
import { ErrorNote, Field, useFormError } from "../ui.js";

const statutoryForm = "https://alison.legislature.state.al.us/code-of-alabama?section=26-1A-301";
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
    {value && <p><button type="button" className="btn-secondary" onClick={()=>{
      form.setError("");
      try {downloadBlob(new Blob([alabamaPowerDocument(value)],{type:"text/html;charset=utf-8"}),"alabama-financial-power-of-attorney.html");}
      catch(error){form.setError(error instanceof Error?error.message:"Could not prepare the signing copy.");}
    }}>Download print-ready power of attorney</button> Review it with the statutory form before signing.</p>}
    <p><a href={statutoryForm} target="_blank" rel="noreferrer">Open the Alabama statutory form</a></p>
  </section>;
}
