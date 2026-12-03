import { isIsoDate } from "@budgetcents/domain";
import { z } from "zod";
import { id, nowIso } from "./crypto.js";
import type { Database } from "./db.js";
import { ApiError } from "./finance.js";
import { openProviderSecret,sealProviderSecret } from "./providers/secrets.js";

const bureau=z.enum(["Equifax","Experian","TransUnion"]);
const date=z.string().refine(isIsoDate);
const label=z.string().trim().min(1).max(120);
const points=z.number().int().min(0).max(1000);
const money=z.number().int().min(0).max(1e11);
const score=z.object({value:points,model:label,minimum:points,maximum:points}).strict().refine(
  ({value,minimum,maximum})=>minimum<maximum&&value>=minimum&&value<=maximum,
  "Score outside the provider's published range.");
export const creditFile=z.object({
  score:score.nullable(),
  factors:z.array(z.object({code:label,description:z.string().trim().min(1).max(240)}).strict()).max(12),
  accounts:z.array(z.object({lender:label,type:label,status:label,openedOn:date.nullable(),
    balanceMinor:money.nullable(),limitMinor:money.nullable()}).strict()).max(150),
  inquiries:z.array(z.object({lender:label,date,type:z.enum(["hard","soft"])}).strict()).max(150),
  refreshDays:z.number().int().min(1).max(366).nullable(),
}).strict();
export const manualCreditScore=z.object({bureau,date,score,confirmed:z.literal(true)}).strict();
export const creditReportScope="user_id=$1 AND household_id=$2 AND space_id=$3";
export type ReportRow={id:string;enrollment_id:string|null;source:"partner"|"manual";bureau:z.infer<typeof bureau>;
  report_date:string;sealed_details:string};

function aad(scope:string[],row:Pick<ReportRow,"id"|"enrollment_id"|"source"|"bureau"|"report_date">) {
  return JSON.stringify(["credit-file",...scope,row.id,row.enrollment_id,row.source,row.bureau,row.report_date]);
}
export async function saveCreditReport(db:Database,scope:string[],bureau:ReportRow["bureau"],date:string,
  details:z.infer<typeof creditFile>,enrollmentId:string|null) {
  const row={id:id(),enrollment_id:enrollmentId,source:enrollmentId?"partner":"manual",bureau,report_date:date} as const;
  const serverTime=nowIso();
  if(date>serverTime.slice(0,10)||details.inquiries.some((item)=>item.date>date)||details.accounts.some((item)=>item.openedOn&&item.openedOn>date)) {
    throw new ApiError(400,"A credit report contains a date after its reporting date or today's date.");
  }
  await db.query(`INSERT INTO credit_monitoring_reports(id,user_id,household_id,space_id,enrollment_id,source,bureau,report_date,sealed_details,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[row.id,...scope,row.enrollment_id,row.source,row.bureau,row.report_date,
    sealProviderSecret(JSON.stringify(details),aad(scope,row)),serverTime]);
  return row.id;
}

export function readCreditReport(scope:string[],row:ReportRow) {
  const details=creditFile.parse(JSON.parse(openProviderSecret(row.sealed_details,aad(scope,row))));
  return {id:row.id,bureau:row.bureau,date:row.report_date,source:row.source,...details};
}
