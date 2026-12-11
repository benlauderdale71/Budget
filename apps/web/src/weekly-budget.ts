// All dates are civil calendar dates. UTC arithmetic prevents timezone/DST drift.
export type BudgetLine = {id:string;name:string;amountMinor:number;period:"first"|"second";dueDay:number|null;kind:"fixed"|"variable"};
export type Posted = {id:string;date:string;amountMinor:number};
const iso=(n:number)=>new Date(n).toISOString().slice(0,10);
const day=86400000;
const timestamp=(date:string)=>Date.parse(date+"T00:00:00Z");
export function dueDate(month:string,dueDay:number|null):string|null {
  if(dueDay==null)return null;
  const [y,m]=month.split("-").map(Number);
  const end=new Date(Date.UTC(y,m,0)).getUTCDate();
  return month+"-"+String(Math.min(dueDay,end)).padStart(2,"0");
}
export function orderedLines<T extends BudgetLine>(lines:T[],month:string):T[]{
  return [...lines].sort((a,b)=>(dueDate(month,a.dueDay)??"9999").localeCompare(dueDate(month,b.dueDay)??"9999")||a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
}
export function weeklyBudget<T extends BudgetLine,P extends Posted>(month:string,lines:T[],firstPeriodEndDay:number,payMinor:number|null,outflows:P[],income:Posted[],matches:Map<string,string|null>){
  const [y,m]=month.split("-").map(Number),start=Date.UTC(y,m-1,1),end=Date.UTC(y,m,0);
  const firstFriday=start-((new Date(start).getUTCDay()+2)%7)*day;
  const weeks=[];
  const undated=orderedLines(lines.filter(r=>r.dueDay==null&&r.kind!=="variable"),month);
  for(let friday=firstFriday;friday<=end;friday+=7*day){
    const thursday=friday+6*day,from=Math.max(start,friday),to=Math.min(end,thursday);
    const fromDate=iso(from),toDate=iso(to);
    const actual=outflows.filter(t=>t.date>=fromDate&&t.date<=toDate).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
    const received=income.filter(t=>t.date>=fromDate&&t.date<=toDate).reduce((s,t)=>s+t.amountMinor,0);
    const items=orderedLines(lines,month).flatMap(r=>{
      const due=dueDate(month,r.dueDay);
      if(due){if(due<fromDate||due>toDate)return [];return [{line:r,date:due,amountMinor:r.amountMinor,allocated:false}];}
      if(r.kind!=="variable")return [];
      // Allocate each undated variable allowance across days in its original
      // pay period, preserving exact cents across all overlapping weeks.
      const last=new Date(end).getUTCDate(),cut=Math.min(firstPeriodEndDay,last-1);
      const a=r.period==="first"?1:cut+1,b=r.period==="first"?cut:last;
      const n=b-a+1;
      if(n<=0)return [];
      const lo=Math.max(a,new Date(from).getUTCDate()),hi=Math.min(b,new Date(to).getUTCDate());
      if(lo>hi)return [];
      const amount=Math.floor(r.amountMinor*(hi-a+1)/n)-Math.floor(r.amountMinor*(lo-a)/n);
      return [{line:r,date:month+"-"+String(lo).padStart(2,"0"),amountMinor:amount,allocated:true}];
    }).sort((a,b)=>a.date.localeCompare(b.date)||a.line.name.localeCompare(b.line.name)||a.line.id.localeCompare(b.line.id));
    const planned=items.reduce((s,r)=>s+r.amountMinor,0),spent=actual.reduce((s,t)=>s+t.amountMinor,0);
    const pay=friday>=start?payMinor??0:0;
    const unplanned=actual.filter(t=>!matches.get(t.id)).reduce((s,t)=>s+t.amountMinor,0);
    weeks.push({start:iso(friday),end:iso(thursday),from:fromDate,to:toDate,partial:friday<start||thursday>end,items,actual,planned,spent,pay,received,unplanned});
  }
  return {weeks,undated};
}
