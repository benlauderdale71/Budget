import { isIsoDate } from "@budgetcents/domain";
import { z } from "zod";

const w2Amount=z.number().int().min(0).max(20_000_000);
const wagesStatus=z.enum(["single","joint"]);
const preference=z.enum(["yes","no","undecided"]);
const contact=z.string().trim().max(120);

export const preparation=z.discriminatedUnion("form",[
  z.object({form:z.literal("us-1040-w2-2025"),wagesMinor:w2Amount,withholdingMinor:w2Amount,eligibilityReviewed:z.literal(true),filingStatus:wagesStatus.default("single")}),
  z.object({form:z.literal("al-40-w2-2025"),wagesMinor:w2Amount,withholdingMinor:w2Amount,federalDeductionMinor:w2Amount,
    useTaxMinor:w2Amount,eligibilityReviewed:z.literal(true),filingStatus:wagesStatus}),
  z.object({form:z.literal("al-advance-directive"),declarant:contact.min(1),birthDate:z.union([z.literal(""),z.string().refine(isIsoDate)]).optional(),terminalTreatment:preference,terminalNutrition:preference,
    unconsciousTreatment:preference,unconsciousNutrition:preference,proxy:contact,alternate:contact,
    proxyContact:z.string().trim().max(240).optional(),alternateContact:z.string().trim().max(240).optional(),
    proxyAuthority:z.enum(["no-proxy","follow-directions","unaddressed-decisions","override-directions","undecided"]),
    proxyNutrition:preference,consultWith:z.string().trim().max(300),additionalDirections:z.string().trim().max(1500)}),
]);

type FederalWagePreparation=Extract<z.input<typeof preparation>,{form:"us-1040-w2-2025"}>;
type AlabamaWagePreparation=Extract<z.infer<typeof preparation>,{form:"al-40-w2-2025"}>;

// IRS 2025 Form 1040 instructions, Tax Table and Tax Computation Worksheet.
export function federalWageLines(input:FederalWagePreparation) {
  const wages=Math.round(input.wagesMinor/100), withholding=Math.round(input.withholdingMinor/100);
  const joint=input.filingStatus==="joint";
  const deduction=joint?31_500:15_750, taxable=Math.max(0,wages-deduction);
  let taxBasis=taxable;
  if(taxable<25) taxBasis=taxable<5?0:taxable<15?10:20;
  else if(taxable<3000) taxBasis=Math.floor(taxable/25)*25+12.5;
  else if(taxable<100_000) taxBasis=Math.floor(taxable/50)*50+25;
  const brackets=joint?[23_850,96_950,206_700]:[11_925,48_475,103_350];
  const tax=Math.round((taxBasis*10+Math.max(taxBasis-brackets[0],0)*2+Math.max(taxBasis-brackets[1],0)*10+
    Math.max(taxBasis-brackets[2],0)*2)/100);
  return {wages,withholding,deduction,taxable,tax,refund:Math.max(withholding-tax,0),due:Math.max(tax-withholding,0)};
}

// Alabama 2025 Form 40 instructions. The ranges below mirror the published whole-dollar tax table.
export function alabamaWageLines(input:AlabamaWagePreparation) {
  const wages=Math.round(input.wagesMinor/100), withholding=Math.round(input.withholdingMinor/100);
  const federalDeduction=Math.round(input.federalDeductionMinor/100), useTax=Math.round(input.useTaxMinor/100);
  const joint=input.filingStatus==="joint";
  const decrease=wages<26_000?0:Math.floor((wages-26_000)/500)+1;
  const deduction=joint?Math.max(5000,8500-175*decrease):Math.max(2500,3000-25*decrease);
  const exemption=joint?3000:1500;
  const taxable=Math.max(0,wages-deduction-exemption-federalDeduction);
  const tableBasis=Math.floor(taxable/100)*100+50;
  let incomeTax:number;
  if(taxable<100) incomeTax=taxable<50?0:1;
  else if(taxable>=100_000) incomeTax=Math.round((joint?4918:4958)+(taxable-100_000)*0.05);
  else {
    const first=joint?1000:500, second=joint?6000:3000;
    const taxHundredths=tableBasis*2+Math.max(0,tableBasis-first)*2+Math.max(0,tableBasis-second);
    incomeTax=Math.round(taxHundredths/100);
  }
  const totalTax=incomeTax+useTax;
  return {wages,withholding,federalDeduction,deduction,exemption,taxable,incomeTax,useTax,totalTax,
    refund:Math.max(withholding-totalTax,0),due:Math.max(totalTax-withholding,0)};
}

export function preparationDetails(value:z.infer<typeof preparation>) {
  if(value.form==="us-1040-w2-2025") return {...value,lines:federalWageLines(value)};
  if(value.form==="al-40-w2-2025") return {...value,lines:alabamaWageLines(value)};
  return value;
}
