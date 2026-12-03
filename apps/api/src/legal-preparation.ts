import { isIsoDate } from "@budgetcents/domain";
import { z } from "zod";

const w2Amount=z.number().int().min(0).max(20_000_000);
const wagesStatus=z.enum(["single","joint"]);
const preference=z.enum(["yes","no","undecided"]);
const contact=z.string().trim().max(120);
const payerAmount=z.object({payer:contact.min(1),kind:z.enum(["interest","dividend","exempt-interest"]),minor:w2Amount.positive()}).strict();
const taxAmounts={
  wagesMinor:w2Amount,withholdingMinor:w2Amount,eligibilityReviewed:z.literal(true),
  interestMinor:w2Amount.default(0),dividendsMinor:w2Amount.default(0),estimatedMinor:w2Amount.default(0),
  exemptInterestMinor:w2Amount.default(0),
  payers:z.array(payerAmount).max(80).optional(),
};
const tennesseeAgent=z.object({name:contact.min(1),relationship:contact,phones:contact,address:z.string().trim().max(240)});
const poaPerson=z.object({name:contact.min(1),phone:contact,address:z.string().trim().max(240)});
const poaGeneral=z.enum(["real-estate","personal-property","stocks-bonds","commodities","banks","business",
  "insurance","estates","claims","maintenance","benefits","retirement","taxes","gifts"]);
const poaSpecific=z.enum(["trust","large-gifts","survivorship","beneficiaries","delegate","waive-survivor","fiduciary"]);

export const preparation=z.discriminatedUnion("form",[
  z.object({form:z.literal("us-1040-w2-2025"),...taxAmounts,
    investmentWithholdingMinor:w2Amount.default(0),qualifiedDividendsMinor:w2Amount.default(0),
    capitalDistributionsMinor:w2Amount.default(0),capitalDistributionsReviewed:z.boolean().default(false),
    unemploymentMinor:w2Amount.default(0),unemploymentWithholdingMinor:w2Amount.default(0),filingStatus:wagesStatus.default("single")}),
  z.object({form:z.literal("al-40-w2-2025"),...taxAmounts,federalDeductionMinor:w2Amount,
    useTaxMinor:w2Amount,filingStatus:wagesStatus}),
  z.object({form:z.literal("al-advance-directive"),declarant:contact.min(1),birthDate:z.union([z.literal(""),z.string().refine(isIsoDate)]).optional(),terminalTreatment:preference,terminalNutrition:preference,
    unconsciousTreatment:preference,unconsciousNutrition:preference,proxy:contact,alternate:contact,
    proxyContact:z.string().trim().max(240).optional(),alternateContact:z.string().trim().max(240).optional(),
    proxyAuthority:z.enum(["no-proxy","follow-directions","unaddressed-decisions","override-directions","undecided"]),
    proxyNutrition:preference,consultWith:z.string().trim().max(300),additionalDirections:z.string().trim().max(1500)}),
  z.object({form:z.literal("tn-advance-directive"),declarant:contact.min(1),
    agent:tennesseeAgent.nullable(),alternate:tennesseeAgent.nullable(),
    agentAuthority:z.enum(["when-incapacitated","any-time","undecided"]),
    care:z.object({unconscious:preference,confused:preference,dependent:preference,endStage:preference,
      resuscitation:preference,lifeSupport:preference,newConditions:preference,nutrition:preference}),
    additionalDirections:z.string().trim().max(1500),donation:z.string().trim().max(400)}),
  z.object({form:z.literal("al-financial-poa"),principal:poaPerson,agent:poaPerson,
    successor:poaPerson.nullable(),secondSuccessor:poaPerson.nullable(),conservator:poaPerson.nullable(),
    guardian:poaPerson.nullable(),
    general:z.array(poaGeneral).max(14),specific:z.array(poaSpecific).max(7),
    instructions:z.string().trim().max(3000)}),
]);

type FederalWagePreparation=Extract<z.input<typeof preparation>,{form:"us-1040-w2-2025"}>;
type AlabamaWagePreparation=Extract<z.input<typeof preparation>,{form:"al-40-w2-2025"}>;
const wholeDollars=(minor=0)=>Math.round(minor/100);
export function taxInvestmentAmounts(input:Pick<FederalWagePreparation,"interestMinor"|"dividendsMinor"|"exemptInterestMinor"|"payers">) {
  if(input.payers===undefined) return {
    interestMinor:input.interestMinor??0,dividendsMinor:input.dividendsMinor??0,exemptInterestMinor:input.exemptInterestMinor??0,
  };
  const totals={interestMinor:0,dividendsMinor:0,exemptInterestMinor:0};
  const keys={interest:"interestMinor",dividend:"dividendsMinor","exempt-interest":"exemptInterestMinor"} as const;
  for(const payer of input.payers) totals[keys[payer.kind]]+=payer.minor;
  return totals;
}

// IRS 2025 Form 1040 instructions, Tax Table and Tax Computation Worksheet.
function federalOrdinaryTax(taxable:number,joint:boolean) {
  let taxBasis=taxable;
  if(taxable<25) taxBasis=taxable<5?0:taxable<15?10:20;
  else if(taxable<3000) taxBasis=Math.floor(taxable/25)*25+12.5;
  else if(taxable<100_000) taxBasis=Math.floor(taxable/50)*50+25;
  const brackets=joint?[23_850,96_950,206_700]:[11_925,48_475,103_350];
  return Math.round((taxBasis*10+Math.max(taxBasis-brackets[0],0)*2+Math.max(taxBasis-brackets[1],0)*10+
    Math.max(taxBasis-brackets[2],0)*2)/100);
}

export function federalWageLines(input:FederalWagePreparation) {
  const wages=wholeDollars(input.wagesMinor), withholding=wholeDollars(input.withholdingMinor);
  const {interestMinor,dividendsMinor,exemptInterestMinor}=taxInvestmentAmounts(input);
  const interest=wholeDollars(interestMinor),dividends=wholeDollars(dividendsMinor),exemptInterest=wholeDollars(exemptInterestMinor);
  const qualifiedDividends=wholeDollars(input.qualifiedDividendsMinor);
  const capitalDistributions=wholeDollars(input.capitalDistributionsMinor);
  const unemployment=wholeDollars(input.unemploymentMinor);
  const withholding1099=wholeDollars((input.investmentWithholdingMinor??0)+(input.unemploymentWithholdingMinor??0));
  const investmentWithholding=wholeDollars(input.investmentWithholdingMinor),estimated=wholeDollars(input.estimatedMinor);
  const adjustedGross=wages+interest+dividends+capitalDistributions+unemployment, payments=withholding+withholding1099+estimated;
  const joint=input.filingStatus==="joint";
  const deduction=joint?31_500:15_750,taxable=Math.max(0,adjustedGross-deduction);
  const ordinaryIncome=Math.max(0,taxable-qualifiedDividends-capitalDistributions);
  // Supported taxable income is below the 20% preferential-rate threshold.
  const dividendsAtFifteenPercent=Math.max(0,taxable-Math.max(ordinaryIncome,joint?96_700:48_350));
  const preferentialTax=federalOrdinaryTax(ordinaryIncome,joint)+Math.round(dividendsAtFifteenPercent*0.15);
  const tax=Math.min(federalOrdinaryTax(taxable,joint),preferentialTax);
  return {wages,withholding,interest,dividends,exemptInterest,adjustedGross,investmentWithholding,unemployment,withholding1099,estimated,payments,
    qualifiedDividends,capitalDistributions,scheduleB:interestMinor>150_000||dividendsMinor>150_000,
    deduction,taxable,tax,refund:Math.max(payments-tax,0),due:Math.max(tax-payments,0)};
}

// Alabama 2025 Form 40 instructions. The ranges below mirror the published whole-dollar tax table.
export function alabamaWageLines(input:AlabamaWagePreparation) {
  const wages=wholeDollars(input.wagesMinor), withholding=wholeDollars(input.withholdingMinor);
  const {interestMinor,dividendsMinor,exemptInterestMinor}=taxInvestmentAmounts(input);
  const investmentMinor=interestMinor+dividendsMinor;
  const investmentIncome=wholeDollars(investmentMinor), adjustedGross=wages+investmentIncome;
  const estimated=wholeDollars(input.estimatedMinor), payments=withholding+estimated;
  const federalDeduction=wholeDollars(input.federalDeductionMinor), useTax=wholeDollars(input.useTaxMinor);
  const joint=input.filingStatus==="joint";
  const decrease=adjustedGross<26_000?0:Math.floor((adjustedGross-26_000)/500)+1;
  const deduction=joint?Math.max(5000,8500-175*decrease):Math.max(2500,3000-25*decrease);
  const exemption=joint?3000:1500;
  const taxable=Math.max(0,adjustedGross-deduction-exemption-federalDeduction);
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
  return {wages,withholding,investmentIncome,adjustedGross,estimated,payments,
    scheduleB:investmentMinor+exemptInterestMinor>=150_000,
    federalDeduction,deduction,exemption,taxable,incomeTax,useTax,totalTax,
    refund:Math.max(payments-totalTax,0),due:Math.max(totalTax-payments,0)};
}

export function preparationDetails(value:z.infer<typeof preparation>) {
  if(value.form==="us-1040-w2-2025") return {...value,...taxInvestmentAmounts(value),lines:federalWageLines(value)};
  if(value.form==="al-40-w2-2025") return {...value,...taxInvestmentAmounts(value),lines:alabamaWageLines(value)};
  return value;
}
