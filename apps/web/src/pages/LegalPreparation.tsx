import { downloadBlob } from "../api.js";
import { parseAmount, todayISO } from "../format.js";
import { alabamaDirectiveDocument, careChoices, directiveReady, proxyChoices, type Directive } from "../alabama-directive.js";
import { ErrorNote, Field, useFormError } from "../ui.js";
import { investmentEntries, ScheduleBDownload, ScheduleBFields, type SchedulePayer } from "./ScheduleBPreparation.js";

type ReturnAmounts={
  wagesMinor:number;withholdingMinor:number;filingStatus:"single"|"joint";
  interestMinor:number;dividendsMinor:number;estimatedMinor:number;exemptInterestMinor:number;
  payers?:SchedulePayer[];
};
type TaxLines={wages:number;withholding:number;adjustedGross:number;estimated:number;payments:number;scheduleB:boolean};
type TaxPreparation=ReturnAmounts & {form:"us-1040-w2-2025";investmentWithholdingMinor:number;qualifiedDividendsMinor:number;
  capitalDistributionsMinor:number;capitalDistributionsReviewed:boolean;
  unemploymentMinor:number;unemploymentWithholdingMinor:number;
  lines:TaxLines & {interest:number;dividends:number;exemptInterest:number;withholding1099:number;qualifiedDividends:number;capitalDistributions:number;unemployment:number;
    deduction:number;taxable:number;tax:number;refund:number;due:number}};
type StatePreparation=ReturnAmounts & {form:"al-40-w2-2025";federalDeductionMinor:number;useTaxMinor:number;
  lines:TaxLines & {investmentIncome:number;federalDeduction:number;deduction:number;
    exemption:number;taxable:number;incomeTax:number;useTax:number;totalTax:number;refund:number;due:number}};
export type Preparation=TaxPreparation|StatePreparation|Directive;
type Props<T>={value:T|undefined;disabled:boolean;save:(value:object|null)=>Promise<void>};

const alForm="https://www.alabamapublichealth.gov/cancer/assets/advdirective.pdf";
const federalForm="https://www.irs.gov/pub/irs-prior/f1040--2025.pdf";
const dollars=new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:0,minimumFractionDigits:0});
const amount=(fields:FormData,name:string)=>parseAmount(String(fields.get(name)??"").trim()||"0","USD");
const asInput=(minor:number|undefined)=>minor===undefined?"":(minor/100).toFixed(2);

export function FederalPreparation({value,disabled,save}:Props<TaxPreparation>) {
  const form=useFormError();
  const lines=value?.lines;
  const summary=lines?[
    ["1a, 1z","Wages",lines.wages],
    ["2a","Tax-exempt interest",lines.exemptInterest],
    ["2b","Taxable interest",lines.interest],
    ["3a","Qualified dividends included in line 3b",lines.qualifiedDividends],
    ["3b","Ordinary dividends",lines.dividends],
    ["7a","Capital gain distributions",lines.capitalDistributions],
    ["Schedule 1 lines 7 and 10, Form 1040 line 8","Unemployment compensation",lines.unemployment],
    ["9, 11a, 11b","Total income and adjusted gross income",lines.adjustedGross],
    ["12e, 14","Standard deduction",lines.deduction],
    ["15","Taxable income",lines.taxable],
    ["16, 18, 22, 24","Federal income tax",lines.tax],
    ["25a","W-2 federal withholding",lines.withholding],
    ["25b","Form 1099 federal withholding",lines.withholding1099],
    ["25d","Total federal withholding",lines.withholding+lines.withholding1099],
    ["26","Estimated payments and prior-year amount applied",lines.estimated],
    ["33","Total payments",lines.payments],
    ["34, 35a","Potential overpayment and refund",lines.refund],
    ["37","Potential balance due",lines.due],
  ] as const:[];
  return <section className="card">
    <h3>2025 federal income worksheet</h3>
    <p>Use this worksheet for a single or married filing jointly U.S. resident return with the regular standard deduction. It supports W-2 wages, simple interest, ordinary and qualified dividends, and unemployment compensation. Leave unused fields blank. The estimate excludes penalties.</p>
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await save({form:"us-1040-w2-2025",wagesMinor:amount(fields,"wages"),withholdingMinor:amount(fields,"withholding"),
        ...investmentEntries(fields),qualifiedDividendsMinor:amount(fields,"qualifiedDividends"),
        capitalDistributionsMinor:amount(fields,"capitalDistributions"),capitalDistributionsReviewed:fields.get("distributionsReviewed")==="on",
        unemploymentMinor:amount(fields,"unemployment"),unemploymentWithholdingMinor:amount(fields,"unemploymentWithholding"),
        investmentWithholdingMinor:amount(fields,"investmentWithholding"),estimatedMinor:amount(fields,"estimated"),
        filingStatus:fields.get("filingStatus"),eligibilityReviewed:fields.get("eligible")==="on"});
    })}>
      {form.error&&<ErrorNote message={form.error}/>}
      <fieldset disabled={disabled}>
        <StatusField defaultValue={value?.filingStatus}/>
        <Field label="Total W-2 box 1 wages"><input name="wages" inputMode="decimal" defaultValue={asInput(value?.wagesMinor)}/></Field>
        <Field label="Total W-2 box 2 federal withholding"><input name="withholding" inputMode="decimal" defaultValue={asInput(value?.withholdingMinor)}/></Field>
        <ScheduleBFields totals={value} payers={value?.payers} federal/>
        <Field label="Qualified dividends included in ordinary dividends"><input name="qualifiedDividends" inputMode="decimal" defaultValue={asInput(value?.qualifiedDividendsMinor)}/></Field>
        <Field label="Capital gain distributions from Form 1099-DIV box 2a"><input name="capitalDistributions" inputMode="decimal"
          defaultValue={asInput(value?.capitalDistributionsMinor)}/></Field>
        <p><label><input type="checkbox" name="distributionsReviewed" defaultChecked={value?.capitalDistributionsReviewed}/>
          {" "}Any box 2a distributions qualify for Form 1040 reporting without Schedule D. I checked the Form 1040 instructions.</label></p>
        <Field label="Federal withholding on the interest and dividend statements"><input name="investmentWithholding" inputMode="decimal" defaultValue={asInput(value?.investmentWithholdingMinor)}/></Field>
        <Field label="Unemployment compensation from Form 1099-G box 1"><input name="unemployment" inputMode="decimal" defaultValue={asInput(value?.unemploymentMinor)}/></Field>
        <Field label="Unemployment withholding from Form 1099-G box 4"><input name="unemploymentWithholding" inputMode="decimal" defaultValue={asInput(value?.unemploymentWithholdingMinor)}/></Field>
        <Field label="Estimated payments and prior-year amount applied"><input name="estimated" inputMode="decimal" defaultValue={asInput(value?.estimatedMinor)}/></Field>
        <p><label><input type="checkbox" name="eligible" required defaultChecked={Boolean(value)}/> I reviewed eligibility for this worksheet. Every taxpayer on this return is under 65 and eligible for the regular standard deduction. The return has no dependents, credits, capital gains or losses other than any eligible box 2a distributions above, foreign accounts or trusts, other income, adjustments, additional deductions or additional taxes.</label></p>
        <button className="btn-secondary">Calculate and save worksheet</button>
      </fieldset>
    </form>
    {lines&&<>
      {lines.capitalDistributions>0&&<p>Form 1040 line 7b indicates eligible distributions reported without Schedule D.</p>}
      {lines.scheduleB&&<p>Complete <a href="https://www.irs.gov/forms-pubs/about-schedule-b-form-1040" target="_blank" rel="noreferrer">federal Schedule B</a> with the payer details before filing.</p>}
      <ScheduleBDownload payers={value?.payers} federal/>
      <table><thead><tr><th>Form 1040 lines</th><th>Description</th><th>Whole dollars</th></tr></thead><tbody>
        {summary.map(([line,label,amount])=><tr key={line}><td>{line}</td><td>{label}</td><td>{dollars.format(amount)}</td></tr>)}
      </tbody></table>
      <p><button type="button" className="btn-secondary" onClick={()=>{
        const csv=summary.map(([line,label,amount])=>`"${line}",${label},${amount}`).join("\r\n");
        downloadBlob(new Blob(["Form 1040 lines,Description,Whole dollars\r\n",csv],{type:"text/csv;charset=utf-8"}),"2025-federal-income-worksheet.csv");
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
    ["5b","Alabama wages",lines.wages],
    ["6","Alabama taxable interest and dividends",lines.investmentIncome],
    ["8, 10","Total income and adjusted gross income",lines.adjustedGross],
    ["11B","Alabama standard deduction",lines.deduction],
    ["12","Federal income tax deduction",lines.federalDeduction],
    ["13","Personal exemption",lines.exemption],
    ["16","Alabama taxable income",lines.taxable],
    ["17, 18","Alabama income tax",lines.incomeTax],
    ["19 / Schedule ATP","Alabama use tax",lines.useTax],
    ["21","Total Alabama tax",lines.totalTax],
    ["22","Alabama withholding",lines.withholding],
    ["23","Estimated and automatic extension payments",lines.estimated],
    ["27, 29","Total payments",lines.payments],
    ["32, 35","Potential overpayment and refund",lines.refund],
    ["30","Potential balance due",lines.due],
  ] as const:[];
  return <section className="card">
    <h3>2025 Alabama income worksheet</h3>
    <p>For full-year residents filing single or jointly with Alabama W-2 wages, taxable interest or dividends. Complete the federal income tax deduction worksheet in the Form 40 instructions before entering that deduction here. Leave unused fields blank.</p>
    <form onSubmit={(event)=>form.run(event,async()=>{
      const fields=new FormData(event.currentTarget);
      await save({form:"al-40-w2-2025",filingStatus:fields.get("filingStatus"),wagesMinor:amount(fields,"wages"),
        withholdingMinor:amount(fields,"withholding"),...investmentEntries(fields),
        federalDeductionMinor:amount(fields,"federalDeduction"),useTaxMinor:amount(fields,"useTax"),estimatedMinor:amount(fields,"estimated"),
        eligibilityReviewed:fields.get("eligible")==="on"});
    })}>
      {form.error&&<ErrorNote message={form.error}/>}
      <fieldset disabled={disabled}>
        <StatusField defaultValue={value?.filingStatus}/>
        <Field label="Total Alabama W-2 box 16 wages"><input name="wages" inputMode="decimal" defaultValue={asInput(value?.wagesMinor)}/></Field>
        <Field label="Total Alabama W-2 box 17 withholding"><input name="withholding" inputMode="decimal" defaultValue={asInput(value?.withholdingMinor)}/></Field>
        <ScheduleBFields totals={value} payers={value?.payers}/>
        <Field label="Federal income tax deduction from the Alabama worksheet"><input name="federalDeduction" inputMode="decimal" defaultValue={asInput(value?.federalDeductionMinor)}/></Field>
        <Field label="Alabama use tax from the state worksheet"><input name="useTax" inputMode="decimal" defaultValue={asInput(value?.useTaxMinor)}/></Field>
        <Field label="Alabama estimated and automatic extension payments"><input name="estimated" inputMode="decimal" defaultValue={asInput(value?.estimatedMinor)}/></Field>
        <p><label><input type="checkbox" name="eligible" required defaultChecked={Boolean(value)}/> This is a full-year Alabama resident return using the standard deduction. The return has no dependents, other income, adjustments or credits. I reviewed the treatment of exempt interest in the state instructions.</label></p>
        <button className="btn-secondary">Calculate and save worksheet</button>
      </fieldset>
    </form>
    {lines&&<>
      {lines.scheduleB&&<p>Review <a href="https://www.revenue.alabama.gov/wp-content/uploads/2026/01/25f40schabdc_blk.pdf" target="_blank" rel="noreferrer">Alabama Schedule B</a> and list your payers and exempt interest separately before filing.</p>}
      <ScheduleBDownload payers={value?.payers}/>
      <table><thead><tr><th>Form 40 lines</th><th>Description</th><th>Whole dollars</th></tr></thead><tbody>
        {summary.map(([line,label,amount])=><tr key={line}><td>{line}</td><td>{label}</td><td>{dollars.format(amount)}</td></tr>)}
      </tbody></table>
      <p><button type="button" className="btn-secondary" onClick={()=>{
        const csv=summary.map(([line,label,amount])=>`"${line}",${label},${amount}`).join("\r\n");
        downloadBlob(new Blob(["Form 40 lines,Description,Whole dollars\r\n",csv],{type:"text/csv;charset=utf-8"}),"2025-alabama-income-worksheet.csv");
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
