import type { ReactNode } from "react";
import { Money } from "./ui.js";
export function shortDate(date:string){return new Date(date+"T00:00:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"});}
export function fridayOf(date:string){const d=new Date(date+"T00:00:00Z");d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+2)%7);return d.toISOString().slice(0,10);}
export function thursdayOf(friday:string){const d=new Date(friday+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+6);return d.toISOString().slice(0,10);}
export function FinanceMetric({label,minor,hint,emphasis=false,neutral=false}:{label:string;minor:number|null;hint?:string;emphasis?:boolean;neutral?:boolean}){
 return <div className={"finance-metric"+(emphasis?" finance-metric-primary":"")}><span>{label}</span><strong>{minor===null?"—":<Money minor={minor} tone={!neutral}/>}</strong>{hint&&<small>{hint}</small>}</div>;
}
export function StatusPill({children,tone="neutral"}:{children:ReactNode;tone?:"neutral"|"good"|"warn"|"bad"}){return <span className={"finance-status "+tone}>{children}</span>;}
