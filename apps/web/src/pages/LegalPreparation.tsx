import { downloadBlob } from "../api.js";
import { parseAmount, todayISO } from "../format.js";
import { alabamaDirectiveDocument, careChoices, directiveReady, proxyChoices, type Directive } from "../alabama-directive.js";
import { ErrorNote, Field, useFormError } from "../ui.js";

type TaxPreparation={form:"us-1040-w2-2025";wagesMinor:number;withholdingMinor:number;filingStatus:"single"|"joint";
  lines:{wages:number;withholding:number;deduction:number;taxable:number;tax:number;refund:number;due:number}};
type StatePreparation={form:"al-40-w2-2025";wagesMinor:number;withholdingMinor:number;filingStatus:"single"|"joint";
  federalDeductionMinor:number;useTaxMinor:number;lines:{wages:number;withholding:number;federalDeduction:number;deduction:number;
    exemption:number;taxable:number;incomeTax:number;useTax:number;totalTax:number;refund:number;due:number}};
export type Preparation=TaxPreparation|StatePreparation|Directive;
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
    <p>Use this worksheet for a single or married filing jointly U.S. resident return with only W‑2 wages and the regular standard deduction. Review the IRS instructions for credits, adjustments, Schedule 1-A deductions, additional taxes and penalties before using these figures.</p>
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await save({form:"us-1040-w2-2025",wagesMinor:parseAmount(String(fields.get("wages")),"USD"),
        withholdingMinor:parseAmount(String(fields.get("withholding")),"USD"),filingStatus:fields.get("filingStatus"),eligibilityReviewed:fields.get("eligible")==="on"});
    })}>
      {form.error&&<ErrorNote message={form.error}/>}
      <fieldset disabled={disabled}>
        <StatusField defaultValue={value?.filingStatus}/>
        <Field label="Total W‑2 box 1 wages"><input name="wages" inputMode="decimal" defaultValue={value?(value.wagesMinor/100).toFixed(2):""} required/></Field>
        <Field label="Total W‑2 box 2 federal withholding"><input name="withholding" inputMode="decimal" defaultValue={value?(value.withholdingMinor/100).toFixed(2):""} required/></Field>
        <p><label><input type="checkbox" name="eligible" required defaultChecked={Boolean(value)}/> I reviewed eligibility for the selected status. Every taxpayer on this return is under 65 and eligible for the regular standard deduction. The return has no dependents, credits, additional deductions, other income, adjustments, payments or additional taxes.</label></p>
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

function StatusField({defaultValue}:{defaultValue?:"single"|"joint"}) {
  return <Field label="Filing status"><select name="filingStatus" defaultValue={defaultValue??"single"}>
    <option value="single">Single</option><option value="joint">Married filing jointly</option>
  </select></Field>;
}

export function AlabamaWagePreparation({value,disabled,save}:Props<StatePreparation>) {
  const form=useFormError();
  const lines=value?.lines;
  const summary=lines?[
    ["5b, 8, 10","Alabama wages and adjusted gross income",lines.wages],
    ["11B","Alabama standard deduction",lines.deduction],
    ["12","Federal income tax deduction",lines.federalDeduction],
    ["13","Personal exemption",lines.exemption],
    ["16","Alabama taxable income",lines.taxable],
    ["17, 18","Alabama income tax",lines.incomeTax],
    ["19 / Schedule ATP","Alabama use tax",lines.useTax],
    ["21","Total Alabama tax",lines.totalTax],
    ["22, 27, 29","Alabama withholding and payments",lines.withholding],
    ["32, 35","Potential overpayment and refund",lines.refund],
    ["30","Potential balance due",lines.due],
  ] as const:[];
  const asInput=(minor:number|undefined)=>minor===undefined?"":(minor/100).toFixed(2);
  return <section className="card">
    <h3>2025 Alabama wage worksheet</h3>
    <p>For full-year residents filing single or jointly with only Alabama W‑2 wages. Complete the federal income tax deduction worksheet in the Form 40 instructions before entering that deduction here.</p>
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      const amount=(name:string)=>parseAmount(String(fields.get(name)),"USD");
      await save({form:"al-40-w2-2025",filingStatus:fields.get("filingStatus"),wagesMinor:amount("wages"),
        withholdingMinor:amount("withholding"),federalDeductionMinor:amount("federalDeduction"),useTaxMinor:amount("useTax"),
        eligibilityReviewed:fields.get("eligible")==="on"});
    })}>
      {form.error&&<ErrorNote message={form.error}/>}
      <fieldset disabled={disabled}>
        <StatusField defaultValue={value?.filingStatus}/>
        <Field label="Total Alabama W‑2 box 16 wages"><input name="wages" inputMode="decimal" required defaultValue={asInput(value?.wagesMinor)}/></Field>
        <Field label="Total Alabama W‑2 box 17 withholding"><input name="withholding" inputMode="decimal" required defaultValue={asInput(value?.withholdingMinor)}/></Field>
        <Field label="Federal income tax deduction from the Alabama worksheet"><input name="federalDeduction" inputMode="decimal" required defaultValue={asInput(value?.federalDeductionMinor)}/></Field>
        <Field label="Alabama use tax from the state worksheet"><input name="useTax" inputMode="decimal" required defaultValue={asInput(value?.useTaxMinor)}/></Field>
        <p><label><input type="checkbox" name="eligible" required defaultChecked={Boolean(value)}/> This is a full-year Alabama resident return. I will take the standard deduction. The return has no dependents, other income, adjustments, credits or payments other than withholding.</label></p>
        <button className="btn-secondary">Calculate and save worksheet</button>
      </fieldset>
    </form>
    {lines&&<>
      <table><thead><tr><th>Form 40 lines</th><th>Description</th><th>Whole dollars</th></tr></thead><tbody>
        {summary.map(([line,label,amount])=><tr key={line}><td>{line}</td><td>{label}</td><td>{dollars.format(amount)}</td></tr>)}
      </tbody></table>
      <p><button type="button" className="btn-secondary" onClick={()=>{
        const csv=summary.map(([line,label,amount])=>`"${line}",${label},${amount}`).join("\r\n");
        downloadBlob(new Blob(["Form 40 lines,Description,Whole dollars\r\n",csv],{type:"text/csv;charset=utf-8"}),"2025-alabama-wage-worksheet.csv");
      }}>Download worksheet CSV</button></p>
    </>}
    <p><a href="https://www.revenue.alabama.gov/wp-content/uploads/2026/01/25f40.pdf" target="_blank" rel="noreferrer">2025 Alabama Form 40</a>{" · "}
      <a href="https://www.revenue.alabama.gov/wp-content/uploads/2026/01/25f40bk.pdf" target="_blank" rel="noreferrer">2025 Alabama Form 40 instructions</a></p>
  </section>;
}

function Preference({name,label,value}:{name:string;label:string;value?:string}) {
  return <Field label={label}><select name={name} defaultValue={value??"undecided"}>
    <option value="undecided">Undecided</option><option value="yes">Yes</option><option value="no">No</option>
  </select></Field>;
}

export function AlabamaDirectivePreparation({value,disabled,save}:Props<Directive>) {
  const form=useFormError();
  return <section className="card"><h3>Alabama advance directive worksheet</h3>
    <p>Record your choices and download the completed form for printing. Review the form, initial your choices and sign in person with two eligible witnesses. Upload the signed PDF to this case when you’re done.</p>
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await save({form:"al-advance-directive",...Object.fromEntries(fields)});
    })}>
      {form.error&&<ErrorNote message={form.error}/>}
      <fieldset disabled={disabled}>
        <Field label="Your full name"><input name="declarant" maxLength={120} required defaultValue={value?.declarant}/></Field>
        <Field label="Date of birth"><input name="birthDate" type="date" max={todayISO()} defaultValue={value?.birthDate}/></Field>
        {careChoices.map(([name,label])=><Preference key={name} name={name} label={label} value={value?.[name]}/>)}
        <Field label="Primary health care proxy"><input name="proxy" maxLength={120} defaultValue={value?.proxy}/></Field>
        <Field label="Primary proxy address and phone"><input name="proxyContact" maxLength={240} defaultValue={value?.proxyContact}/></Field>
        <Field label="Alternate health care proxy"><input name="alternate" maxLength={120} defaultValue={value?.alternate}/></Field>
        <Field label="Alternate proxy address and phone"><input name="alternateContact" maxLength={240} defaultValue={value?.alternateContact}/></Field>
        <Field label="Proxy authority"><select name="proxyAuthority" defaultValue={value?.proxyAuthority??"undecided"}>
          {Object.entries(proxyChoices).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select></Field>
        <Preference name="proxyNutrition" label="Proxy may decide whether to provide tube or IV nutrition and hydration" value={value?.proxyNutrition}/>
        <Field label="People to consult in addition to your proxy"><input name="consultWith" maxLength={300} defaultValue={value?.consultWith}/></Field>
        <Field label="Additional directions"><textarea name="additionalDirections" maxLength={1500} defaultValue={value?.additionalDirections}/></Field>
        <button className="btn-secondary">Save worksheet</button>
      </fieldset>
    </form>
    {value&&directiveReady(value,todayISO())&&<p><button type="button" className="btn-secondary" onClick={()=>{
      const document=alabamaDirectiveDocument(value,todayISO());
      downloadBlob(new Blob([document],{type:"text/html;charset=utf-8"}),"Alabama-advance-directive.html");
    }}>Download print-ready directive</button> Open the downloaded file and print a copy for signatures.</p>}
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
