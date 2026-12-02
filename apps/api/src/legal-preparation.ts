import { z } from "zod";

const w2Amount=z.number().int().min(0).max(20_000_000);
const preference=z.enum(["yes","no","undecided"]);
const contact=z.string().trim().max(120);

export const preparation=z.discriminatedUnion("form",[
  z.object({form:z.literal("us-1040-w2-2025"),wagesMinor:w2Amount,withholdingMinor:w2Amount,eligibilityReviewed:z.literal(true)}),
  z.object({form:z.literal("al-advance-directive"),declarant:contact.min(1),terminalTreatment:preference,terminalNutrition:preference,
    unconsciousTreatment:preference,unconsciousNutrition:preference,proxy:contact,alternate:contact,
    proxyAuthority:z.enum(["no-proxy","follow-directions","unaddressed-decisions","override-directions","undecided"]),
    proxyNutrition:preference,consultWith:z.string().trim().max(300),additionalDirections:z.string().trim().max(1500)}),
]);

type FederalWagePreparation=Extract<z.infer<typeof preparation>,{form:"us-1040-w2-2025"}>;

// IRS 2025 Form 1040, single standard deduction and Publication 1040, Sections A / Tax Table.
export function federalWageLines(input:FederalWagePreparation) {
  const wages=Math.round(input.wagesMinor/100), withholding=Math.round(input.withholdingMinor/100);
  const deduction=15_750, taxable=Math.max(0,wages-deduction);
  let taxBasis=taxable;
  if(taxable<25) taxBasis=taxable<5?0:taxable<15?10:20;
  else if(taxable<3000) taxBasis=Math.floor(taxable/25)*25+12.5;
  else if(taxable<100_000) taxBasis=Math.floor(taxable/50)*50+25;
  const tax=Math.round((taxBasis*10+Math.max(taxBasis-11_925,0)*2+Math.max(taxBasis-48_475,0)*10+
    Math.max(taxBasis-103_350,0)*2)/100);
  return {wages,withholding,deduction,taxable,tax,refund:Math.max(withholding-tax,0),due:Math.max(tax-withholding,0)};
}

export function preparationDetails(value:z.infer<typeof preparation>) {
  return value.form==="us-1040-w2-2025"?{...value,lines:federalWageLines(value)}:value;
}
