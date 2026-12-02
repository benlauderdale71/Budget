import { downloadBlob } from "../api.js";
import { parseAmount } from "../format.js";
import { ErrorNote, Field, useFormError } from "../ui.js";

type TaxPreparation={form:"us-1040-w2-2025";wagesMinor:number;withholdingMinor:number;
  lines:{wages:number;withholding:number;deduction:number;taxable:number;tax:number;refund:number;due:number}};
type EstatePreparation={form:"al-advance-directive";declarant:string;terminalTreatment:string;terminalNutrition:string;
  unconsciousTreatment:string;unconsciousNutrition:string;proxy:string;alternate:string;proxyAuthority:string;
  proxyNutrition:string;consultWith:string;additionalDirections:string};
export type Preparation=TaxPreparation|EstatePreparation;
type Props<T>={value:T|undefined;disabled:boolean;save:(value:object|null)=>Promise<void>};

const alForm="https://www.alabamapublichealth.gov/cancer/assets/advdirective.pdf";
const federalForm="https://www.irs.gov/pub/irs-prior/f1040--2025.pdf";
const dollars=new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:0,minimumFractionDigits:0});

export function FederalPreparation({value,disabled,save}:Props<TaxPreparation>) {
  const form=useFormError();
  const lines=value?.lines;
  const summary=lines?[
    ["1a, 1z, 9, 11a, 11b","Wages and adjusted gross income",lines.wages],
    ["12e, 14","Standard deduction",lines.deduction],
    ["15","Taxable income",lines.taxable],
    ["16, 18, 22, 24","Federal income tax",lines.tax],
    ["25a, 25d, 33","Federal withholding and payments",lines.withholding],
    ["34, 35a","Potential overpayment and refund",lines.refund],
    ["37","Potential balance due",lines.due],
  ] as const:[];
  return <section className="card">
    <h3>2025 federal wage worksheet</h3>
    <p>Use this worksheet for a single U.S. resident filer under 65 who can take the regular standard deduction and has only W‑2 wages. Review the IRS instructions for credits, adjustments, Schedule 1-A deductions, additional taxes and penalties before using these figures.</p>
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await save({form:"us-1040-w2-2025",wagesMinor:parseAmount(String(fields.get("wages")),"USD"),
        withholdingMinor:parseAmount(String(fields.get("withholding")),"USD"),eligibilityReviewed:fields.get("eligible")==="on"});
    })}>
      {form.error&&<ErrorNote message={form.error}/>}
      <fieldset disabled={disabled}>
        <Field label="Total W‑2 box 1 wages"><input name="wages" inputMode="decimal" defaultValue={value?(value.wagesMinor/100).toFixed(2):""} required/></Field>
        <Field label="Total W‑2 box 2 federal withholding"><input name="withholding" inputMode="decimal" defaultValue={value?(value.withholdingMinor/100).toFixed(2):""} required/></Field>
        <p><label><input type="checkbox" name="eligible" required defaultChecked={Boolean(value)}/> I am filing single. I am under 65, am eligible for the regular standard deduction, and am claiming no dependents, credits or other deductions. I have no other income, adjustments, payments or additional taxes.</label></p>
        <button className="btn-secondary">Calculate and save worksheet</button>
      </fieldset>
    </form>
    {lines&&<>
      <table><thead><tr><th>Form 1040 lines</th><th>Description</th><th>Whole dollars</th></tr></thead><tbody>
        {summary.map(([line,label,amount])=><tr key={line}><td>{line}</td><td>{label}</td><td>{dollars.format(amount)}</td></tr>)}
      </tbody></table>
      <p><button type="button" className="btn-secondary" onClick={()=>{
        const csv=summary.map(([line,label,amount])=>`"${line}",${label},${amount}`).join("\r\n");
        downloadBlob(new Blob(["Form 1040 lines,Description,Whole dollars\r\n",csv],{type:"text/csv;charset=utf-8"}),"2025-federal-wage-worksheet.csv");
      }}>Download worksheet CSV</button></p>
    </>}
    <p><a href={federalForm} target="_blank" rel="noreferrer">2025 Form 1040</a>{" · "}
      <a href="https://www.irs.gov/pub/irs-prior/i1040gi--2025.pdf" target="_blank" rel="noreferrer">2025 Form 1040 instructions</a></p>
  </section>;
}

const careChoices=[
  ["terminalTreatment","Life-sustaining treatment with a terminal condition"],
  ["terminalNutrition","Tube or IV nutrition and hydration with a terminal condition"],
  ["unconsciousTreatment","Life-sustaining treatment when permanently unconscious"],
  ["unconsciousNutrition","Tube or IV nutrition and hydration when permanently unconscious"],
] as const;
const proxyChoices={"undecided":"Undecided","no-proxy":"No proxy","follow-directions":"Follow the written directions",
  "unaddressed-decisions":"Follow my directions and decide situations I did not cover","override-directions":"Allow the proxy to make final decisions"};

function Preference({name,label,value}:{name:string;label:string;value?:string}) {
  return <Field label={label}><select name={name} defaultValue={value??"undecided"}>
    <option value="undecided">Undecided</option><option value="yes">Yes</option><option value="no">No</option>
  </select></Field>;
}

export function AlabamaDirectivePreparation({value,disabled,save}:Props<EstatePreparation>) {
  const form=useFormError();
  return <section className="card"><h3>Alabama advance directive worksheet</h3>
    <p>Record your choices for Sections 1 through 3 of Alabama’s advance directive. Transfer them to the state form and review the signing instructions with your proxy and witnesses.</p>
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await save({form:"al-advance-directive",...Object.fromEntries(fields)});
    })}>
      {form.error&&<ErrorNote message={form.error}/>}
      <fieldset disabled={disabled}>
        <Field label="Your full name"><input name="declarant" maxLength={120} required defaultValue={value?.declarant}/></Field>
        {careChoices.map(([name,label])=><Preference key={name} name={name} label={label} value={value?.[name]}/>)}
        <Field label="Primary health care proxy"><input name="proxy" maxLength={120} defaultValue={value?.proxy}/></Field>
        <Field label="Alternate health care proxy"><input name="alternate" maxLength={120} defaultValue={value?.alternate}/></Field>
        <Field label="Proxy authority"><select name="proxyAuthority" defaultValue={value?.proxyAuthority??"undecided"}>
          {Object.entries(proxyChoices).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select></Field>
        <Preference name="proxyNutrition" label="Proxy may decide whether to provide tube or IV nutrition and hydration" value={value?.proxyNutrition}/>
        <Field label="People to consult in addition to your proxy"><input name="consultWith" maxLength={300} defaultValue={value?.consultWith}/></Field>
        <Field label="Additional directions"><textarea name="additionalDirections" maxLength={1500} defaultValue={value?.additionalDirections}/></Field>
        <button className="btn-secondary">Save worksheet</button>
      </fieldset>
    </form>
    {value&&<p><button type="button" className="btn-secondary" onClick={()=>{
      const lines=["Alabama advance directive preparation worksheet",`Official form: ${alForm}`,"",
        `Name: ${value.declarant}`, ...careChoices.map(([name,label])=>`${label}: ${value[name]}`),
        `Primary proxy: ${value.proxy}`,`Alternate proxy: ${value.alternate}`,
        `Proxy authority: ${proxyChoices[value.proxyAuthority as keyof typeof proxyChoices]}`,`Proxy nutrition and hydration decision: ${value.proxyNutrition}`,
        `Additional people to consult: ${value.consultWith}`,`Additional directions: ${value.additionalDirections}`,"",
        "Transfer your instructions to the official form and follow its signature and witnessing directions."];
      downloadBlob(new Blob([lines.join("\r\n")],{type:"text/plain;charset=utf-8"}),"Alabama-advance-directive-worksheet.txt");
    }}>Download worksheet</button></p>}
    <p><a href={alForm} target="_blank" rel="noreferrer">Alabama’s advance directive form and signing instructions</a></p>
  </section>;
}
