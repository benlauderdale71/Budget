import { createHash, createHmac, generateKeyPairSync, randomUUID, sign as signPayload, verify } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { addDays } from "@budgetcents/domain";
import { createApp } from "../src/http.js";
import { openMemoryDatabase, type Database } from "../src/db.js";
import { pollBankHistory } from "../src/providers/bank-sync.js";
import { sealProviderSecret } from "../src/providers/secrets.js";
import { captureDuePortfolios } from "../src/portfolio-capture.js";
import { revalueDueAssets } from "../src/scheduled-asset-values.js";
import { queueDueCreditReviewReminders } from "../src/credit-reviews.js";
import { alabamaWageLines, federalWageLines } from "../src/legal-preparation.js";
import { editPrivateLedger, mergePrivateLedgerEdits, privateLedgerEntries, type LedgerEntry, type PrivateLedger } from "../../web/src/private-ledger.js";
import { editLedgerBudget, ledgerHasPending, migrateSharedLedger, readPrivateLedger } from "../../web/src/private-ledger.js";
import { encryptedBudgetReport, previewEncryptedStatement, saveEncryptedStatement } from "../../web/src/encrypted-budget.js";
import { createVaultKey, openLedger, sealLedger } from "../../web/src/vault-crypto.js";
import { refreshEncryptedBank, type BankDeviceConfig } from "../../../scripts/encrypted-bank-engine.js";
import { alabamaDirectiveDocument, type Directive } from "../../web/src/alabama-directive.js";
import { alabamaPowerDocument, type AlabamaPower } from "../../web/src/alabama-power-document.js";
import { tennesseeDirectiveDocument, type TennesseeDirective } from "../../web/src/tennessee-directive-document.js";

let db: Database;
let activeDatabase: Database | undefined;
afterEach(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await activeDatabase?.close(); activeDatabase=undefined; });

async function fixture() {
  db = activeDatabase = await openMemoryDatabase();
  const app = createApp(db);
  async function request(path: string, token: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
    return app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function call(path: string, token: string, body?: unknown, method?: string) {
    const response = await request(path, token, body, method);
    return { status: response.status, data: await response.json() };
  }
  async function person(name: string) {
    const user = await call("/api/auth/register", "", { email: `${name}@example.com`, displayName: name, householdName: `${name} household`, password: "test-passphrase" });
    expect(user.status).toBe(200);
    await db.query("UPDATE users SET email_verified_at=$1 WHERE id=$2", [new Date().toISOString(), user.data.user.id]);
    return { id: user.data.user.id as string, token: user.data.token as string };
  }
  const owner = await person("Owner"), helper = await person("Helper"), other = await person("Other");
  const homes = await call("/api/households", owner.token);
  const hid = homes.data.households[0].id as string;
  const root = `/api/households/${hid}`, base = `${root}/planning-workspaces`;
  for (const member of [helper, other]) await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'readonly',$3)", [hid, member.id, new Date().toISOString()]);
  const dashboard = (await call(`${root}/dashboard`, owner.token)).data;
  const snapshot = (await call(`${base}/snapshot`, owner.token)).data;
  const today = snapshot.asOf as string, spaceId = dashboard.spaceId as string;
  const evidence = Buffer.from("Fixture's private proof of purchase.");
  await db.query("INSERT INTO physical_asset_documents(id,household_id,owner_user_id,filename,data_base64,fingerprint,size_bytes,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", ["proof", hid, owner.id, "receipt.txt", evidence.toString("base64"), "fixture", evidence.length, new Date().toISOString()]);
  return { app, request, call, person, owner, helper, other, root, base, hid, today, spaceId, evidence };
}

it("isolates Apple sign-in proofs from Android and rejects reused codes", async () => {
  const f = await fixture();
  const verifier = "q".repeat(43), state = "w".repeat(43), challenge = createHash("sha256").update(verifier).digest("base64url");
  const issued = await f.call("/api/auth/apple/authorize", f.owner.token, {state,challenge});
  expect(issued.status).toBe(200);
  const proof = {code:issued.data.code,verifier,state};
  expect((await f.call("/api/auth/android/exchange","",proof)).status).toBe(401);
  const exchanged = await f.call("/api/auth/apple/exchange","",proof);
  expect(exchanged.status).toBe(200);
  expect((await f.call("/api/auth/apple/exchange","",proof)).status).toBe(401);
  expect((await f.call("/api/households",exchanged.data.token)).data.households[0].id).toBe(f.hid);
});

it("keeps statement imports, accounts and envelope changes in the encrypted budget",async()=>{
  const source:PrivateLedger={asOf:"2025-10-10",currency:"USD",totalEntries:0,accounts:[],envelopes:[],entries:[]};
  const account={id:"a",name:"Private checking",currency:"USD",kind:"account" as const};
  const savings={...account,id:"b",name:"Savings"};
  const category={id:"c",name:"Groceries",kind:"category" as const};
  const budget=[account,savings,category,{id:"c-2025-10",month:"2025-10",categoryId:"c",amountMinor:5000,kind:"assignment" as const}]
    .reduce(editLedgerBudget,source);
  const settled=mergePrivateLedgerEdits(source,budget).ledger;
  const csv="Date,Payee,Amount\n2025-10-02,Market,-12.25";
  const [row]=await previewEncryptedStatement(csv,"csv",account,settled);
  expect(row.issue).toBe("");
  const imported=saveEncryptedStatement(settled,[{...row.entry,categoryId:category.id}]);
  expect(()=>saveEncryptedStatement(imported,[row.entry])).toThrow(/changed/);
  expect((await previewEncryptedStatement(csv,"csv",account,imported))[0].issue).toMatch(/duplicate/);
  const [second]=await previewEncryptedStatement(csv,"csv",account,settled);
  expect(second.entry.id).toBe(row.entry.id);
  expect(mergePrivateLedgerEdits(mergePrivateLedgerEdits(settled,imported).ledger,saveEncryptedStatement(settled,[second.entry])).conflicts)
    .toEqual([row.entry.id]);
  const transfer:LedgerEntry={id:"transfer",date:"2025-10-03",payee:"Transfer",accountId:"a",counterAccountId:"b",
    currency:"USD",amountMinor:-1000,type:"transfer",bankStatus:"private"};
  const final=editPrivateLedger(imported,transfer.id,transfer);
  const key=createVaultKey(),sealed=await sealLedger("house","space",final,key);
  expect(JSON.stringify(sealed)).not.toMatch(/Private checking|Groceries|Market/);
  const opened=readPrivateLedger(await openLedger(sealed,"house","space",key));
  expect(ledgerHasPending(opened)).toBe(true);
  expect(encryptedBudgetReport(opened,"2025-10","2025-10-10")).toMatchObject({
    accounts:[{id:"a",balance:-2225},{id:"b",balance:1000}],
    currencies:[{currency:"USD",outflow:1225,inflow:0}],
    categories:[{id:"c",assigned:5000,spent:1225}],
  });
  const device=editLedgerBudget(settled,{...category,name:"My category"});
  const cloud=mergePrivateLedgerEdits(settled,editLedgerBudget(settled,{...category,name:"New shared category"})).ledger;
  expect(mergePrivateLedgerEdits(cloud,device).conflicts).toEqual(["category:c"]);
});

it("uses an expiring tax handoff and accepts repeat-safe signed provider acknowledgments",async()=>{
  const f=await fixture(),owner=f.owner.token,base=`${f.root}/legal-documents`;
  const secret=Buffer.alloc(32,95);
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","39".repeat(32));
  vi.stubEnv("BUDGETCENTS_TAX_FILING_URL","https://partner.example.com/file");
  vi.stubEnv("BUDGETCENTS_TAX_FILING_SECRET",secret.toString("hex"));
  vi.stubEnv("BUDGETCENTS_TAX_FILING_COVERAGE","US:2025,AL:2025");
  const item=await f.call(base,owner,{kind:"tax",title:"Federal",jurisdiction:"US",taxYear:2025});
  expect(item.status).toBe(201);
  const path=`${base}/${item.data.id}`,partner=`${path}/filing-partner`;
  const manual=(status:string,version:number)=>f.call(`${path}/status`,owner,{version,status,date:f.today,detail:"Case review",reviewed:true});
  expect((await f.call(`${path}/preparation`,owner,{version:1,draft:{form:"us-1040-w2-2025",wagesMinor:6_543_200,
    withholdingMinor:1000,eligibilityReviewed:true}},"PUT")).status).toBe(200);
  expect((await manual("prepared",2)).status).toBe(200);
  const start=()=>f.call(partner,owner,{action:"start",version:3,consent:true,shareWorksheet:true});
  const token=(url:string)=>new URLSearchParams(new URL(url).hash.slice(1)).get("handoff")!;
  const send=async(input:object,valid=true)=>{
    const body=JSON.stringify(input),timestamp=String(Math.floor(Date.now()/1000));
    const signature=createHmac("sha256",secret).update(`${timestamp}.${body}`).digest("hex");
    const response=await f.app.request("/api/webhooks/tax-filing",{method:"POST",body,headers:{
      "content-type":"application/json","x-budgethq-timestamp":timestamp,"x-budgethq-signature":valid?signature:"0".repeat(64),
    }});
    return {status:response.status,data:await response.json()};
  };
  expect((await f.call(partner,f.helper.token)).status).toBe(404);
  const first=await start();
  expect(first.status).toBe(200);
  expect((await start()).status).toBe(409);
  expect((await manual("submitted",3)).status).toBe(409);
  expect((await f.call(partner,owner,{action:"cancel"})).status).toBe(200);
  expect((await send({handoff:token(first.data.url),providerRef:"old",eventId:"claim",type:"claimed"})).status).toBe(409);
  const current=await start(),handoff=token(current.data.url);
  expect(current.status).toBe(200);
  expect(JSON.stringify(await db.query("SELECT * FROM tax_filing_attempts"))).not.toContain(handoff);
  const claim={type:"claimed",eventId:"claim",providerRef:"reference-1",handoff};
  expect((await send(claim,false)).status).toBe(401);
  expect((await send(claim)).data).toMatchObject({authority:"US",taxYear:2025,worksheet:{wagesMinor:6_543_200}});
  expect((await send(claim)).data.duplicate).toBe(true);
  expect((await f.call(partner,owner,{action:"cancel"})).status).toBe(409);
  expect((await f.call(path,owner,{version:3,confirmation:"DELETE"},"DELETE")).status).toBe(409);
  const sent={...claim,type:"submitted",eventId:"submit",authority:"US",taxYear:2025,date:f.today};
  const pdf=Buffer.from("%PDF-1.4\nProvider signed acceptance fixture\n%%EOF\n");
  const accepted={...sent,type:"accepted",eventId:"accept",pdf:pdf.toString("base64")};
  expect((await send(accepted)).status).toBe(409);
  expect((await send({...sent,authority:"AL"})).status).toBe(409);
  expect((await send(sent)).status).toBe(200);
  expect((await send(claim)).data.worksheet).toBeNull();
  expect((await send(accepted)).status).toBe(200);
  expect((await send(accepted)).data.duplicate).toBe(true);
  expect((await send({...accepted,type:"rejected"})).status).toBe(409);
  const result=await f.call(path,owner);
  expect(result.data.case.status).toBe("accepted");
  expect(result.data.history[0]).toMatchObject({status:"accepted",document_revision:1});
  expect(JSON.stringify(await db.query("SELECT encrypted_payload FROM legal_document_revisions"))).not.toContain(pdf.toString("base64"));
  const saved=await f.request(`${path}/revisions/1`,owner);
  expect(Buffer.from(await saved.arrayBuffer())).toEqual(pdf);
});

it("versions encrypted vault writes and keeps credit comparisons private", async () => {
  const f=await fixture();
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","ac".repeat(32));
  const remote=`${f.root}/encrypted-vault?spaceId=${f.spaceId}`;
  const envelope={format:1,owner:f.owner.id,space:f.spaceId,iv:"A".repeat(16),ciphertext:"A".repeat(50)};
  expect((await f.call(remote,f.owner.token,{version:0,envelope},"PUT")).data.version).toBe(1);
  expect((await f.call(remote,f.owner.token,{version:0,envelope},"PUT")).status).toBe(409);
  expect((await f.call(remote,f.helper.token,{version:0,envelope},"PUT")).status).toBe(400);
  expect((await f.call(remote,f.helper.token)).data).toMatchObject({version:0,envelope:null});
  expect((await f.call(remote,f.owner.token,{version:1,envelope:null},"PUT")).data.version).toBe(2);
  expect((await f.call(remote,f.owner.token,{version:1,envelope},"PUT")).status).toBe(409);
  const reports=`${f.root}/credit-reviews?spaceId=${f.spaceId}`;
  const earlier=addDays(f.today,-30);
  const metrics={openAccounts:4,hardInquiries:1,derogatoryItems:0,collections:0,reportedBalanceMinor:10000};
  expect((await f.call(reports,f.owner.token,{bureau:"Equifax",date:earlier,metrics,confirmed:true})).status).toBe(201);
  expect((await f.call(reports,f.owner.token,{bureau:"Equifax",date:f.today,metrics:{...metrics,hardInquiries:2},confirmed:true})).status).toBe(201);
  expect((await f.call(reports,f.owner.token)).data.reports[0]).toMatchObject({previousDate:earlier,changes:{hardInquiries:1}});
  expect((await f.call(reports,f.helper.token)).data.reports).toEqual([]);
  expect(JSON.stringify(await db.query("SELECT sealed_snapshot FROM credit_report_reviews"))).not.toContain("hardInquiries");
  const alerts=`${f.root}/credit-reviews/schedule?spaceId=${f.spaceId}`;
  const options={bureau:"Equifax",firstDue:f.today,intervalDays:14};
  expect((await f.call(alerts,f.owner.token,{...options,intervalDays:1},"PUT")).status).toBe(400);
  expect((await f.call(alerts,f.owner.token,options,"PUT")).status).toBe(200);
  expect((await f.call(reports,f.owner.token)).data.schedules).toEqual([{...options,dueOn:addDays(f.today,14),email:false}]);
  expect((await f.call(reports,f.helper.token)).data.schedules).toEqual([]);
  expect((await f.call(`${f.root}/credit-reviews/schedule/Equifax?spaceId=${f.spaceId}`,f.owner.token,undefined,"DELETE")).status).toBe(200);
  expect((await f.call(reports,f.owner.token)).data.schedules).toEqual([]);
});

it("queues a private credit review reminder once and expires an unsent reminder when removed",async()=>{
  const f=await fixture();
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED","true");
  vi.stubEnv("RESEND_API_KEY","fixture-mail-key");
  vi.stubEnv("RESEND_FROM","notices@example.test");
  const path=`${f.root}/credit-reviews/schedule`;
  const schedule={bureau:"Experian",firstDue:f.today,intervalDays:30,email:true};
  expect((await f.call(path,f.owner.token,schedule,"PUT")).status).toBe(200);
  expect((await f.call(path,f.helper.token,{...schedule,email:false},"PUT")).status).toBe(200);
  await queueDueCreditReviewReminders(db);
  await queueDueCreditReviewReminders(db);
  const rows=await db.query("SELECT user_id,to_email,body,transport_status FROM outbox WHERE subject='Budget HQ Pro review reminder'");
  expect(rows).toEqual([{user_id:f.owner.id,to_email:"owner@example.com",body:expect.not.stringContaining("Experian"),transport_status:"queued"}]);
  expect((await f.call(`${path}/Experian`,f.owner.token,undefined,"DELETE")).status).toBe(200);
  expect(await db.query("SELECT transport_status FROM outbox WHERE subject='Budget HQ Pro review reminder'")).toEqual([{transport_status:"expired"}]);
});

it("requires scoped credit consent and accepts only authenticated, repeat-safe partner events",async()=>{
  const f=await fixture(),secret=Buffer.alloc(32,12), path=`${f.root}/credit-reviews/monitoring?spaceId=${f.spaceId}`;
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","aa".repeat(32));
  vi.stubEnv("BUDGETCENTS_CREDIT_PARTNER_WEBHOOK_SECRET",secret.toString("hex"));
  vi.stubEnv("BUDGETCENTS_CREDIT_PARTNER_ENROLLMENT_URL","https://credit.example.test/enroll");
  vi.stubEnv("BUDGETCENTS_CREDIT_PARTNER_REPORT_PORTAL","https://credit.example.test/disclosures");
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED","true");
  vi.stubEnv("RESEND_API_KEY","fixture-mail-key");
  vi.stubEnv("RESEND_FROM","notices@example.test");
  const preferences=path.replace("?","/preferences?");
  expect((await f.call(path,f.owner.token,{consent:false,emailAlerts:false})).status).toBe(400);
  const originalLink=await f.call(path,f.owner.token,{consent:true,emailAlerts:false});
  expect((await f.call(path,f.owner.token)).data.pending).toEqual({id:originalLink.data.id,expiresAt:originalLink.data.expiresAt});
  expect((await f.call(path,f.helper.token)).data.pending).toBeNull();
  await db.query("UPDATE credit_monitoring_enrollments SET expires_at=$1 WHERE id=$2",["2000-01-01T00:00:00.000Z",originalLink.data.id]);
  expect((await f.call(path,f.owner.token)).data).toMatchObject({status:"closed",pending:null});
  const enrolled=await f.call(path,f.owner.token,{consent:true,emailAlerts:false});
  expect(enrolled.status).toBe(201);
  expect(enrolled.data.id).not.toBe(originalLink.data.id);
  const enrollment=new URL(enrolled.data.url).searchParams.get("enrollment");
  const callback=async(input:object,key=secret)=>{
    const body=JSON.stringify({enrollment,...input}),timestamp=String(Math.floor(Date.now()/1000));
    const signature=createHmac("sha256",key).update(`${timestamp}.${body}`).digest("hex");
    const response=await f.app.request("/api/webhooks/credit-monitoring",{method:"POST",body,
      headers:{"x-budgethq-timestamp":timestamp,"x-budgethq-signature":signature}});
    return { status:response.status,data:await response.json() };
  };
  const report={type:"report",eventId:"report-1",bureau:"Experian",date:f.today,
    metrics:{openAccounts:1,hardInquiries:1,derogatoryItems:0,collections:0,reportedBalanceMinor:321000}};
  expect((await callback(report,Buffer.alloc(32,32))).status).toBe(401);
  expect((await callback(report)).status).toBe(409);
  expect((await callback({type:"enrolled",eventId:"enrolled"})).status).toBe(200);
  const reports=path.replace("?","/reports?"),consent=path.replace("?","/report-consent?");
  expect((await f.call(reports,f.helper.token)).data).toMatchObject({reports:[],portal:null});
  expect((await f.call(reports,f.owner.token)).data.portal).toBe("https://credit.example.test/disclosures");
  const details={score:{value:725,model:"Fixture Score 3",minimum:300,maximum:850},
    factors:[{code:"X",description:"Recent payment history"}],accounts:[{lender:"Private issuer fixture",type:"revolving",status:"current",
      openedOn:addDays(f.today,-90),balanceMinor:3200,limitMinor:10000}],
    inquiries:[{lender:"Private inquiry fixture",date:f.today,type:"hard"}],refreshDays:30};
  expect((await callback({...report,eventId:"no-consent",details})).status).toBe(200);
  expect((await f.call(reports,f.owner.token)).data.reports).toEqual([]);
  expect((await f.call(consent,f.owner.token,{allowed:true},"PUT")).data).toEqual({detailsConsent:true});
  expect((await callback({...report,eventId:"invalid-bounds",details:{...details,score:{...details.score,value:900}}})).status).toBe(400);
  const detailEvent={...report,eventId:"consented-report",details};
  expect((await callback(detailEvent)).data.duplicate).toBe(false);
  expect((await callback(detailEvent)).data.duplicate).toBe(true);
  const [listed]=(await f.call(reports,f.owner.token)).data.reports;
  expect(listed).toMatchObject({source:"partner",score:details.score,accounts:1,inquiries:1,factors:1,refreshDays:30});
  const one=reports.replace("?",`/${listed.id}?`);
  expect((await f.call(one,f.owner.token)).data).toMatchObject(details);
  expect((await f.call(one,f.helper.token)).status).toBe(404);
  expect(JSON.stringify(await db.query("SELECT sealed_details FROM credit_monitoring_reports"))).not.toMatch(/Private issuer fixture|Recent payment history/);
  expect((await f.call(consent,f.owner.token,{allowed:false},"PUT")).data).toEqual({detailsConsent:false});
  expect((await callback({...detailEvent,eventId:"revoked-consent",date:addDays(f.today,-1),
    details:{...details,inquiries:[]}})).status).toBe(200);
  const manual=await f.call(reports.replace("?","/manual?"),f.owner.token,{bureau:"Experian",date:f.today,score:details.score,confirmed:true});
  expect(manual.status).toBe(201);
  expect((await f.call(reports,f.owner.token)).data.reports).toMatchObject([
    {source:"manual",id:manual.data.id},{source:"partner",id:listed.id},
  ]);
  expect((await f.call(one,f.helper.token,undefined,"DELETE")).status).toBe(404);
  expect((await f.call(one,f.owner.token,undefined,"DELETE")).status).toBe(200);
  expect((await f.call(preferences,f.helper.token,{emailAlerts:true},"PUT")).status).toBe(409);
  expect((await f.call(preferences,f.owner.token,{emailAlerts:true},"PUT")).data).toEqual({emailAlerts:true});
  expect((await callback(report)).data.duplicate).toBe(false);
  expect((await callback(report)).data.duplicate).toBe(true);
  expect((await callback({...report,date:addDays(f.today,-1)})).status).toBe(409);
  expect((await callback({type:"alert",eventId:"alert-1",alert:"hard-inquiry",bureau:"Experian",date:f.today})).status).toBe(200);
  expect((await f.call(path,f.owner.token)).data).toMatchObject({status:"active",emailAlerts:true,alerts:[{bureau:"Experian",alert:"hard-inquiry"}]});
  expect(await db.query("SELECT transport_status FROM outbox WHERE subject='Budget HQ Pro review update'")).toEqual([{transport_status:"queued"}]);
  expect((await f.call(preferences,f.owner.token,{emailAlerts:false},"PUT")).data).toEqual({emailAlerts:false});
  expect((await callback({type:"alert",eventId:"alert-2",alert:"collection",bureau:"Experian",date:f.today})).status).toBe(200);
  expect(await db.query("SELECT transport_status FROM outbox WHERE subject='Budget HQ Pro review update'")).toEqual([{transport_status:"expired"}]);
  expect((await f.call(path,f.helper.token)).data).toMatchObject({status:"closed",alerts:[]});
  expect((await f.call(`${f.root}/credit-reviews`,f.owner.token)).data.reports[0].metrics).toEqual(report.metrics);
  expect(JSON.stringify(await db.query("SELECT sealed_snapshot FROM credit_report_reviews"))).not.toContain("321000");
  expect((await f.call(path,f.owner.token,undefined,"DELETE")).status).toBe(200);
  expect((await f.call(reports,f.owner.token)).data.portal).toBeNull();
  expect((await callback({...report,eventId:"report-2"})).status).toBe(409);
});

it("preserves offline ledger edits and detects competing changes without losing unrelated edits",()=>{
  const base:PrivateLedger={asOf:"2026-12-01",currency:"USD",totalEntries:0,entries:[],accounts:[],envelopes:[]};
  const entry=(id:string,payee:string):LedgerEntry=>({id,payee,date:base.asOf,currency:"USD",amountMinor:-400,
    accountId:null,counterAccountId:null,type:"expense",bankStatus:"private"});
  const original=entry("rent","Rent"), another=entry("food","Food"), bill=entry("phone","Phone");
  const cloud=mergePrivateLedgerEdits(base,editPrivateLedger(editPrivateLedger(base,original.id,original),bill.id,bill)).ledger;
  const local=editPrivateLedger(editPrivateLedger(editPrivateLedger(cloud,original.id,{...original,payee:"Local rent"}),another.id,another),bill.id,null);
  const remote=mergePrivateLedgerEdits(cloud,editPrivateLedger(editPrivateLedger(cloud,original.id,{...original,payee:"Remote rent"}),
    bill.id,{...bill,payee:"Remote phone"})).ledger;
  const conflict=mergePrivateLedgerEdits(remote,local);
  expect(conflict.conflicts).toEqual([original.id,bill.id]);
  expect(privateLedgerEntries(conflict.ledger).map(({payee})=>payee)).toEqual(["Food","Remote phone","Remote rent"]);
  const resolved=mergePrivateLedgerEdits(remote,local,new Map([[original.id,"device"],[bill.id,"cloud"]]));
  expect(resolved.conflicts).toEqual([]);
  expect(privateLedgerEntries(resolved.ledger).map(({payee})=>payee)).toEqual(["Food","Remote phone","Local rent"]);
  expect(privateLedgerEntries(editPrivateLedger(resolved.ledger,original.id,null)).map(({id})=>id)).toEqual([another.id,bill.id]);
});

it("checks Alabama wage table ranges and escapes private text in the printable directive",()=>{
  const input={form:"al-40-w2-2025" as const,filingStatus:"joint" as const,wagesMinor:3_536_000,withholdingMinor:150_000,
    federalDeductionMinor:0,useTaxMinor:1200,eligibilityReviewed:true as const};
  expect(alabamaWageLines(input)).toMatchObject({deduction:5175,taxable:27185,incomeTax:1278,useTax:12,refund:210});
  expect(alabamaWageLines({...input,filingStatus:"single",wagesMinor:10_400_000})).toMatchObject({taxable:100000,incomeTax:4958});
  expect(federalWageLines({form:"us-1040-w2-2025",filingStatus:"joint",wagesMinor:4_000_000,withholdingMinor:0,
    eligibilityReviewed:true})).toMatchObject({deduction:31500,taxable:8500,tax:853});
  const directive:Directive={form:"al-advance-directive",declarant:"<Test>",birthDate:"2000-05-20",terminalTreatment:"no",
    terminalNutrition:"yes",unconsciousTreatment:"no",unconsciousNutrition:"no",proxy:"",alternate:"",proxyAuthority:"no-proxy",
    proxyNutrition:"undecided",consultWith:"",additionalDirections:"<script>alert(1)</script>"};
  const html=alabamaDirectiveDocument(directive,"2026-12-01");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  expect(html).toContain("Second witness signature");
  expect(()=>alabamaDirectiveDocument({...directive,terminalTreatment:"undecided"},"2026-12-01")).toThrow();
});

it("pairs cloud vault sessions, denies revoked access and replaces lost approvals with a separate reset code",async()=>{
  const f=await fixture(),owner=f.owner.token;
  const vault=`${f.root}/encrypted-vault?spaceId=${f.spaceId}`,devices=`${f.root}/encrypted-vault/devices?spaceId=${f.spaceId}`;
  const ledger=`${f.root}/encrypted-vault/ledger?spaceId=${f.spaceId}`,source=`${f.root}/encrypted-vault/ledger/source?spaceId=${f.spaceId}`;
  const second=(await f.call("/api/auth/login","",{email:"owner@example.com",password:"test-passphrase"})).data.token;
  const third=(await f.call("/api/auth/login","",{email:"owner@example.com",password:"test-passphrase"})).data.token;
  const enable={action:"enable",label:"Primary browser",resetCode:"r".repeat(43)};
  const envelope={format:1,owner:f.owner.id,space:f.spaceId,iv:"A".repeat(16),ciphertext:"A".repeat(50)};
  const copy={...envelope,format:2};
  expect((await f.call(ledger,owner)).status).toBe(403);
  expect((await f.call(vault,owner,{version:0,envelope},"PUT")).status).toBe(200);
  expect((await f.call(vault,second)).status).toBe(200);
  expect((await f.call(devices,owner,enable)).status).toBe(200);
  expect((await f.call(ledger,owner,{version:0,envelope},"PUT")).status).toBe(400);
  expect((await f.call(ledger,owner,{version:0,envelope:copy},"PUT")).data.version).toBe(1);
  expect((await f.call(ledger,owner,{version:0,envelope:copy},"PUT")).status).toBe(409);
  expect((await f.call(source,owner)).data).toMatchObject({currency:"USD",entries:[],totalEntries:0});
  expect((await f.call(devices,owner,enable)).status).toBe(200);
  expect((await f.call(vault,second)).status).toBe(403);
  expect((await f.call(vault,second,{version:1,envelope:null},"PUT")).status).toBe(403);
  const pair="a".repeat(16);
  expect((await f.call(devices,second,{action:"request",label:"Secondary browser",pairingCode:pair})).status).toBe(200);
  expect((await f.call(devices,second)).data).toMatchObject({current:"pending",devices:[]});
  const pending=(await f.call(devices,owner)).data.devices.find((row:{approved:boolean})=>!row.approved);
  expect(pending).toMatchObject({label:"Secondary browser",current:false});
  const approve={action:"approve",sessionId:pending.id,pairingCode:pair};
  expect((await f.call(devices,third,approve)).status).toBe(403);
  expect((await f.call(devices,owner,{...approve,pairingCode:"x".repeat(16)})).status).toBe(409);
  expect((await f.call(devices,owner,approve)).status).toBe(200);
  expect((await f.call(vault,second)).data).toMatchObject({version:1,envelope});
  expect((await f.call(ledger,second)).data).toMatchObject({version:1,envelope:copy});
  expect((await f.call(devices,owner,{action:"revoke",sessionId:pending.id})).status).toBe(200);
  expect((await f.call(vault,second)).status).toBe(403);
  expect((await f.call(ledger,second)).status).toBe(403);
  expect((await f.call(source,second)).status).toBe(403);
  expect((await f.call(devices,second,{action:"request",label:"Secondary browser",pairingCode:pair})).status).toBe(403);
  const reset={action:"reset",label:"Recovered browser",resetCode:enable.resetCode,newResetCode:"n".repeat(43)};
  expect((await f.call(devices,third,{...reset,resetCode:"x".repeat(43)})).status).toBe(403);
  expect((await f.call(devices,third,reset)).status).toBe(200);
  expect((await f.call(devices,third,reset)).status).toBe(200);
  expect((await f.call(vault,owner)).status).toBe(403);
  expect((await f.call(vault,third)).data.envelope).toEqual(envelope);
  expect((await f.call(devices,owner,reset)).status).toBe(403);
  expect(JSON.stringify(await db.query("SELECT * FROM encrypted_vault_access"))).not.toContain(reset.newResetCode);
});

it("shares encrypted register ciphertext only with approved household members and protects writes",async()=>{
  const f=await fixture(),owner=f.owner.token,reader=f.helper.token,editor=f.other.token;
  const devices=`${f.root}/encrypted-vault/devices?spaceId=${f.spaceId}`;
  const shared=`${f.root}/encrypted-vault/shared-ledger?spaceId=${f.spaceId}`;
  const personal=`${f.root}/encrypted-vault/ledger?spaceId=${f.spaceId}`;
  const source=`${f.root}/encrypted-vault/shared-ledger/source?spaceId=${f.spaceId}`;
  const primary=`${f.root}/encrypted-vault/shared-ledger/primary?spaceId=${f.spaceId}`;
  const helpers=`${f.root}/encrypted-vault/shared-ledger/bank-devices?spaceId=${f.spaceId}`;
  const background="/api/encrypted-bank-sync";
  await db.query("UPDATE memberships SET role='editor' WHERE household_id=$1 AND user_id=$2",[f.hid,f.other.id]);
  expect((await f.call(shared,owner)).status).toBe(403);
  for(const [token,letter] of [[owner,"o"],[reader,"r"],[editor,"e"]]) {
    expect((await f.call(devices,token,{action:"enable",label:"Browser",resetCode:letter.repeat(43)})).status).toBe(200);
    expect((await f.call(devices,token)).data.sharedRegister).toBe(true);
  }
  const envelope={format:2,owner:f.hid,space:f.spaceId,iv:"A".repeat(16),ciphertext:"A".repeat(50)};
  const account=(name:string,visibility:string)=>f.call(`${f.root}/accounts`,owner,
    {name,visibility,kind:"checking",spaceId:f.spaceId});
  const privateAccount=await account("Private reserve","private");
  const sharedAccount=await account("Shared salary","shared");
  expect((await f.call(helpers,owner,{action:"create",label:"Home PC"})).status).toBe(409);
  const post=(accountId:string,payee:string,counterAccountId?:string)=>f.call(`${f.root}/transactions`,owner,{
    spaceId:f.spaceId,accountId,payee,date:f.today,amountMinor:counterAccountId?-300:300,
    type:counterAccountId?"transfer":"income",counterAccountId,bankStatus:"posted",splits:[],
  });
  expect((await post(privateAccount.data.id,"Private income")).status).toBe(201);
  expect((await post(sharedAccount.data.id,"Public income")).status).toBe(201);
  expect((await post(sharedAccount.data.id,"Private transfer description",privateAccount.data.id)).status).toBe(201);
  expect((await f.call(source,reader)).status).toBe(403);
  const draft=await f.call(source,owner);
  expect(draft.data.source.entries.map((entry:{payee:string})=>entry.payee)).toContain("Public income");
  expect(draft.data.source.envelopes).toEqual([]);
  expect(JSON.stringify(draft.data)).not.toMatch(/Private reserve|Private income|Private transfer description/);
  expect((await post(sharedAccount.data.id,"Second public deposit")).status).toBe(201);
  expect((await f.call(shared,owner,{version:0,envelope,sourceProof:draft.data.sourceProof},"PUT")).status).toBe(409);
  const refreshed=await f.call(source,owner);
  expect((await f.call(shared,editor,{version:0,envelope},"PUT")).status).toBe(403);
  expect((await f.call(shared,owner,{version:0,envelope:{...envelope,owner:f.owner.id}},"PUT")).status).toBe(400);
  expect((await f.call(shared,owner,{version:0,envelope,sourceProof:refreshed.data.sourceProof},"PUT")).data).toEqual({version:1});
  expect((await f.call(source,owner)).status).toBe(200);
  expect((await f.call(primary,reader,{enabled:true},"PUT")).status).toBe(403);
  expect((await f.call(primary,owner,{enabled:true},"PUT")).data).toEqual({spaceId:f.spaceId,migrated:true,enabled:true});
  expect((await f.call(primary,reader)).data.enabled).toBe(true);
  expect((await post(sharedAccount.data.id,"New standard write")).status).toBe(409);
  expect((await post(privateAccount.data.id,"Still private")).status).toBe(201);
  expect((await f.call(shared,reader)).data.envelope).toEqual(envelope);
  expect((await f.call(personal,reader)).data.envelope).toBeNull();
  const edited={...envelope,ciphertext:"B".repeat(50)};
  expect((await f.call(shared,reader,{version:1,envelope:edited},"PUT")).status).toBe(403);
  expect((await f.call(shared,editor,{version:1,envelope:edited,rotate:true},"PUT")).status).toBe(403);
  expect((await f.call(shared,editor,{version:1,envelope:null},"PUT")).status).toBe(403);
  expect((await f.call(shared,editor,{version:1,envelope:edited},"PUT")).data).toEqual({version:2});
  expect((await f.call(shared,owner,{version:1,envelope},"PUT")).status).toBe(409);
  expect((await f.call(shared,owner)).data.envelope).toEqual(edited);
  expect((await f.call(helpers,reader,{action:"create",label:"Reader"})).status).toBe(403);
  const granted=await f.call(helpers,owner,{action:"create",label:"Home PC"});
  expect(granted.status).toBe(200);
  const token=granted.data.token;
  expect(JSON.stringify(await db.query("SELECT * FROM encrypted_bank_devices"))).not.toContain(token);
  expect((await f.call(background,owner)).status).toBe(401);
  expect((await f.call(background,token)).data).toMatchObject({version:2,envelope:edited});
  expect((await f.call(f.root+"/dashboard",token)).status).toBe(401);
  expect((await f.call(background,token,{version:2,envelope:{...edited,owner:f.owner.id}},"PUT")).status).toBe(400);
  expect((await f.call(background,token,{version:1,envelope},"PUT")).status).toBe(409);
  expect((await f.call(background,token,{version:2,envelope},"PUT")).data).toEqual({version:3});
  const [listed]= (await f.call(helpers,owner)).data;
  expect(listed).toMatchObject({label:"Home PC"});
  expect((await f.call(helpers,owner,{action:"revoke",deviceId:listed.id})).status).toBe(200);
  expect((await f.call(background,token)).status).toBe(401);
  const again=await f.call(helpers,owner,{action:"create",label:"Home PC again"});
  await db.query("DELETE FROM memberships WHERE household_id=$1 AND user_id=$2",[f.hid,f.helper.id]);
  expect((await f.call(shared,reader)).status).toBe(404);
  expect((await f.call(shared,owner,{version:3,envelope,rotate:true},"PUT")).data).toEqual({version:4});
  expect((await f.call(background,again.data.token)).status).toBe(401);
});

it("migrates shared envelope history without a transaction cap and preserves edited encrypted rows",async()=>{
  const f=await fixture(),owner=f.owner.token;
  const devices=`${f.root}/encrypted-vault/devices?spaceId=${f.spaceId}`,source=`${f.root}/encrypted-vault/shared-ledger/source?spaceId=${f.spaceId}`;
  expect((await f.call(devices,owner,{action:"enable",label:"Browser",resetCode:"o".repeat(43)})).status).toBe(200);
  const account=await f.call(f.root+"/accounts",owner,{name:"Shared ledger",kind:"checking",spaceId:f.spaceId,visibility:"shared"});
  const [bucket]=await db.query<{id:string}>(`SELECT id FROM buckets WHERE space_id=$1 AND kind='expense' AND system_role IS NULL LIMIT 1`,[f.spaceId]);
  const [revision]=await db.query<{plan_revision:number}>("SELECT plan_revision FROM households WHERE id=$1",[f.hid]);
  const plan=await f.call(f.root+"/assignments",owner,{spaceId:f.spaceId,bucketId:bucket.id,periodKey:f.today.slice(0,7),
    amountMinor:5000,planRevision:revision.plan_revision});
  expect(plan.status).toBe(200);
  const split=await f.call(f.root+"/transactions",owner,{spaceId:f.spaceId,accountId:account.data.id,payee:"Allocation sample",
    date:f.today,amountMinor:-300,type:"expense",bankStatus:"posted",notes:"Retained shared notes",
    splits:[{bucketId:bucket.id,amountMinor:300,role:"expense"}]});
  expect(split.status).toBe(201);
  await db.query(`INSERT INTO transactions(id,household_id,space_id,account_id,date,amount_minor,currency,type,payee,bank_status,review_status,created_at,updated_at)
    SELECT 'migration-'||n,$1,$2,$3,$4,-100,'USD','expense','Older shared transaction','posted','reviewed',$5,$5
    FROM generate_series(1,1001) n`,[f.hid,f.spaceId,account.data.id,f.today,new Date().toISOString()]);
  const draft=await f.call(source,owner);
  expect(draft.status).toBe(200);
  const snapshot=readPrivateLedger(draft.data.source);
  expect(snapshot.entries).toHaveLength(1002);
  expect(snapshot.entries.find(row=>row.payee==="Allocation sample")).toMatchObject({
    notes:"Retained shared notes",splits:[{categoryId:bucket.id,amountMinor:300,role:"expense"}],
  });
  expect(encryptedBudgetReport(snapshot,f.today.slice(0,7),f.today).categories.find(row=>row.id===bucket.id))
    .toMatchObject({assigned:5000,spent:300});
  const existing={...snapshot,entries:[],edits:{[split.data.id]:{revision:"local",entry:null}}};
  expect(privateLedgerEntries(migrateSharedLedger(snapshot,existing)).some(row=>row.id===split.data.id)).toBe(false);
  const shared=`${f.root}/encrypted-vault/shared-ledger?spaceId=${f.spaceId}`;
  const primary=`${f.root}/encrypted-vault/shared-ledger/primary?spaceId=${f.spaceId}`;
  const key=createVaultKey(),envelope=await sealLedger(f.hid,f.spaceId,snapshot,key,true);
  expect((await f.call(shared,owner,{version:0,envelope,sourceProof:draft.data.sourceProof},"PUT")).status).toBe(200);
  await db.query("UPDATE transactions SET payee='Updated standard description' WHERE id=$1",[split.data.id]);
  expect((await f.call(primary,owner,{enabled:true},"PUT")).status).toBe(409);
  expect((await f.call(primary,owner)).data.enabled).toBe(false);
});

it("refreshes SimpleFIN locally and retries encrypted writes without duplicating transactions",async()=>{
  const recoveryKey=createVaultKey(),initial:PrivateLedger={asOf:"2025-12-11",currency:"USD",totalEntries:0,
    accounts:[{id:"ledger-account",name:"Private checking",currency:"USD"}],envelopes:[],entries:[]};
  const config:BankDeviceConfig={recoveryKey,token:"b".repeat(43),access:"https://bank-user:bank-pass@bridge.simplefin.org/simplefin",
    rules:[{externalAccountId:"source-bank",ledgerAccountId:"ledger-account",payee:"utility merchant",direction:"outflow",startsAfter:"2025-12-10"}]};
  const testNow=Date.parse("2025-12-12T12:00:00Z"),posted=Date.parse("2025-12-11T12:00:00Z")/1000;
  let version=1,puts=0,bankRequests=0,bankAmount="-21.00";
  let envelope=await sealLedger("house","space",initial,recoveryKey,true);
  const stub:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    const headers=new Headers(init?.headers);
    if(url.origin==="https://bridge.simplefin.org") {
      bankRequests++;
      expect(headers.get("Authorization")).toBe("Basic "+Buffer.from("bank-user:bank-pass").toString("base64"));
      return Response.json({accounts:[{id:"source-bank",name:"Bank",currency:"USD",balance:"0","balance-date":posted,
        transactions:[{id:"id-1",posted,amount:bankAmount,description:"Utility merchant"}]}]});
    }
    expect(url.pathname).toBe("/api/encrypted-bank-sync");
    expect(headers.get("Authorization")).toBe("Bearer "+config.token);
    if(init?.method==="PUT") {
      expect(String(init.body)).not.toMatch(/utility merchant|bank-pass|source-bank|ledger-account/i);
      const body=JSON.parse(String(init.body));
      expect(body.version).toBe(version);
      if(++puts===1) {
        version++;
        const manual=editPrivateLedger(initial,"manual",{id:"manual",date:"2025-12-11",payee:"Manual entry",
          accountId:"ledger-account",counterAccountId:null,currency:"USD",amountMinor:1200,type:"income",bankStatus:"posted"});
        envelope=await sealLedger("house","space",mergePrivateLedgerEdits(initial,manual).ledger,recoveryKey,true);
        return new Response(null,{status:409});
      }
      envelope=body.envelope;
      version++;
    }
    return Response.json({version,envelope});
  };
  expect(await refreshEncryptedBank("https://budget.example",config,{request:stub,now:testNow})).toMatchObject({posted:1,held:0});
  expect(bankRequests).toBe(1);
  expect(puts).toBe(2);
  const opened=readPrivateLedger(await openLedger(envelope,"house","space",recoveryKey));
  expect(privateLedgerEntries(opened).map(row=>row.payee)).toEqual(["Utility merchant","Manual entry"]);
  expect(await refreshEncryptedBank("https://budget.example",config,{request:stub,now:testNow})).toMatchObject({posted:0,held:0});
  bankAmount="-23.00";
  expect(await refreshEncryptedBank("https://budget.example",config,{request:stub,now:testNow})).toMatchObject({posted:0,held:1});
  expect(puts).toBe(2);
});

it("imports an Apple Card statement only to the reviewed account and holds card payments",async()=>{
  const f=await fixture(),owner=f.owner.token;
  await db.query("UPDATE memberships SET role='editor' WHERE household_id=$1 AND user_id=$2",[f.hid,f.other.id]);
  const account=(name:string,kind:string)=>f.call(`${f.root}/accounts`,owner,{name,kind,spaceId:f.spaceId,currency:"USD"});
  const card=await account("Apple Card","credit_card"),different=await account("Other card","credit_card"),cash=await account("Cash","checking");
  const text=[
    "Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By",
    `${f.today},${f.today},MARKET,Market,Grocery,Purchase,12.25,Test`,
    `${f.today},${f.today},CARD PAYMENT,Apple Card,Payment,Payment,-30.00,Test`,
  ].join("\n");
  const preview=(accountId:string)=>f.call(`${f.root}/import/preview`,owner,{spaceId:f.spaceId,accountId,profile:"apple-card",
    format:"csv",text,inflowSign:"positive_in"});
  expect((await preview(cash.data.id)).status).toBe(400);
  const draft=await preview(card.data.id);
  expect(draft.status).toBe(200);
  expect(draft.data.groups[0]).toMatchObject({amountMinor:-1225,payee:"Market",currency:"USD"});
  expect(draft.data.groups[1]).toMatchObject({amountMinor:3000,requiresTransferReview:true});
  const commit=(token:string,accountId:string,...rowNumbers:number[])=>f.call(`${f.root}/import/${draft.data.batchId}/commit`,token,{accountId,rowNumbers});
  expect((await commit(f.other.token,card.data.id,2)).status).toBe(404);
  expect((await commit(owner,different.data.id,2)).status).toBe(400);
  expect((await commit(owner,card.data.id,2,3)).status).toBe(400);
  expect((await commit(owner,card.data.id,2)).data.created).toBe(1);
  expect((await commit(owner,card.data.id,2)).data.duplicate).toBe(true);
});

it("sends an enrolled sandbox bank payment only after authorization and tracks the same provider transfer", async () => {
  const f=await fixture();
  const source=randomUUID(), destination=randomUUID(), savings=randomUUID(), customerA=randomUUID(), customerB=randomUUID(),
    providerId=randomUUID(), savingsTransferId=randomUUID();
  vi.stubEnv("BUDGETCENTS_DWOLLA_MODE","sandbox");
  vi.stubEnv("BUDGETCENTS_DWOLLA_CLIENT_ID","fixture");
  vi.stubEnv("BUDGETCENTS_DWOLLA_SECRET","fixture");
  vi.stubEnv("BUDGETCENTS_DWOLLA_ENROLLMENTS",JSON.stringify([{householdId:f.hid,spaceId:f.spaceId,userId:f.owner.id,accounts:[
    {key:"checking",label:"Test checking",role:"checking",fundingId:source,customerId:customerA},
    {key:"payee",label:"Test biller",role:"payee",fundingId:destination,customerId:customerB},
    {key:"savings",label:"Test savings",role:"savings",fundingId:savings,customerId:customerA}]}]));
  let issued=0, tracked="";
  const mock=vi.fn(async (input:URL|string,init?:RequestInit)=>{
    const url=new URL(String(input));
    expect(url.hostname).toBe("api-sandbox.dwolla.com");
    if(url.pathname==="/token") return Response.json({access_token:"fixture"});
    const customer=url.pathname.split("/")[2];
    if(url.pathname.endsWith("/funding-sources")) {
      const entries=customer===customerA?[[source,"checking"],[savings,"savings"]]:[[destination,"checking"]];
      return Response.json({_embedded:{"funding-sources":entries.map(([id,bankAccountType])=>({
        id,status:"verified",type:"bank",removed:false,channels:["ach"],bankAccountType}))}});
    }
    if(url.pathname.startsWith("/customers/")) return Response.json({id:customer,status:"verified"});
    if(url.pathname==="/transfers") {
      issued+=1;
      const body=JSON.parse(String(init?.body));
      tracked=body.correlationId;
      expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(tracked);
      expect(body.amount).toEqual({currency:"USD",value:"47.25"});
      const resource=body._links.destination.href.endsWith(savings)?savingsTransferId:providerId;
      return new Response(null,{status:201,headers:{location:`https://api-sandbox.dwolla.com/transfers/${resource}`}});
    }
    if(url.pathname===`/transfers/${providerId}`) return Response.json({id:providerId,status:"processed",amount:{currency:"USD",value:"47.25"},correlationId:tracked});
    throw new Error("Unexpected provider request");
  });
  vi.stubGlobal("fetch",mock);
  const route=`${f.root}/external-payments`;
  const input={kind:"bill",source:"checking",destination:"payee",opId:randomUUID(),description:"Utility",amountMinor:4725,dueDate:f.today,consent:true};
  const prepared=await f.call(route,f.owner.token,input);
  expect(prepared.status).toBe(201);
  expect(prepared.data.status).toBe("authorized");
  expect(issued).toBe(0);
  expect((await f.call(route,f.owner.token,input)).data.id).toBe(prepared.data.id);
  const path=`${route}/${prepared.data.id}`;
  expect((await f.call(path,f.helper.token)).status).toBe(404);
  expect((await f.call(path,f.owner.token,{action:"send"})).data.status).toBe("pending");
  expect((await f.call(path,f.owner.token,{action:"send"})).data.status).toBe("pending");
  expect(issued).toBe(1);
  expect((await f.call(path,f.owner.token,{action:"refresh"})).data.status).toBe("processed");
  expect((await f.call(path,f.owner.token)).data.candidates).toEqual([]);
  const goalId=randomUUID();
  await db.query("INSERT INTO goals(id,household_id,space_id,name,target_minor) VALUES($1,$2,$3,'Emergency savings',50000)",[goalId,f.hid,f.spaceId]);
  const transfer={...input,kind:"goal",goalId,destination:"savings",opId:randomUUID(),description:"Goal transfer"};
  const goal=await f.call(route,f.owner.token,transfer);
  expect(goal).toMatchObject({status:201,data:{goalId,status:"authorized"}});
  expect((await f.call(`${route}/${goal.data.id}`,f.owner.token,{action:"send"})).data.status).toBe("pending");
  expect(issued).toBe(2);
});

it("reserves the sandbox envelope once and rejects live or over-budget card requests", async()=>{
  const f=await fixture(), secret="whsec_fixtureIssuingKey000";
  const bucket=randomUUID();
  await db.query(`INSERT INTO buckets(id,household_id,space_id,name,group_name,kind,flex_role,envelope_style,rollover,created_at)
    VALUES($1,$2,$3,'Card allowance','Fixtures','expense','flexible','variable','none',$4)`,[bucket,f.hid,f.spaceId,new Date().toISOString()]);
  await db.query("INSERT INTO assignments(id,household_id,space_id,bucket_id,period_key,amount_minor) VALUES($1,$2,$3,$4,$5,5000)",
    [randomUUID(),f.hid,f.spaceId,bucket,f.today.slice(0,7)]);
  vi.stubEnv("BUDGETCENTS_STRIPE_ISSUING_TEST_SECRET",secret);
  vi.stubEnv("BUDGETCENTS_STRIPE_ISSUING_TEST_CARDS",JSON.stringify([{card:"ic_fixture",label:"Envelope card fixture",
    household:f.hid,space:f.spaceId,owner:f.owner.id,bucket,maxMinor:4000}]));
  const now=Math.floor(Date.now()/1000);
  async function stripe(payload:unknown,key=secret) {
    const body=JSON.stringify(payload);
    const signature=createHmac("sha256",key).update(`${now}.${body}`).digest("hex");
    return f.app.request("/api/webhooks/issuing-sandbox",{method:"POST",body,headers:{"stripe-signature":`t=${now},v1=${signature}`}});
  }
  async function event(live:boolean, key=secret, requestId="iauth_fixture") {
    return stripe({type:"issuing_authorization.request",livemode:live,data:{object:{id:requestId,object:"issuing_authorization",
      card:{id:"ic_fixture"},pending_request:{amount:3500,currency:"usd",merchant_currency:"usd"}}}},key);
  }
  function update(id:string,status:string,created=now,live=false) {
    return stripe({type:"issuing_authorization.updated",livemode:live,created,data:{object:{id,status,object:"issuing_authorization",
      card:"ic_fixture",currency:"usd",approved:true,amount:status==="pending"?3500:0}}});
  }
  function transaction(id:string,type:string,amount:number,live=false,authorization:string|null="iauth_reused") {
    return stripe({type:"issuing_transaction.created",livemode:live,created:now,data:{object:{id,type,amount,object:"issuing.transaction",
      authorization,card:"ic_fixture",currency:"usd"}}});
  }
  expect((await event(false,"invalid")).status).toBe(400);
  expect(await (await event(true)).json()).toEqual({approved:false});
  expect(await (await event(false)).json()).toEqual({approved:true});
  expect(await (await event(false)).json()).toEqual({approved:true});
  expect(await (await event(false,secret,"iauth_other")).json()).toEqual({approved:false});
  const activity=await f.call(`${f.root}/issuing-sandbox`,f.owner.token);
  expect(activity.data.decisions).toHaveLength(2);
  expect(activity.data.decisions).toEqual(expect.arrayContaining([expect.objectContaining({approved:true,amount_minor:3500}),
    expect.objectContaining({approved:false,amount_minor:3500})]));
  expect((await f.call(`${f.root}/issuing-sandbox`,f.helper.token)).data.decisions).toEqual([]);
  await update("iauth_fixture","reversed",now,true);
  expect(await (await event(false,secret,"iauth_liveIgnored")).json()).toEqual({approved:false});
  expect((await update("iauth_fixture","reversed")).status).toBe(200);
  await update("iauth_fixture","pending",now-1);
  expect(await (await event(false,secret,"iauth_reused")).json()).toEqual({approved:true});
  await update("iauth_reused","closed");
  expect(await (await event(false,secret,"iauth_waitingCapture")).json()).toEqual({approved:false});
  await transaction("ipi_capture","capture",-2400,true);
  await transaction("ipi_capture","capture",-2400);
  await transaction("ipi_capture","capture",-2400);
  expect(await (await event(false,secret,"iauth_settled")).json()).toEqual({approved:false});
  await transaction("ipi_refund","refund",1000);
  const settled=await f.call(`${f.root}/issuing-sandbox`,f.owner.token);
  const reused=settled.data.decisions.find((row:{authorization_id:string})=>row.authorization_id==="iauth_reused");
  expect([reused.network_status,Number(reused.captured_minor),Number(reused.refunded_minor)]).toEqual(["closed",2400,1000]);
  expect(await (await event(false,secret,"iauth_refunded")).json()).toEqual({approved:true});
  await update("iauth_refunded","reversed");
  await transaction("ipi_unlinked","capture",-500,false,null);
  await transaction("ipi_unlinked","capture",-500,false,null);
  await transaction("ipi_unlinkedRefund","refund",500,false,null);
  await transaction("ipi_beforeAuth","capture",-100,false,"iauth_late");
  expect(await (await event(false,secret,"iauth_late")).json()).toEqual({approved:false});
  const unmatched=(await f.call(`${f.root}/issuing-sandbox`,f.owner.token)).data;
  expect(unmatched.unmatched).toHaveLength(2);
  expect(unmatched.decisions).toEqual(expect.arrayContaining([expect.objectContaining({authorization_id:"iauth_late",captured_minor:100})]));
  expect((await f.call(`${f.root}/issuing-sandbox`,f.helper.token)).data.unmatched).toEqual([]);
});

it("reserves approved Lithic purchases, matches settlements and ignores older network snapshots",async()=>{
  const f=await fixture(),key=Buffer.alloc(32,52),card=randomUUID(),bucket=randomUUID(),token=randomUUID();
  await db.query(`INSERT INTO buckets(id,household_id,space_id,name,group_name,kind,flex_role,envelope_style,rollover,created_at)
    VALUES($1,$2,$3,'Debit envelope','Fixtures','expense','flexible','variable','none',$4)`,[bucket,f.hid,f.spaceId,new Date().toISOString()]);
  await db.query("INSERT INTO assignments(id,household_id,space_id,bucket_id,period_key,amount_minor) VALUES($1,$2,$3,$4,$5,5000)",
    [randomUUID(),f.hid,f.spaceId,bucket,f.today.slice(0,7)]);
  vi.stubEnv("BUDGETCENTS_LITHIC_MODE","production");
  for(const setting of ["ASA_SECRET","EVENTS_SECRET"]) vi.stubEnv(`BUDGETCENTS_LITHIC_${setting}`,`whsec_${key.toString("base64")}`);
  vi.stubEnv("BUDGETCENTS_LITHIC_CARDS",JSON.stringify([{card,bucket,owner:f.owner.id,household:f.hid,space:f.spaceId,label:"Test debit",maxMinor:5000}]));
  async function hook(path:string,value:object,secret=key) {
    const body=JSON.stringify(value),event=randomUUID(),time=String(Math.floor(Date.now()/1000));
    const signature=createHmac("sha256",secret).update(`${event}.${time}.${body}`).digest("base64");
    const result=await f.app.request(`/api/webhooks/${path}`,{method:"POST",body,headers:{
      "webhook-id":event,"webhook-timestamp":time,"webhook-signature":`v1,${signature}`,
    }});
    return {status:result.status,data:await result.json()};
  }
  const usd=(amount:number)=>({amount,currency:"USD"});
  const auth=(id:string,amount=3500,signer=key)=>hook("lithic-authorization",{
    event_type:"card_authorization.approval_request",token:id,card:{token:card},status:"AUTHORIZATION",cash_amount:0,
    amounts:{cardholder:usd(-amount),hold:usd(-amount)},
  },signer);
  const network=(status:string,updated:string,hold:number,settlement:number)=>hook("lithic-card-events",{
    event_type:"card_transaction.updated",token,card_token:card,status,updated,amounts:{hold:usd(hold),settlement:usd(settlement)},
  });
  expect((await auth(token)).status).toBe(401);
  vi.stubEnv("BUDGETCENTS_LITHIC_CONSUMER_PROGRAM_APPROVED","true");
  expect((await auth(token,3500,Buffer.alloc(32,76))).status).toBe(401);
  expect((await auth(token)).data).toEqual({result:"APPROVED"});
  expect((await auth(token)).data).toEqual({result:"APPROVED"});
  expect((await auth(randomUUID())).data).toEqual({result:"INSUFFICIENT_FUNDS"});
  const now=new Date().toISOString(), before=new Date(Date.now()-60_000).toISOString();
  expect((await network("SETTLED",now,0,-3400)).status).toBe(200);
  expect((await network("VOIDED",before,0,0)).status).toBe(200);
  const account=await f.call(`${f.root}/accounts`,f.owner.token,{name:"Debit funding",kind:"checking",currency:"USD",spaceId:f.spaceId});
  expect(account.status).toBe(201);
  const expense=await f.call(`${f.root}/transactions`,f.owner.token,{date:f.today,accountId:account.data.id,spaceId:f.spaceId,
    amountMinor:-3400,type:"expense",payee:"Test purchase",bankStatus:"posted",splits:[{bucketId:bucket,amountMinor:3400,role:"expense"}]});
  expect(expense.status).toBe(201);
  const page=`${f.root}/envelope-issuing`;
  vi.stubEnv("BUDGETCENTS_LITHIC_PRODUCTION_CARD_KEY","test-card-management-key");
  let issuerState="OPEN",dropReply=true;
  const issuer=vi.fn(async(url:URL,init:RequestInit)=>{
    expect(url.toString()).toBe(`https://api.lithic.com/v1/cards/${card}`);
    expect(new Headers(init.headers).get("Authorization")).toBe("test-card-management-key");
    if(init.method==="PATCH") {
      issuerState=JSON.parse(String(init.body)).state;
      if(dropReply) {dropReply=false;throw new Error("Dropped issuer response");}
    }
    return Response.json({token:card,state:issuerState,pan:"fixture-redacted"});
  });
  vi.stubGlobal("fetch",issuer);
  const issued=(await f.call(page,f.owner.token)).data.cards[0];
  expect(issued).toMatchObject({canManage:true,handle:expect.stringMatching(/^[a-f\d]{64}$/)});
  expect(JSON.stringify(issued)).not.toContain(card);
  const control=`${page}/cards/${issued.handle}/state`;
  expect((await f.call(control,f.helper.token)).status).toBe(404);
  expect(issuer).not.toHaveBeenCalled();
  expect((await f.call(control,f.owner.token)).data).toEqual({state:"OPEN"});
  const pause={state:"PAUSED",confirmed:true};
  expect((await f.call(control,f.owner.token,pause,"PUT")).data).toEqual({state:"PAUSED"});
  expect((await f.call(control,f.owner.token,pause,"PUT")).data).toEqual({state:"PAUSED"});
  expect(issuer.mock.calls.filter(([,request])=>request.method==="PATCH")).toHaveLength(1);
  expect((await f.call(control,f.owner.token,{state:"OPEN",confirmed:false},"PUT")).status).toBe(400);
  expect((await f.call(control,f.owner.token,{state:"OPEN",confirmed:true},"PUT")).data).toEqual({state:"OPEN"});
  issuerState="CLOSED";
  expect((await f.call(control,f.owner.token,{state:"OPEN",confirmed:true},"PUT")).status).toBe(409);
  expect((await f.call(page,f.helper.token)).data.items).toEqual([]);
  expect((await f.call(page,f.owner.token)).data.items).toEqual(expect.arrayContaining([
    expect.objectContaining({id:token,status:"SETTLED",settlementMinor:-3400,linked:false,matches:[{id:expense.data.id,date:f.today,payee:"Test purchase"}]}),
  ]));
  expect((await auth(randomUUID(),1500)).data).toEqual({result:"INSUFFICIENT_FUNDS"});
  expect((await f.call(`${page}/${token}/match`,f.owner.token,{transaction:expense.data.id,confirmed:true})).status).toBe(200);
  expect((await auth(randomUUID(),1500)).data).toEqual({result:"APPROVED"});
});

it("issues and funds a managed envelope card once, verifies funds and protects issuer details",async()=>{
  const f=await fixture(),issuerAccount=randomUUID(),financial=randomUUID(),bank=randomUUID(),card=randomUUID(),bucket=randomUUID();
  const key=Buffer.alloc(32,71),owner=f.owner.token,base=`${f.root}/envelope-issuing`,program=`${base}/program`;
  vi.stubEnv("BUDGETCENTS_LITHIC_MODE","sandbox");
  vi.stubEnv("BUDGETCENTS_LITHIC_CARDS","");
  for(const name of ["ASA_SECRET","EVENTS_SECRET"]) vi.stubEnv(`BUDGETCENTS_LITHIC_${name}`,`whsec_${key.toString("base64")}`);
  vi.stubEnv("BUDGETCENTS_LITHIC_SANDBOX_CARD_KEY","fixture-program-key");
  vi.stubEnv("BUDGETCENTS_LITHIC_SANDBOX_TERMS_URL","https://issuer.example.test/card-terms");
  vi.stubEnv("BUDGETCENTS_LITHIC_SANDBOX_TERMS_REVISION","2026-12");
  vi.stubEnv("BUDGETCENTS_PUBLIC_URL","https://budgethqpro.com");
  vi.stubEnv("BUDGETCENTS_LITHIC_SANDBOX_ENROLLMENTS",JSON.stringify([{owner:f.owner.id,household:f.hid,space:f.spaceId,
    account:issuerAccount,financial,bank,last4:"1234",maxPurchase:5000,maxLoad:20000}]));
  await db.query(`INSERT INTO buckets(id,household_id,space_id,name,group_name,kind,flex_role,envelope_style,rollover,created_at)
    VALUES($1,$2,$3,'Card groceries','Fixtures','expense','flexible','variable','none',$4)`,[bucket,f.hid,f.spaceId,new Date().toISOString()]);
  await db.query("INSERT INTO assignments(id,household_id,space_id,bucket_id,period_key,amount_minor) VALUES($1,$2,$3,$4,$5,5000)",
    [randomUUID(),f.hid,f.spaceId,bucket,f.today.slice(0,7)]);
  const cardWrites:string[]=[],paymentWrites:string[]=[];
  const payments=new Map<string,{amount:number;status:"PENDING"|"SETTLED"}>();
  let dropCard=true,dropFunding=true,bankVerified=false;
  const issuer=vi.fn(async(url:URL,init:RequestInit)=>{
    expect(url.origin).toBe("https://sandbox.lithic.com");
    const request=init.body?JSON.parse(String(init.body)):undefined;
    const requestId=new Headers(init.headers).get("Idempotency-Key");
    if(url.pathname==="/v1/financial_accounts") {
      expect(url.searchParams.get("account_token")).toBe(issuerAccount);
      return Response.json({data:[{token:financial,account_token:issuerAccount,type:"ISSUING",status:"OPEN",credit_configuration:null}]});
    }
    if(url.pathname==="/v1/cards") {
      expect(init.method).toBe("POST");
      expect(request).toMatchObject({account_token:issuerAccount,type:"VIRTUAL",state:"PAUSED",spend_limit:5000});
      cardWrites.push(requestId!);
      if(dropCard){dropCard=false;throw new Error("Lost issuance response");}
      return Response.json({token:card,account_token:issuerAccount,type:"VIRTUAL",state:"PAUSED",pan:"private fixture PAN"});
    }
    if(url.pathname===`/v1/external_bank_accounts/${bank}`) return Response.json({token:bank,account_token:issuerAccount,last_four:"1234",
      currency:"USD",state:"ENABLED",verification_state:bankVerified?"ENABLED":"PENDING"});
    if(url.pathname==="/v1/payments") {
      expect(request).toMatchObject({financial_account_token:financial,external_bank_account_token:bank,type:"COLLECTION",
        method:"ACH_NEXT_DAY",method_attributes:{sec_code:"WEB"},amount:4500,token:requestId});
      paymentWrites.push(requestId!);
      payments.set(request.token,{amount:request.amount,status:"PENDING"});
      if(dropFunding){dropFunding=false;throw new Error("Lost funding response");}
    }
    if(url.pathname.startsWith("/v1/payments/")) {
      const token=url.pathname.split("/").at(-1)!;
      const payment=payments.get(token);
      if(!payment) return new Response(null,{status:404});
      return Response.json({token,financial_account_token:financial,external_bank_account_token:bank,category:"ACH",
        direction:"DEBIT",source:"CUSTOMER",method:"ACH_NEXT_DAY",currency:"USD",
        pending_amount:payment.status==="PENDING"?payment.amount:0,settled_amount:payment.status==="SETTLED"?payment.amount:0,
        status:payment.status,updated:payment.status==="SETTLED"?"2026-12-03T12:00:00Z":"2026-12-02T12:00:00Z"});
    }
    if(url.pathname===`/v1/financial_accounts/${financial}/balances`) return Response.json({data:[{
      financial_account_token:financial,financial_account_type:"ISSUING",currency:"USD",available_amount:4500,pending_amount:0,
    }]});
    if(url.pathname===`/v1/cards/${card}/embed`) {
      expect(request).toMatchObject({type:"CARD_EMBED",target_origin:"https://budgethqpro.com"});
      return Response.json({session:"opaque-fixture-card-embed-session"});
    }
    throw new Error("Unexpected issuer request");
  });
  vi.stubGlobal("fetch",issuer);
  expect((await f.call(program,f.helper.token)).status).toBe(404);
  const offer=await f.call(program,owner);
  expect(offer.data).toMatchObject({bankLast4:"1234",termsRevision:"2026-12",card:null});
  expect(JSON.stringify(offer.data)).not.toContain(issuerAccount);
  const issue={bucket,accepted:true,termsRevision:"2026-12"};
  expect((await f.call(`${program}/issue`,owner,{...issue,accepted:false})).status).toBe(400);
  expect((await f.call(`${program}/issue`,owner,issue)).status).toBe(502);
  expect((await f.call(`${program}/issue`,owner,issue)).data).toEqual({issued:true});
  expect((await f.call(`${program}/issue`,owner,issue)).data).toEqual({issued:true});
  expect(cardWrites).toHaveLength(2);
  expect(new Set(cardWrites).size).toBe(1);
  const cards=await f.call(base,owner);
  expect(cards.data).toMatchObject({program:true,cards:[{label:"Virtual envelope debit card",maxMinor:5000}]});
  expect(JSON.stringify(cards.data)).not.toMatch(/private fixture PAN/);

  async function authorize(amount:number) {
    const body=JSON.stringify({event_type:"card_authorization.approval_request",token:randomUUID(),card:{token:card},
      status:"AUTHORIZATION",cash_amount:0,amounts:{cardholder:{amount:-amount,currency:"USD"},hold:{amount:-amount,currency:"USD"}}});
    const event=randomUUID(),time=String(Math.floor(Date.now()/1000));
    const signature=createHmac("sha256",key).update(`${event}.${time}.${body}`).digest("base64");
    return (await f.app.request("/api/webhooks/lithic-authorization",{method:"POST",body,headers:{
      "webhook-id":event,"webhook-timestamp":time,"webhook-signature":`v1,${signature}`,
    }})).json();
  }
  expect(await authorize(3500)).toEqual({result:"APPROVED"});
  expect(await authorize(2000)).toEqual({result:"INSUFFICIENT_FUNDS"});
  const funding={token:randomUUID(),amountMinor:4500,bankLast4:"1234",confirmed:true};
  const saved=await f.call(`${program}/funding`,owner,funding);
  expect(saved.data).toMatchObject({status:"UNCONFIRMED",canCancel:true});
  const next=`${program}/funding/${funding.token}`;
  expect((await f.call(`${next}/submit`,f.helper.token,{})).status).toBe(404);
  expect((await f.call(`${next}/submit`,owner,{})).status).toBe(409);
  expect(paymentWrites).toHaveLength(0);
  bankVerified=true;
  expect((await f.call(`${next}/submit`,owner,{})).status).toBe(502);
  expect((await f.call(`${next}/cancel`,owner,{})).status).toBe(409);
  expect((await f.call(`${next}/submit`,owner,{})).data).toMatchObject({status:"PENDING",canCancel:false});
  expect(paymentWrites).toEqual([funding.token]);
  payments.set(funding.token,{status:"SETTLED",amount:4500});
  expect((await f.call(next,owner)).data).toMatchObject({status:"SETTLED"});
  expect((await f.call(`${program}/balance`,owner)).data).toEqual({availableMinor:4500,pendingMinor:0});
  const canceled={...funding,token:randomUUID()};
  expect((await f.call(`${program}/funding`,owner,canceled)).status).toBe(201);
  expect((await f.call(`${program}/funding/${canceled.token}/cancel`,owner,{})).data).toMatchObject({status:"CANCELED"});
  const details=await f.request(`${program}/details`,owner,{});
  expect(details.headers.get("cache-control")).toMatch(/no-store/);
  expect(await details.json()).toMatchObject({session:"opaque-fixture-card-embed-session",origin:"https://sandbox.lithic.com"});
});

it("saves a private investment comparison and rejects duplicated dates and a foreign benchmark currency", async () => {
  const f = await fixture();
  const values = [
    { date: addDays(f.today, -30), valueMinor: 100000, externalFlowMinor: 0 },
    { date: f.today, valueMinor: 115000, externalFlowMinor: 10000 },
  ];
  const benchmark = { name: "Fixture", source: "manual", points: values.map(({ date }, index) => ({ date, level: 100 + index })) };
  const payload = { kind: "performance", currency: "USD", values, benchmark };
  const created = await f.call(f.base, f.owner.token, { title: "Comparison", payload });
  expect(created.status).toBe(200);
  expect((await f.call(f.base, f.owner.token)).data.records[0].payload).toEqual(payload);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
  expect((await f.call(f.base, f.owner.token, { title: "Repeated date", payload: { ...payload, values: [values[0], values[0]] } })).status).toBe(400);
  expect((await f.call(f.base, f.owner.token, { title: "Currency conflict", payload: { ...payload, currency: "EUR", benchmark: { ...benchmark, source: "alpha-vantage" } } })).status).toBe(400);
});

it("round-trips a private historical stress scenario and validates range, currency and allocation", async () => {
  const f = await fixture();
  const payload = {
    kind: "long-plan", currency: "USD", startYear: 2027, years: 2, retirementYear: 2028,
    cashMinor: 0, investmentsMinor: 100000, traditionalMinor: 0, rothMinor: 0, debtMinor: 0, annualDebtPaymentMinor: 0, debtBps: 0,
    workingIncomeMinor: 0, retirementIncomeMinor: 0, livingMinor: 0, healthMinor: 0, postRetirementHealthMinor: 0,
    reserveMinor: 0, growthBps: 0, inflationBps: 0, stateTaxBps: 0, terminalTaxBps: 0, deductionMinor: 0, brackets: [], overrides: [],
    history: [{ year: 2010, returnBps: 400, inflationBps: 200 }],
    historicalMix: { series: "tsp-cpi-u-2025", first: 2008, last: 2009, weights: { g: 0, f: 4000, c: 6000, s: 0, i: 0 }, rebalance: "drift" },
  };
  const save = (data: unknown) => f.call(f.base, f.owner.token, { title: "Historical stress", payload: data });
  const record = await save(payload);
  expect(record.status).toBe(200);
  expect((await f.call(f.base, f.owner.token)).data.records[0].payload).toEqual(payload);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
  expect((await save({ ...payload, currency: "EUR" })).status).toBe(400);
  expect((await save({ ...payload, historicalMix: { ...payload.historicalMix, first: 2000 } })).status).toBe(400);
  expect((await save({ ...payload, historicalMix: { ...payload.historicalMix, weights: { ...payload.historicalMix.weights, i: 1 } } })).status).toBe(400);
});

it("gates emergency handoff files behind distinct approvals, the waiting period and revocable access", async () => {
  const f = await fixture();
  const recipient = await f.person("Recipient");
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED", "true");
  vi.stubEnv("RESEND_API_KEY", "fixture-key-without-transport");
  vi.stubEnv("RESEND_FROM", "delivery@example.test");
  await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'readonly',$3)", [f.hid, recipient.id, new Date().toISOString()]);
  const payload = { kind: "handoff", recipientId: "", expires: "", tasks: [], contacts: "Private emergency contact", instructions: "", documentIds: ["proof"] };
  const saved = await f.call(f.base, f.owner.token, { title: "Private handoff", payload });
  expect(saved.status).toBe(200);
  const recordId = saved.data.id;
  const route = `${f.root}/emergency-handoffs`;
  const arm = { version: saved.data.version, recipient: recipient.id, approvers: [f.helper.id, f.other.id], delayHours: 24, accessDays: 3, consent: true };
  expect((await f.call(`${route}/${recordId}/arm`, f.owner.token, { ...arm, recipient: f.helper.id })).status).toBe(400);
  expect((await f.call(`${route}/${recordId}/arm`, f.owner.token, arm)).status).toBe(201);
  const inbox = async (token: string) => (await f.call(route, token)).data.policies[0];
  const entry = await inbox(f.helper.token);
  expect(entry).toMatchObject({ approvals: 0, state: "armed", role: "approver" });
  expect(JSON.stringify(entry)).not.toContain(payload.contacts);
  const decide = (token: string, action: string) => f.call(`${route}/${recordId}/decision`, token, { generation: entry.generation, action });
  const download = `${f.base}/${recordId}/document/proof`;
  expect((await f.call(download, recipient.token)).status).toBe(404);
  expect((await decide(recipient.token, "approve")).status).toBe(403);
  expect((await decide(f.helper.token, "approve")).status).toBe(200);
  expect((await decide(f.helper.token, "approve")).status).toBe(200);
  expect(await inbox(f.owner.token)).toMatchObject({ approvals: 1, state: "armed" });
  expect((await decide(f.other.token, "approve")).status).toBe(200);
  expect(await inbox(f.owner.token)).toMatchObject({ approvals: 2, state: "waiting", receivedAt: null });
  const notices = await db.query("SELECT user_id,body FROM outbox WHERE subject='Budget HQ Pro emergency handoff update'");
  expect(notices).toHaveLength(5);
  expect(notices.filter((notice) => notice.user_id === f.owner.id)).toHaveLength(2);
  expect(notices.filter((notice) => notice.user_id === recipient.id)).toHaveLength(1);
  expect(JSON.stringify(notices)).not.toContain(payload.contacts);
  expect((await f.call(download, recipient.token)).status).toBe(404);
  expect((await decide(recipient.token, "received")).status).toBe(404);
  const now = Date.now();
  await db.query("UPDATE emergency_handoffs SET release_at=$1,expires_at=$2 WHERE record_id=$3",
    [new Date(now - 60_000).toISOString(), new Date(now + 60_000).toISOString(), recordId]);
  expect(await inbox(recipient.token)).toMatchObject({ state: "released" });
  const listed = await f.call(f.base, recipient.token);
  expect(listed.data.records).toEqual([expect.objectContaining({ id: recordId, emergencyExpiresAt: expect.any(String), payload })]);
  expect((await f.request(download, f.helper.token)).status).toBe(404);
  expect(await (await f.request(download, recipient.token)).text()).toBe(f.evidence.toString());
  expect((await decide(recipient.token, "received")).status).toBe(200);
  expect(await inbox(f.owner.token)).toMatchObject({ receivedAt: expect.any(String) });
  expect((await decide(f.owner.token, "revoke")).status).toBe(200);
  expect((await f.call(f.base, recipient.token)).data.records).toEqual([]);
  expect((await f.request(download, recipient.token)).status).toBe(404);
  expect((await f.call(`${route}/${recordId}/arm`, f.owner.token, arm)).status).toBe(201);
  expect((await decide(f.helper.token, "approve")).status).toBe(404);
  const updated = await f.call(f.base, f.owner.token, { id: recordId, version: saved.data.version, title: "New handoff version", payload });
  expect(updated.status).toBe(200);
  expect(await inbox(f.owner.token)).toMatchObject({ state: "inactive" });
  expect((await f.call(`${route}/${recordId}/arm`, f.owner.token, { ...arm, version: updated.data.version })).status).toBe(201);
  expect((await f.request(`${f.root}/members/${f.helper.id}`, f.owner.token, undefined, "DELETE")).status).toBe(200);
  await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'readonly',$3)", [f.hid, f.helper.id, new Date().toISOString()]);
  expect(await inbox(f.owner.token)).toMatchObject({ state: "inactive" });
  expect((await f.request(download, recipient.token)).status).toBe(404);
});

it("emails a saved invoice once and links a posted deposit without writing another ledger entry", async () => {
  const f = await fixture();
  const owner = f.owner.token;
  const invoice = { kind: "invoice", number: "INV-200", issuer: "Client work", customer: "Customer", issueDate: f.today,
    dueDate: addDays(f.today, 7), state: "issued", taxBps: 0, notes: "", items: [{ key: "consult", description: "Consulting", quantity: 1, unitMinor: 15000 }], payments: [] };
  const saved = await f.call(f.base, owner, { title: "Invoice", payload: invoice });
  expect(saved.status).toBe(200);
  expect(saved.data.payload.currency).toBe("USD");
  const invoiceId = saved.data.id;
  const path = `${f.root}/invoices/${invoiceId}`;
  const email = { version: saved.data.version, opId: "0955759a-ccc2-4c82-a849-933d142ed2ec", to: "customer@example.com",
    checkout: "https://buy.stripe.com/fixture", consent: true };
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED", "false");
  expect((await f.call(`${path}/delivery`, owner, email)).status).toBe(503);
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED", "true");
  vi.stubEnv("RESEND_API_KEY", "fixture-key-without-transport");
  vi.stubEnv("RESEND_FROM", "delivery@example.test");
  expect((await f.call(`${path}/delivery`, f.helper.token, email)).status).toBe(404);
  expect((await f.call(`${path}/delivery`, owner, { ...email, checkout: "https://buy.stripe.com.attacker.test/fixture" })).status).toBe(400);
  expect((await f.call(`${path}/delivery`, owner, { ...email, version: 99 })).status).toBe(409);
  expect(await f.call(`${path}/delivery`, owner, email)).toMatchObject({ status: 202, data: { duplicate: false } });
  expect(await f.call(`${path}/delivery`, owner, email)).toMatchObject({ status: 202, data: { duplicate: true } });
  expect((await f.call(`${path}/delivery`, owner, { ...email, to: "other@example.com" })).status).toBe(409);
  const sent = await db.query("SELECT body,to_email FROM outbox WHERE subject='Invoice INV-200'");
  expect(sent).toEqual([{ body: expect.stringContaining(email.checkout), to_email: email.to }]);

  const account = await f.call(`${f.root}/accounts`, owner, { name: "Client deposits", kind: "checking", spaceId: f.spaceId });
  const txn = await f.call(`${f.root}/transactions`, owner, { date: f.today, accountId: account.data.id, spaceId: f.spaceId,
    payee: "Deposit from customer INV-200", type: "income", amountMinor: 5000, bankStatus: "posted", splits: [] });
  expect(txn.status).toBe(201);
  const receivables = (await f.call(`${path}/receivables`, owner)).data;
  expect(receivables.matches).toEqual([expect.objectContaining({ id: txn.data.id, reference: true })]);
  expect(receivables.sent).toEqual([expect.objectContaining({ recipient: email.to, status: "queued" })]);
  const payment = { key: "deposit", date: f.today, amountMinor: 5000, reference: invoice.number, transactionId: txn.data.id,
    processorReceipt: { processor: "stripe", id: "pi_fixture_payment" } };
  const save = (payments: unknown[]) => f.call(f.base, owner, { title: "Invoice", id: invoiceId, version: saved.data.version, payload: { ...invoice, payments } });
  expect((await save([{ ...payment, amountMinor: 4000 }])).status).toBe(409);
  const paid = await save([payment]);
  expect(paid).toMatchObject({ status: 200, data: { payload: { payments: [payment] } } });
  expect((await f.call(f.base, owner, { title: "Invoice", id: invoiceId, version: paid.data.version,
    payload: { ...invoice, payments: [{ ...payment, key: "changed" }] } })).status).toBe(409);
  expect((await f.call(`${path}/receivables`, owner)).data.matches).toEqual([]);
  expect((await f.call(f.base, owner, { title: "Another invoice", payload: { ...invoice, number: "INV-201", payments: [payment] } })).status).toBe(409);
  expect((await f.call(f.base, owner, { title: "Another invoice", payload: { ...invoice, number: "INV-201",
    payments: [{ ...payment, transactionId: undefined }] } })).status).toBe(409);
  expect(await db.query("SELECT id FROM transactions WHERE account_id=$1", [account.data.id])).toEqual([{ id: txn.data.id }]);
});

it("records one signed Stripe checkout payment and flags a later refund without changing cash", async () => {
  const f = await fixture();
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY", "03".repeat(32));
  const key = "whsec_fixtureSecretAbc123";
  const invoice = { kind: "invoice", number: "INV-STRIPE", issuer: "Example", customer: "Client", issueDate: addDays(f.today, -1),
    dueDate: addDays(f.today, 14), state: "issued", taxBps: 0, notes: "", items: [{ key: "one", description: "Service", quantity: 1, unitMinor: 9900 }], payments: [] };
  const saved = await f.call(f.base, f.owner.token, { title: "Stripe invoice", payload: invoice });
  const path = `${f.root}/invoices/${saved.data.id}/stripe`;
  expect((await f.call(path, f.helper.token)).status).toBe(404);
  const setup = await f.call(path, f.owner.token, { action: "prepare", version: saved.data.version, checkout: "https://buy.stripe.com/Fixture" });
  expect(setup.status).toBe(200);
  const monitor = setup.data.tracking;
  expect(monitor.ready).toBe(false);
  expect((await f.call(path, f.owner.token, { action: "enable", signingSecret: key })).data.tracking.ready).toBe(true);
  expect(JSON.stringify(await db.query("SELECT sealed_secret FROM invoice_stripe_tracking"))).not.toContain(key);
  const now = Math.floor(Date.now() / 1000);
  const intent = "pi_fixture_unique";
  const reference = new URL(monitor.checkoutUrl).searchParams.get("client_reference_id");
  const payment = { mode: "payment", status: "complete", payment_status: "paid", currency: "usd", amount_total: 9900, created: now,
    client_reference_id: reference, payment_intent: intent };
  const deliver = (id: string, type: string, object: object, valid = true, timestamp = now) => {
    const body = JSON.stringify({ id, type, livemode: true, created: now, data: { object } });
    const digest = createHmac("sha256", valid ? key : "wrong").update(`${timestamp}.${body}`).digest("hex");
    return f.app.request(monitor.webhookPath, { method: "POST", headers: { "stripe-signature": `t=${timestamp},v1=${digest}` }, body });
  };
  expect((await deliver("evt_paid", "checkout.session.completed", payment, false)).status).toBe(400);
  expect((await deliver("evt_paid", "checkout.session.completed", payment, true, now-900)).status).toBe(400);
  expect((await deliver("evt_wrong", "checkout.session.completed", { ...payment, amount_total: 100 })).status).toBe(200);
  expect((await f.call(f.base, f.owner.token)).data.records[0].payload.payments).toEqual([]);
  expect((await deliver("evt_paid", "checkout.session.completed", payment)).status).toBe(200);
  expect((await deliver("evt_paid", "checkout.session.completed", payment)).status).toBe(200);
  const paid = (await f.call(f.base, f.owner.token)).data.records[0];
  expect(paid).toMatchObject({ version: saved.data.version + 1, payload: { payments: [{
    amountMinor: 9900, processorReceipt: { processor: "stripe", id: intent },
  }] } });
  expect((await deliver("evt_refund", "charge.refunded", { payment_intent: intent })).status).toBe(200);
  expect((await f.call(path, f.owner.token)).data.tracking.review).toContain("refund");
  expect(await db.query("SELECT id FROM transactions WHERE household_id=$1 AND type='income'", [f.hid])).toEqual([]);
});

it("confirms and reverses broker splits and links fractional proceeds only once", async () => {
  const f = await fixture();
  const owner = f.owner.token;
  const account = await f.call(`${f.root}/accounts`, owner, { name: "Test brokerage", kind: "brokerage", visibility: "private", spaceId: f.spaceId });
  const digest = await f.call(`${f.root}/brokerage-import?spaceId=${f.spaceId}`, owner, {
    accountId: account.data.id, currency: "USD", statementDate: addDays(f.today, -10), opId: "corporate-position",
    positions: [{ symbol: "SPLT", name: "Fixture", assetClass: "equity", quantity: "3", basisMinor: 9000, priceMinor: null, acquired: addDays(f.today, -20) }],
  });
  expect(digest.status).toBe(201);
  const cashAccount = await f.call(`${f.root}/accounts`, owner, { name: "Broker cash", kind: "checking", visibility: "private", spaceId: f.spaceId });
  const deposit = await f.call(`${f.root}/transactions`, owner, { date: f.today, payee: "Cash in lieu", amountMinor: 1700, type: "income",
    bankStatus: "posted", spaceId: f.spaceId, accountId: cashAccount.data.id, splits: [] });
  expect(deposit.status).toBe(201);
  const root = `${f.root}/corporate-actions`;
  expect((await f.call(root, f.helper.token)).data.holdings).toEqual([]);
  const list = await f.call(root, owner);
  const [holding] = list.data.holdings;
  const input = { holdingId: holding.id, reference: "RS-1", date: f.today, kind: "split", ratioNew: 1, ratioOld: 2,
    cashId: deposit.data.id, cashLots: [{ id: holding.lots[0].id, retained: "1", disposedBasis: 3000 }] };
  const preview = await f.call(root, owner, input);
  expect(preview).toMatchObject({ status: 200, data: { before: "3", after: "1.000000", remainingBasis: 6000, cashMinor: 1700, disposedBasisMinor: 3000 } });
  const confirm = { ...input, signature: preview.data.signature };
  const saved = await f.call(root, owner, confirm);
  expect(saved).toMatchObject({ status: 200, data: { duplicate: false } });
  expect((await f.call(root, owner, confirm)).data.duplicate).toBe(true);
  expect((await f.call(root, owner, { holdingId: holding.id, reference: "D-1", date: f.today, kind: "dividend", cashId: deposit.data.id })).status).toBe(409);
  expect((await f.call(`${root}/${saved.data.id}/reverse`, owner, {})).status).toBe(200);
  const restored = await f.call(root, owner);
  expect(restored.data.holdings[0]).toMatchObject({ quantity: "3", cost_basis_minor: 9000 });
  expect(restored.data.history[0].reversed_at).toEqual(expect.any(String));
  expect(await db.query("SELECT id FROM transactions WHERE account_id=$1", [cashAccount.data.id])).toEqual([{ id: deposit.data.id }]);
});

it("limits the developer API and MCP tools to the key's selected scope and revokes immediately", async () => {
  const f = await fixture();
  const url = `${f.root}/financial-read-keys?spaceId=${f.spaceId}`;
  const issued = await f.call(url, f.owner.token, { label: "Integration fixture", scopes: ["cash_flow"], days: 3, consent: true });
  expect(issued.status).toBe(201);
  const key = issued.data.key;
  expect(key).toMatch(/^bhq_data_/);
  const management = await f.call(url, f.owner.token);
  const [record] = management.data.entries;
  expect(JSON.stringify(management.data)).not.toContain(key);
  const api = await f.call("/api/v1/financial-data/cash_flow", key);
  expect(api).toMatchObject({ status: 200, data: { months: expect.any(Array) } });
  expect((await f.call("/api/v1/financial-data/balances", key)).status).toBe(403);
  const mcp = (method: string, params?: unknown) => f.call("/api/v1/mcp", key, { jsonrpc: "2.0", id: 1, method, params });
  expect((await mcp("initialize", { protocolVersion: "2025-11-25" })).data.result.protocolVersion).toBe("2025-11-25");
  expect((await mcp("tools/list")).data.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["cash_flow"]);
  expect((await mcp("tools/call", { name: "cash_flow", arguments: {} })).data.result.structuredContent).toEqual(api.data);
  expect((await mcp("tools/call", { name: "cash_flow", arguments: { householdId: "elsewhere" } })).data.error.code).toBe(-32602);
  expect((await mcp("tools/call", { name: "balances" })).data.error.code).toBe(-32602);
  expect((await f.call(`${f.root}/financial-read-keys/${record.id}?spaceId=${f.spaceId}`, f.owner.token, undefined, "DELETE")).status).toBe(200);
  expect((await mcp("tools/list")).status).toBe(401);
  expect((await f.call("/api/v1/financial-data/cash_flow", key)).status).toBe(401);
});

it("saves provider requests privately and requires eligible offers and evidence for confirmed changes", async () => {
  const f = await fixture();
  const payload = { kind: "service-savings", intent: "switch", provider: "Current Internet", currency: "USD", currentMonthlyMinor: 9000, horizonMonths: 24,
    supportLink: "https://example.com/support", supportEmail: "", selectedOffer: "replacement",
    offers: [{ key: "replacement", provider: "Alternate Internet", link: "https://example.org/offer", monthlyMinor: 7000,
      introductoryMinor: 5000, introductoryMonths: 12, upfrontMinor: 2000, exitMinor: 1500, expires: addDays(f.today, 10) }],
    activity: [{ key: "first", date: f.today, status: "requested", evidence: "Request recorded" },
      { key: "last", date: f.today, status: "confirmed", evidence: "Confirmation 991" }],
    effectiveDate: addDays(f.today, 1), confirmedMonthlyMinor: 5000 };
  const save = (record: unknown) => f.call(f.base, f.owner.token, { title: "Switch internet", payload: record });
  expect((await save({ ...payload, selectedOffer: "" })).status).toBe(400);
  expect((await save({ ...payload, supportLink: "javascript:alert(1)" })).status).toBe(400);
  expect((await save({ ...payload, activity: payload.activity.slice(1) })).status).toBe(400);
  expect((await save(payload)).status).toBe(200);
  expect((await f.call(f.base, f.owner.token)).data.records[0].payload).toEqual(payload);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
});

it("queues a delegated service request once, accepts one private response and returns provider-confirmed quotes", async () => {
  const f = await fixture(), owner = f.owner.token;
  vi.stubEnv("BUDGETCENTS_PUBLIC_URL", "https://budgethq.example.test");
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED", "true");
  vi.stubEnv("RESEND_API_KEY", "fixture-mail-key");
  vi.stubEnv("RESEND_FROM", "notices@example.test");
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","bc".repeat(32));
  const create = async (intent: string) => {
    const row = await f.call(f.base, owner, { title: intent, payload: { kind: "service-savings", intent, provider: "Fixture ISP",
      currency: "USD", currentMonthlyMinor: 8000, horizonMonths: 12, supportLink: "https://isp.example.test", supportEmail: "support@isp.example.test",
      offers: [], selectedOffer: "", activity: [], effectiveDate: "", confirmedMonthlyMinor: null,
    } });
    expect(row.status).toBe(200);
    const path = `${f.root}/service-contacts/${row.data.id}`;
    expect((await f.call(path, f.helper.token)).status).toBe(404);
    return { path, id: row.data.id, version: row.data.version, payload: row.data.payload };
  };
  const submit = async (current: Awaited<ReturnType<typeof create>>, recipient: string, eligibility?:object) => {
    const body = { version: current.version, action: "send", opId: crypto.randomUUID(), provider: "Fixture ISP", recipient,
      accountReference: "Ref 42", note: "Fixture service request.", consent: true, eligibility };
    const queued = await f.call(current.path, owner, body);
    expect(queued).toMatchObject({ status: 200, data: { duplicate: false } });
    expect((await f.call(current.path, owner, body)).data.duplicate).toBe(true);
    const [mail] = await db.query<{ id: string; body: string }>(`SELECT o.id,o.body FROM outbox o JOIN service_contact_requests r ON r.mail_id=o.id
      WHERE r.id=$1`, [queued.data.requestId]);
    const token = mail.body.match(/service-reply#([a-zA-Z0-9_-]+)/)![1];
    expect(JSON.stringify(await f.call(current.path, owner))).not.toContain(token);
    const reply = "/api/public/service-reply";
    const post = (response?: object) => f.call(reply, "", { token, response });
    expect((await post()).status).toBe(404);
    await db.query("UPDATE outbox SET transport_status='accepted' WHERE id=$1", [mail.id]);
    expect((await post()).data).toMatchObject({ provider: "Fixture ISP", answered: false });
    return { id: queued.data.requestId, post, mail:mail.body };
  };
  const cancellation = await create("cancel");
  const sent = await submit(cancellation, "support@isp.example.test");
  const canceled = { outcome: "canceled", effectiveDate: addDays(f.today, 3), evidence: "CN-100" };
  expect((await sent.post(canceled)).status).toBe(200);
  expect((await sent.post(canceled)).status).toBe(409);
  expect((await f.call(cancellation.path, owner)).data.history[0].response).toEqual(canceled);
  const quote = { outcome: "offer", evidence: "Written price offer", quote: { provider: "Fiber plan", link: "https://isp.example.test/fiber", monthlyMinor: 6500,
    introductoryMinor: 5000, introductoryMonths: 6, upfrontMinor: 1200, exitMinor: 0, expires: addDays(f.today, 14), available: true } };
  const negotiation = await create("negotiate");
  const negotiated = await submit(negotiation, "support@isp.example.test");
  expect((await negotiated.post(quote)).status).toBe(200);
  const acceptance={action:"accept-offer",requestId:negotiated.id,version:negotiation.version,consent:true,opId:randomUUID()};
  expect((await f.call(negotiation.path,owner,acceptance)).status).toBe(409);
  const saveOffer=(monthlyMinor:number,version:number)=>f.call(f.base,owner,{title:"negotiate",id:negotiation.id,version,payload:{
    ...negotiation.payload,selectedOffer:negotiated.id,offers:[{...quote.quote,key:negotiated.id,monthlyMinor}],
  }});
  const edited=await saveOffer(6000,negotiation.version);
  expect(edited.status).toBe(200);
  expect((await f.call(negotiation.path,owner,{...acceptance,version:edited.data.version})).status).toBe(409);
  const saved=await saveOffer(6500,edited.data.version);
  expect(saved.status).toBe(200);
  const input={...acceptance,version:saved.data.version};
  const authorization=await f.call(negotiation.path,owner,input);
  expect(authorization).toMatchObject({status:200,data:{duplicate:false}});
  expect((await f.call(negotiation.path,owner,input)).data.duplicate).toBe(true);
  expect((await f.call(negotiation.path,owner,{...input,opId:randomUUID()})).status).toBe(409);
  const [mail]=await db.query<{id:string;body:string}>(`SELECT o.id,o.body FROM outbox o JOIN service_contact_requests r ON r.mail_id=o.id
    WHERE r.id=$1`,[authorization.data.requestId]);
  expect(mail.body).toContain("USD 65.00");
  const token=mail.body.match(/service-reply#([a-zA-Z0-9_-]+)/)![1];
  await db.query("UPDATE outbox SET transport_status='accepted' WHERE id=$1",[mail.id]);
  const post=(response?:object)=>f.call("/api/public/service-reply","",{token,response});
  expect((await post()).data.acceptance).toBe(true);
  expect((await post(quote)).status).toBe(400);
  const applied={outcome:"applied",effectiveDate:addDays(f.today,3),evidence:"Rate change confirmed"};
  expect((await post(applied)).status).toBe(200);
  expect((await post(applied)).status).toBe(409);
  expect((await f.call(negotiation.path,owner)).data.history).toEqual(expect.arrayContaining([
    expect.objectContaining({offer_request_id:negotiated.id,response:applied}),
  ]));
  const marketplace = await create("switch");
  const offered = await submit(marketplace, "sales@isp.example.test");
  expect((await offered.post(quote)).status).toBe(200);
  expect((await f.call(marketplace.path, owner)).data.history[0].response).toEqual(quote);
  const withdrawal = await submit(marketplace, "unused@isp.example.test");
  expect((await f.call(marketplace.path, owner, { action: "withdraw", requestId: withdrawal.id })).status).toBe(200);
  expect((await withdrawal.post()).status).toBe(404);
  const address={street:"123 Private Service Road",city:"Example",region:"AL",zip:"35645"};
  const checked=await submit(marketplace,"sales@isp.example.test",{address,shareAddress:true});
  expect(checked.mail).not.toContain(address.street);
  const [storedAddress]=await db.query("SELECT sealed_service_address,message FROM service_contact_requests WHERE id=$1",[checked.id]);
  expect(JSON.stringify(storedAddress)).not.toContain(address.street);
  expect((await checked.post()).data.address).toEqual(address);
  expect((await checked.post(quote)).status).toBe(400);
  expect((await checked.post({...quote,addressVerified:true})).status).toBe(200);
  expect((await checked.post()).data.address).toBeNull();
  expect((await f.call(marketplace.path,owner)).data.history).toEqual(expect.arrayContaining([
    expect.objectContaining({id:checked.id,address_check:true,response:expect.objectContaining({addressVerified:true})}),
  ]));
  const selected={...marketplace.payload,offers:[{...quote.quote,key:checked.id}],selectedOffer:checked.id};
  const selectedCase=await f.call(f.base,owner,{id:marketplace.id,version:marketplace.version,title:"Switch with address check",payload:selected});
  expect(selectedCase.status).toBe(200);
  const afterRateWindow=Date.now()+61_000;
  const timer=vi.spyOn(Date,"now").mockReturnValue(afterRateWindow);
  const accepted=await f.call(marketplace.path,owner,{action:"accept-offer",opId:randomUUID(),version:selectedCase.data.version,requestId:checked.id,consent:true})
    .finally(()=>timer.mockRestore());
  expect(accepted.status).toBe(200);
  const [activation]=await db.query<{id:string;body:string;to_email:string}>(`SELECT o.id,o.body,o.to_email FROM outbox o
    JOIN service_contact_requests s ON s.mail_id=o.id WHERE s.id=$1`,[accepted.data.requestId]);
  expect(activation.to_email).toBe("sales@isp.example.test");
  expect(activation.body).not.toContain(address.street);
  await db.query("UPDATE outbox SET transport_status='accepted' WHERE id=$1",[activation.id]);
  const activationToken=activation.body.match(/service-reply#([a-zA-Z0-9_-]+)/)![1];
  expect((await f.call("/api/public/service-reply","",{token:activationToken})).data).toMatchObject({acceptance:true,address});
});

it("keeps staffed negotiation assistance separate from a provider offer or acceptance",async()=>{
  const f=await fixture(),owner=f.owner.token;
  vi.stubEnv("BUDGETCENTS_PUBLIC_URL","https://budgethq.example.test");
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED","true");
  vi.stubEnv("RESEND_API_KEY","fixture-mail-key");
  vi.stubEnv("RESEND_FROM","notices@example.test");
  vi.stubEnv("BUDGETCENTS_NEGOTIATION_DESK_EMAIL","desk@example.test");
  const saved=await f.call(f.base,owner,{title:"Review utility",payload:{kind:"service-savings",intent:"negotiate",provider:"Fixture utility",
    currency:"USD",currentMonthlyMinor:6200,horizonMonths:12,supportLink:"",supportEmail:"",offers:[],selectedOffer:"",activity:[],effectiveDate:"",confirmedMonthlyMinor:null}});
  const path=`${f.root}/service-contacts/${saved.data.id}`;
  const input={action:"staff-review",opId:randomUUID(),version:saved.data.version,recipient:"desk@example.test",note:"Check current pricing",consent:true};
  expect((await f.call(path,owner,{...input,recipient:"other@example.test"})).status).toBe(409);
  const request=await f.call(path,owner,input);
  expect(request).toMatchObject({status:200,data:{duplicate:false}});
  expect((await f.call(path,owner,input)).data.duplicate).toBe(true);
  expect((await f.call(path,owner,{...input,opId:randomUUID()})).status).toBe(409);
  const [mail]=await db.query<{id:string;body:string}>(`SELECT o.id,o.body FROM outbox o JOIN service_contact_requests r ON r.mail_id=o.id WHERE r.id=$1`,[request.data.requestId]);
  const token=mail.body.match(/service-reply#([a-zA-Z0-9_-]+)/)![1];
  await db.query("UPDATE outbox SET transport_status='accepted' WHERE id=$1",[mail.id]);
  const post=(response?:object)=>f.call("/api/public/service-reply","",{token,response});
  expect((await post()).data.staffReview).toBe(true);
  expect((await post({outcome:"applied",effectiveDate:addDays(f.today,3),evidence:"Unexpected status"})).status).toBe(400);
  const plan={outcome:"staff-plan",evidence:"Ask for a comparable twelve-month rate."};
  expect((await post(plan)).status).toBe(200);
  expect((await f.call(path,owner)).data.history[0]).toMatchObject({staff_review:true,response:plan});
  const current=(await f.call(f.base,owner)).data.records[0];
  expect(current.payload.offers).toEqual([]);
  const provider="official@utility.example.test";
  const withProvider={...current.payload,supportEmail:provider};
  expect((await f.call(f.base,owner,{id:saved.data.id,title:current.title,version:current.version,payload:withProvider})).status).toBe(200);
  const quoted=await f.call(path,owner,{...input,opId:randomUUID(),version:current.version+1,accountReference:"Fixture reference"});
  expect(quoted.status).toBe(200);
  const [deskMail]=await db.query<{id:string;body:string}>(`SELECT o.id,o.body FROM outbox o JOIN service_contact_requests r ON r.mail_id=o.id WHERE r.id=$1`,[quoted.data.requestId]);
  await db.query("UPDATE outbox SET transport_status='accepted' WHERE id=$1",[deskMail.id]);
  const quote={provider:"Fixture utility",link:"",available:true,monthlyMinor:5000,introductoryMinor:0,introductoryMonths:0,upfrontMinor:0,exitMinor:0,expires:addDays(f.today,10)};
  const deskToken=deskMail.body.match(/service-reply#([a-zA-Z0-9_-]+)/)![1];
  const staff=await f.person("Desk");
  await db.query("UPDATE users SET email=$1 WHERE id=$2",["desk@example.test",staff.id]);
  const queue="/api/service-negotiation-desk",response={outcome:"staff-quote",quote,evidence:"Provider reference Q1"};
  expect((await f.call(queue,owner)).data).toEqual({authorized:false,requests:[]});
  expect((await f.call(queue,staff.token)).data).toMatchObject({authorized:true,requests:[{id:quoted.data.requestId,account_reference:"Fixture reference"}]});
  expect((await f.call(`${queue}/${quoted.data.requestId}`,owner,response)).status).toBe(404);
  expect((await f.call(`${queue}/${quoted.data.requestId}`,staff.token,response)).status).toBe(200);
  expect((await f.call("/api/public/service-reply","",{token:deskToken,response})).status).toBe(409);
  const payload={...withProvider,offers:[{...quote,key:quoted.data.requestId}],selectedOffer:quoted.data.requestId};
  expect((await f.call(f.base,owner,{id:saved.data.id,title:current.title,version:current.version+1,payload})).status).toBe(200);
  const accepted=await f.call(path,owner,{action:"accept-offer",opId:randomUUID(),version:current.version+2,requestId:quoted.data.requestId,consent:true});
  expect(accepted.status).toBe(200);
  const [acceptance]=await db.query(`SELECT recipient,message FROM service_contact_requests WHERE id=$1`,[accepted.data.requestId]);
  expect(acceptance).toMatchObject({recipient:provider,message:expect.stringContaining("Provider reference Q1")});
});

it("lists recently checked marketplace offers only in their configured ZIP and service",async()=>{
  const f=await fixture(), path=`${f.root}/service-catalog?spaceId=${f.spaceId}`;
  const entry={id:randomUUID(),provider:"Fixture Fiber",link:"https://isp.example.test/fiber",monthlyMinor:6500,introductoryMinor:5000,
    introductoryMonths:6,upfrontMinor:1200,expires:addDays(f.today,14),checkedOn:f.today,currency:"USD",service:"internet",
    zipCodes:["01234"],terms:"Provider checks address and equipment requirements."};
  const lookup=(zip:string,service="internet",owner=f.owner.token)=>f.call(path,owner,{zip,service});
  expect((await lookup("01234")).data).toEqual({configured:false,catalogSource:null,offers:[]});
  vi.stubEnv("BUDGETCENTS_SERVICE_CATALOG",JSON.stringify([entry,{...entry,id:randomUUID(),checkedOn:addDays(f.today,-31)},
    {...entry,id:randomUUID(),expires:addDays(f.today,-1)}]));
  expect((await lookup("01234")).data).toMatchObject({configured:true,offers:[{key:entry.id,provider:entry.provider,exitMinor:0}]});
  expect(JSON.stringify((await lookup("01234")).data)).not.toContain("zipCodes");
  expect((await lookup("01235")).data.offers).toEqual([]);
  expect((await lookup("01234","mobile")).data.offers).toEqual([]);
  expect((await lookup("1234")).status).toBe(400);
  expect((await lookup("01234","internet","")).status).toBe(401);
  const key=generateKeyPairSync("ed25519");
  const body=JSON.stringify({version:1,publishedAt:new Date().toISOString(),offers:[{...entry,provider:"Partner Fiber",quoteEmail:"quotes@partner.example.test"}]});
  const signature=signPayload(null,Buffer.from(body),key.privateKey).toString("base64url");
  const fetchCatalog=vi.fn(async(input:URL,init:RequestInit)=>{
    expect(input.href).toMatch(/^https:\/\/feeds\.example\.test\/catalog/);
    expect(init).toMatchObject({redirect:"error"});
    expect(init.body).toBeUndefined();
    return new Response(input.pathname.endsWith("tampered")?body.replace("Partner Fiber","Unauthorized change"):body,
      {headers:{"x-budgethq-catalog-signature":signature}});
  });
  vi.stubGlobal("fetch",fetchCatalog);
  vi.stubEnv("BUDGETCENTS_SERVICE_CATALOG_PUBLIC_KEY",key.publicKey.export({type:"spki",format:"der"}).toString("base64"));
  vi.stubEnv("BUDGETCENTS_SERVICE_CATALOG_URL","https://feeds.example.test/catalog");
  const partner=await lookup("01234");
  expect(partner.data).toMatchObject({catalogSource:"partner",offers:[{provider:"Partner Fiber",addressQuote:true}]});
  expect(JSON.stringify(partner.data)).not.toContain("quotes@partner.example.test");
  expect((await lookup("01235")).data.offers).toEqual([]);
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  vi.stubEnv("BUDGETCENTS_PUBLIC_URL","https://budgethq.example.test");
  vi.stubEnv("BUDGETCENTS_MAIL_ENABLED","true");
  vi.stubEnv("RESEND_API_KEY","fixture-mail-key");
  vi.stubEnv("RESEND_FROM","notices@example.test");
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","ab".repeat(32));
  const request=await f.call(f.base,f.owner.token,{title:"Find fiber",payload:{kind:"service-savings",intent:"switch",provider:"Current",
    currency:"USD",currentMonthlyMinor:6200,horizonMonths:12,supportLink:"",supportEmail:"",offers:[],selectedOffer:"",activity:[],effectiveDate:"",confirmedMonthlyMinor:null}});
  const contact=`${f.root}/service-contacts/${request.data.id}`;
  const address={street:"4 Private Road",city:"City",region:"MA",zip:"01234"};
  const quoteRequest={action:"catalog-quote",opId:randomUUID(),version:request.data.version,listing:entry.id,note:"",consent:true,
    eligibility:{address,shareAddress:true}};
  expect((await f.call(contact,f.owner.token,{...quoteRequest,eligibility:{address:{...address,zip:"01235"},shareAddress:true}})).status).toBe(409);
  const sent=await f.call(contact,f.owner.token,quoteRequest);
  expect(sent.status).toBe(200);
  const [mail]=await db.query(`SELECT o.to_email,o.body FROM outbox o JOIN service_contact_requests r ON r.mail_id=o.id WHERE r.id=$1`,[sent.data.requestId]);
  expect(mail).toMatchObject({to_email:"quotes@partner.example.test",body:expect.not.stringContaining(address.street)});
  vi.stubEnv("BUDGETCENTS_SERVICE_CATALOG_URL","https://feeds.example.test/catalog-tampered");
  expect((await lookup("01234")).data).toMatchObject({catalogSource:"configured",offers:[{provider:entry.provider}]});
  const otherId=randomUUID(),otherKey=generateKeyPairSync("ed25519");
  const otherFeed=JSON.stringify({version:1,publishedAt:new Date().toISOString(),offers:[
    {...entry,id:otherId,provider:"Second partner"}, {...entry,provider:"Conflicting listing"},
  ]});
  const otherSignature=signPayload(null,Buffer.from(otherFeed),otherKey.privateKey).toString("base64url");
  vi.stubGlobal("fetch",vi.fn(async(input:URL,init:RequestInit)=>input.hostname==="other.example.test"
    ? new Response(otherFeed,{headers:{"x-budgethq-catalog-signature":otherSignature}}):fetchCatalog(input,init)));
  vi.stubEnv("BUDGETCENTS_SERVICE_CATALOG_FEEDS",JSON.stringify([
    {url:"https://feeds.example.test/catalog",publicKey:key.publicKey.export({type:"spki",format:"der"}).toString("base64")},
    {url:"https://other.example.test/catalog",publicKey:otherKey.publicKey.export({type:"spki",format:"der"}).toString("base64")},
  ]));
  expect((await lookup("01234")).data).toMatchObject({catalogSource:"partner",offers:[{key:otherId,provider:"Second partner"}]});
});

it("stores limited federal and Alabama preparation details privately and rejects a stale edit",async()=>{
  const f=await fixture(),owner=f.owner.token,path=`${f.root}/legal-documents`;
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","37".repeat(32));
  const tax=await f.call(path,owner,{kind:"tax",title:"Federal worksheet",jurisdiction:"US",taxYear:2025});
  const estate=await f.call(path,owner,{kind:"estate",title:"Care worksheet",jurisdiction:"AL",documentType:"advance-directive"});
  const draft={form:"us-1040-w2-2025" as const,wagesMinor:4_105_000,withholdingMinor:350000,eligibilityReviewed:true as const};
  const federal=`${path}/${tax.data.id}`,directive=`${path}/${estate.data.id}`;
  expect((await f.call(`${federal}/preparation`,owner,{version:1,draft},"PUT")).status).toBe(200);
  expect((await f.call(`${federal}/preparation`,owner,{version:1,draft},"PUT")).status).toBe(409);
  expect((await f.call(`${directive}/preparation`,owner,{version:1,draft},"PUT")).status).toBe(400);
  expect((await f.call(federal,owner)).data.preparation.lines).toMatchObject({wages:41050,deduction:15750,taxable:25300,tax:2801,refund:699});
  const investments={...draft,interestMinor:150_050,dividendsMinor:25_000,exemptInterestMinor:80_000,
    investmentWithholdingMinor:5_000,estimatedMinor:35_000};
  expect((await f.call(`${federal}/preparation`,owner,{version:2,draft:investments},"PUT")).status).toBe(200);
  expect((await f.call(federal,owner)).data.preparation.lines).toMatchObject({
    interest:1501,dividends:250,exemptInterest:800,adjustedGross:42801,taxable:27051,tax:3011,payments:3900,refund:889,scheduleB:true,
  });
  expect((await f.call(`${federal}/preparation`,owner,{version:3,draft:{...investments,wagesMinor:20_000_000}},"PUT")).status).toBe(400);
  const payerReturn={...draft,wagesMinor:6_400_000,dividendsMinor:1,qualifiedDividendsMinor:500_000,
    payers:[{payer:"Private Brokerage",kind:"dividend",minor:500_000}]};
  expect((await f.call(`${federal}/preparation`,owner,{version:3,draft:{...payerReturn,qualifiedDividendsMinor:500_001}},"PUT")).status).toBe(400);
  expect((await f.call(`${federal}/preparation`,owner,{version:3,draft:payerReturn},"PUT")).status).toBe(200);
  expect((await f.call(`${federal}/preparation`,owner,{version:4,
    draft:{...payerReturn,capitalDistributionsMinor:100_000}},"PUT")).status).toBe(400);
  expect(federalWageLines({...draft,wagesMinor:6_000_000,capitalDistributionsMinor:1_000_000,
    capitalDistributionsReviewed:true})).toMatchObject({capitalDistributions:10_000,taxable:54_250,tax:5960});
  const data=Buffer.from("%PDF-1.4\nPrivate draft for the preparer\n%%EOF\n");
  expect((await f.call(`${federal}/revisions`,owner,{version:4,purpose:"draft",filename:"draft.pdf",data:data.toString("base64")})).status).toBe(201);
  const packet=await f.request(`${federal}/filing-packet`,owner);
  expect(packet.status).toBe(200);
  expect(packet.headers.get("content-type")).toBe("application/zip");
  expect(packet.headers.get("cache-control")).toBe("no-store");
  expect(packet.headers.get("content-disposition")).toBe('attachment; filename="tax-US-2025.zip"');
  const zip=Buffer.from(await packet.arrayBuffer());
  expect(zip.readUInt32LE(0)).toBe(0x04034b50);
  expect(zip.toString()).toContain("documents/draft-1.pdf");
  expect(zip.toString()).toContain("Private Brokerage");
  expect(zip.includes(data)).toBe(true);
  expect((await f.request(`${federal}/filing-packet`,f.helper.token)).status).toBe(404);
  expect((await f.request(`${directive}/filing-packet`,owner)).status).toBe(404);
  expect((await f.call(federal,owner)).data.preparation).toMatchObject({
    payers:payerReturn.payers,dividendsMinor:500_000,lines:{taxable:53250,tax:6290,scheduleB:true,qualifiedDividends:5000},
  });
  const alabama=await f.call(path,owner,{kind:"tax",title:"Alabama worksheet",jurisdiction:"AL",taxYear:2025});
  const state=`${path}/${alabama.data.id}`;
  const alabamaDraft={form:"al-40-w2-2025",filingStatus:"single",wagesMinor:2_590_000,withholdingMinor:0,
    interestMinor:10_040,dividendsMinor:50,exemptInterestMinor:150_000,estimatedMinor:25_000,
    federalDeductionMinor:0,useTaxMinor:0,eligibilityReviewed:true};
  expect((await f.call(`${state}/preparation`,owner,{version:1,draft:alabamaDraft},"PUT")).status).toBe(200);
  expect((await f.call(state,owner)).data.preparation.lines).toMatchObject({
    investmentIncome:101,adjustedGross:26001,deduction:2975,taxable:21526,payments:250,due:788,scheduleB:true,
  });
  expect(federalWageLines({...draft,wagesMinor:1_575_500}).tax).toBe(1);
  expect(federalWageLines({...draft,wagesMinor:1_875_000}).tax).toBe(303);
  expect(federalWageLines({...draft,wagesMinor:11_575_000}).tax).toBe(16914);
  expect(federalWageLines({...draft,unemploymentMinor:300_000,unemploymentWithholdingMinor:30_000})).toMatchObject({
    unemployment:3000,adjustedGross:44050,withholding1099:300,payments:3800,tax:3161,
  });
  const care={form:"al-advance-directive",declarant:"Private test declarant",terminalTreatment:"yes",terminalNutrition:"undecided",
    unconsciousTreatment:"no",unconsciousNutrition:"no",proxy:"Different person",alternate:"Third person",proxyAuthority:"follow-directions",
    proxyNutrition:"no",consultWith:"Another person",additionalDirections:"Private treatment choices"};
  expect((await f.call(`${directive}/preparation`,owner,{version:1,draft:care},"PUT")).status).toBe(200);
  expect((await f.call(directive,owner)).data.preparation).toEqual(care);
  expect((await f.call(directive,f.helper.token)).status).toBe(404);
  const tennessee=await f.call(path,owner,{kind:"estate",title:"Tennessee directive",jurisdiction:"TN",documentType:"advance-directive"});
  const tn=`${path}/${tennessee.data.id}`;
  const tnDraft={form:"tn-advance-directive",declarant:"Private Tennessee declarant",agent:null,alternate:null,agentAuthority:"undecided",
    care:{unconscious:"no",confused:"undecided",dependent:"yes",endStage:"undecided",
      resuscitation:"no",lifeSupport:"undecided",newConditions:"yes",nutrition:"undecided"},
    additionalDirections:"Private care directions",donation:""};
  expect((await f.call(`${directive}/preparation`,owner,{version:2,draft:tnDraft},"PUT")).status).toBe(400);
  expect((await f.call(`${tn}/preparation`,owner,{version:1,draft:{...tnDraft,agentAuthority:"any-time"}},"PUT")).status).toBe(400);
  expect((await f.call(`${tn}/preparation`,owner,{version:1,draft:tnDraft},"PUT")).status).toBe(200);
  expect((await f.call(tn,owner)).data.preparation).toEqual(tnDraft);
  expect((await f.call(tn,f.helper.token)).status).toBe(404);
  const poa=await f.call(path,owner,{kind:"estate",title:"Private authority",jurisdiction:"AL",documentType:"power-of-attorney"});
  const poaPath=`${path}/${poa.data.id}`;
  const principal={name:"Private Principal",address:"",phone:""},agent={name:"Private Agent",address:"",phone:""};
  const power={form:"al-financial-poa",principal,agent,successor:null,secondSuccessor:null,conservator:null,guardian:null,
    general:["banks","taxes"],specific:[],instructions:"Private authority instructions"};
  expect((await f.call(`${poaPath}/preparation`,owner,{version:1,draft:{...power,secondSuccessor:agent}},"PUT")).status).toBe(400);
  expect((await f.call(`${poaPath}/preparation`,owner,{version:1,draft:power},"PUT")).status).toBe(200);
  expect((await f.call(poaPath,owner)).data.preparation).toEqual(power);
  expect((await f.call(poaPath,f.helper.token)).status).toBe(404);
  expect(JSON.stringify(await db.query("SELECT sealed_preparation FROM legal_document_cases"))).not.toMatch(/Private test declarant|Private Tennessee declarant|wagesMinor|Private Brokerage|Private Principal/);
});

it("renders estate signing choices with escaped user input and blocks incomplete signing copies",()=>{
  const person={name:"A <script>",address:"20 Test & Main",phone:"111-1111"};
  const power:AlabamaPower={form:"al-financial-poa",principal:person,agent:{...person,name:"Agent"},
    successor:null,secondSuccessor:null,conservator:null,guardian:null,general:["banks"],specific:[],instructions:"<img>"};
  const signingCopy=alabamaPowerDocument(power);
  expect(signingCopy).toContain("A &lt;script&gt;");
  expect(signingCopy).toContain("Initials");
  expect(signingCopy).toContain("Notarial acknowledgment");
  expect(signingCopy).not.toContain("<img>");
  expect(()=>alabamaPowerDocument({...power,agent:{...power.agent,address:""}})).toThrow();
  const directive:TennesseeDirective={form:"tn-advance-directive",declarant:"A & B",agent:null,alternate:null,agentAuthority:"undecided",
    care:{unconscious:"no",confused:"no",dependent:"yes",endStage:"no",resuscitation:"yes",lifeSupport:"no",newConditions:"yes",nutrition:"no"},
    additionalDirections:"<Review>",donation:""};
  const directiveCopy=tennesseeDirectiveDocument(directive);
  expect(directiveCopy).toContain("A &amp; B");
  expect(directiveCopy).toContain("&lt;Review&gt;");
  expect(directiveCopy).toContain("Two adult witnesses");
  expect(()=>tennesseeDirectiveDocument({...directive,care:{...directive.care,nutrition:"undecided"}})).toThrow();
});

it("lets an eligible nonmember confirm a signed revision using a one-use witness code",async()=>{
  const f=await fixture(),owner=f.owner.token,external=await f.person("External"),path=`${f.root}/legal-documents`;
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","49".repeat(32));
  const estate=await f.call(path,owner,{kind:"estate",title:"Private directive title",jurisdiction:"AL",documentType:"advance-directive"});
  const item=`${path}/${estate.data.id}`;
  const pdf=Buffer.from("%PDF-1.4\nPrivate signed revision\n%%EOF\n").toString("base64");
  expect((await f.call(`${item}/revisions`,owner,{version:1,purpose:"signed",filename:"signed.pdf",data:pdf})).status).toBe(201);
  const delivered=await f.call("/api/estate-witness-code",external.token,{});
  expect(delivered.status).toBe(201);
  const input={action:"request",version:2,contactCode:delivered.data.code,signedOn:f.today,consent:true};
  const sent=await f.call(`${item}/witnesses`,owner,input);
  expect(sent.status).toBe(200);
  expect((await f.call(`${item}/witnesses`,owner,input)).data).toEqual({id:sent.data.id,duplicate:true});
  expect(await db.query("SELECT 1 FROM estate_witness_codes WHERE user_id=$1",[external.id])).toEqual([]);
  expect((await f.call(`${f.root}/estate-witnesses`,external.token)).status).toBe(404);
  const inbox=await f.call("/api/estate-witnesses",external.token);
  expect(inbox.data.requests).toEqual([expect.objectContaining({id:sent.data.id,revision:1,document_type:"advance-directive"})]);
  expect(JSON.stringify(inbox.data)).not.toMatch(/Private directive title|signed.pdf/);
  const response={decision:"confirmed",witnessedInPerson:true};
  expect((await f.call(`/api/estate-witnesses/${sent.data.id}`,f.helper.token,response)).status).toBe(404);
  expect((await f.call(`/api/estate-witnesses/${sent.data.id}`,external.token,response)).data).toEqual({decision:"confirmed"});
  expect((await f.request(`${item}/revisions/1`,external.token)).status).toBe(404);
});

it("keeps estate revisions and federal acknowledgments encrypted, private and tied to status history", async () => {
  const f = await fixture(), owner = f.owner.token;
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY", "11".repeat(32));
  const doc = Buffer.from("%PDF-1.4\nA private signed fixture\n%%EOF\n");
  const path = `${f.root}/legal-documents`;
  const estate = await f.call(path, owner, { kind: "estate", title: "Care directive", jurisdiction: "AL", documentType: "advance-directive" });
  expect(estate.status).toBe(201);
  const e = `${path}/${estate.data.id}`;
  const signed = await f.call(`${e}/revisions`, owner, { version: 1, purpose: "signed", filename: "signed.pdf", data: doc.toString("base64") });
  expect(signed.status).toBe(201);
  const run = (change: object) => f.call(`${e}/status`, owner, {
    status: "executed", version: 2, date: f.today, detail: "Original kept with custodian", reviewed: true, ...change,
  });
  expect((await run({ documentRevision: 1 })).status).toBe(400);
  expect((await run({ documentRevision: 1, witnessed: true })).data.status).toBe("executed");
  expect((await run({ documentRevision: 1, witnessed: true })).status).toBe(409);
  expect((await f.call(e, f.helper.token)).status).toBe(404);
  const [stored] = await db.query<{ encrypted_payload: string }>("SELECT encrypted_payload FROM legal_document_revisions");
  expect(stored.encrypted_payload).not.toContain(doc.toString("base64"));
  const file = await f.request(`${e}/revisions/1`, owner);
  expect(file.headers.get("content-disposition")).toContain("attachment");
  expect(Buffer.from(await file.arrayBuffer())).toEqual(doc);
  const tax = { kind: "tax", title: "My federal return", jurisdiction: "US", taxYear: Number(f.today.slice(0, 4)) - 1 };
  const taxCreated = await f.call(path, owner, tax);
  expect(taxCreated.status).toBe(201);
  expect((await f.call(path, owner, tax)).status).toBe(409);
  const t = `${path}/${taxCreated.data.id}`;
  const status = (state: string, version: number, documentRevision?: number) => f.call(`${t}/status`, owner,
    { status: state, version, documentRevision, date: f.today, detail: "Official acknowledgment", reviewed: true });
  expect((await status("prepared", 1)).status).toBe(200);
  expect((await status("submitted", 2)).status).toBe(200);
  expect((await status("accepted", 3)).status).toBe(400);
  expect((await f.call(`${t}/revisions`, owner, { version: 3, purpose: "acknowledgment", filename: "rejection.pdf", data: doc.toString("base64") })).status).toBe(201);
  expect((await status("rejected", 4, 1)).data.status).toBe("rejected");
  expect((await status("submitted", 5)).status).toBe(200);
  expect((await status("accepted", 6, 1)).status).toBe(409);
  const acceptance=Buffer.from("%PDF-1.4\nAcceptance for the renewed submission\n%%EOF\n");
  expect((await f.call(`${t}/revisions`, owner, { version: 6, purpose: "acknowledgment", filename: "acceptance.pdf", data: acceptance.toString("base64") })).status).toBe(201);
  expect((await status("accepted", 7, 2)).data.status).toBe("accepted");
  expect((await f.call(t, owner)).data.history[0]).toMatchObject({ document_revision: 2, status: "accepted" });
  const taxArchive=await f.request(`${t}/filing-packet`,owner);
  expect(Buffer.from(await taxArchive.arrayBuffer()).toString()).toMatch(/acknowledgment-2\.pdf[\s\S]*acknowledgment-1\.pdf/);
  const dueOn=addDays(f.today,10), steps={dueOn,revision:2,version:8,completed:["income","acknowledgment"]};
  expect((await f.call(`${t}/checklist`,owner,{...steps,completed:["signing"]},"PUT")).status).toBe(400);
  expect((await f.call(`${t}/checklist`,f.helper.token,steps,"PUT")).status).toBe(404);
  expect((await f.call(`${t}/checklist`,owner,steps,"PUT")).status).toBe(200);
  expect((await f.call(`${t}/checklist`,owner,steps,"PUT")).status).toBe(409);
  expect((await f.call(t,owner)).data.checklist).toEqual({dueOn,revision:2,completed:steps.completed});
  expect(JSON.stringify(await db.query("SELECT sealed_checklist FROM legal_document_cases"))).not.toContain(dueOn);
  expect((await f.call(`${e}/checklist`,owner,{dueOn,revision:1,version:3,completed:["signing"]},"PUT")).status).toBe(200);
  expect((await f.call(`${e}/revisions`,owner,{version:4,purpose:"draft",filename:"review.pdf",data:doc.toString("base64")})).status).toBe(201);
  expect((await f.call(e,owner)).data.checklist.completed).toEqual([]);
  expect((await f.request(`${e}/execution-packet`,f.helper.token)).status).toBe(404);
  const archive=await f.request(`${e}/execution-packet`,owner);
  expect(archive.status).toBe(200);
  expect(archive.headers.get("cache-control")).toBe("no-store");
  const packet=Buffer.from(await archive.arrayBuffer());
  expect(packet.includes(doc)).toBe(true);
  expect(packet.toString()).toMatch(/Original kept with custodian/);
  expect(packet.toString()).not.toContain("review.pdf");
});

it("requests and records an in-person estate witness only for the current signed revision",async()=>{
  const f=await fixture(),owner=f.owner.token;
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY","11".repeat(32));
  const legal=`${f.root}/legal-documents`,inbox=`${f.root}/estate-witnesses`;
  const testCase=await f.call(legal,owner,{kind:"estate",title:"Private estate preferences",jurisdiction:"AL",documentType:"advance-directive"});
  const path=`${legal}/${testCase.data.id}`;
  const sign=(version:number,mark:string)=>f.call(`${path}/revisions`,owner,{version,purpose:"signed",filename:"signed.pdf",
    data:Buffer.from(`%PDF-1.4\n${mark}\n%%EOF\n`).toString("base64")});
  const request=(witness:string,version=2)=>f.call(`${path}/witnesses`,owner,{action:"request",version,witness,signedOn:f.today,consent:true});
  expect((await request(f.helper.id,1)).status).toBe(409);
  expect((await sign(1,"first")).status).toBe(201);
  expect((await request(f.owner.id)).status).toBe(400);
  expect((await request(randomUUID())).status).toBe(400);
  const first=await request(f.helper.id);
  expect(first).toMatchObject({status:200,data:{duplicate:false}});
  expect((await request(f.helper.id)).data).toEqual({id:first.data.id,duplicate:true});
  const id=first.data.id;
  const view=(token:string)=>f.call(inbox,token);
  const reply=(token:string,decision:string,witnessedInPerson?:boolean,requestId=id)=>f.call(`${inbox}/${requestId}`,token,{decision,witnessedInPerson});
  const page=await view(f.helper.token);
  expect(page.data.requests).toEqual([expect.objectContaining({id,requested_by:"Owner",signed_on:f.today,revision:1})]);
  expect(JSON.stringify(page.data)).not.toContain("Private estate preferences");
  expect((await f.request(`${path}/revisions/1`,f.helper.token)).status).toBe(404);
  expect((await reply(f.other.token,"confirmed",true)).status).toBe(404);
  expect((await reply(f.helper.token,"confirmed")).status).toBe(400);
  expect((await reply(f.helper.token,"confirmed",true)).status).toBe(200);
  expect((await reply(f.helper.token,"confirmed",true)).status).toBe(200);
  expect((await reply(f.helper.token,"declined")).status).toBe(409);
  const other=(await request(f.other.id)).data.id;
  expect((await sign(2,"second")).status).toBe(201);
  expect((await view(f.other.token)).data.requests).toEqual([]);
  expect((await reply(f.other.token,"confirmed",true,other)).status).toBe(404);
  const next=(await request(f.other.id,3)).data.id;
  expect((await f.call(`${path}/witnesses`,owner,{action:"withdraw",requestId:next})).status).toBe(200);
  expect((await reply(f.other.token,"confirmed",true,next)).status).toBe(404);
  expect((await f.call(path,owner)).data.witnesses).toEqual(expect.arrayContaining([
    expect.objectContaining({id,decision:"confirmed",revision:1}),expect.objectContaining({id:next,withdrawn_at:expect.any(String)}),
  ]));
});

it("captures private portfolio values, separates cash modes and keeps prior data when prices expire", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Capture broker", kind: "brokerage", visibility: "private", openingBalanceMinor: 2000,
    spaceId: f.spaceId, openingDate: addDays(f.today, -15) });
  expect(account.status).toBe(201);
  expect((await f.call(`${f.root}/brokerage-import?spaceId=${f.spaceId}`, f.owner.token, { accountId: account.data.id, currency: "USD", statementDate: f.today,
    opId: "capture-position", positions: [{ symbol: "CAP", name: "Fixture", assetClass: "equity", quantity: "2.5", basisMinor: 10000, priceMinor: 5000, acquired: addDays(f.today, -12) }],
  })).status).toBe(201);
  const route = `${f.root}/portfolio-captures?spaceId=${f.spaceId}`;
  const input = { accountId: account.data.id, includeCash: false };
  expect((await f.call(route, f.helper.token, input)).status).toBe(404);
  expect(await f.call(route, f.owner.token, input)).toMatchObject({ status: 200, data: { market_minor: 12500, cash_minor: 0 } });
  expect(await f.call(route, f.owner.token, { ...input, enabled: true, includeCash: true }, "PUT")).toMatchObject({ status: 200, data: { enabled: true } });
  const now = new Date(Date.now() + 1000);
  expect(await captureDuePortfolios(db, now)).toBe(1);
  expect(await captureDuePortfolios(db, now)).toBe(0);
  const values = `${route}&accountId=${account.data.id}`;
  expect((await f.call(values, f.owner.token)).data.points).toEqual(expect.arrayContaining([
    expect.objectContaining({ include_cash: false, market_minor: 12500, cash_minor: 0 }),
    expect.objectContaining({ include_cash: true, market_minor: 12500, cash_minor: 2000 }),
  ]));
  expect(await captureDuePortfolios(db, new Date(now.getTime() + 10 * 86400000))).toBe(0);
  expect((await f.call(values, f.owner.token)).data.settings.last_error).toContain("last seven days");
  expect((await f.call(values, f.owner.token)).data.points).toHaveLength(2);
});

it("shares selected advisor figures and messages only with the authorized verified advisor", async () => {
  const f = await fixture();
  const payload = { kind: "advisor-case", recipientId: f.helper.id, expires: addDays(f.today, 3), agenda: "Review cash reserve",
    meeting: "", metrics: [{ key: "cash", label: "Cash reserve", amountMinor: 300000, currency: "USD" }], messages: [] };
  const saved = await f.call(f.base, f.owner.token, { title: "Advisor review", payload });
  expect(saved.status).toBe(200);
  expect((await f.call(f.base, f.helper.token)).data.records[0].payload).toEqual(payload);
  expect((await f.call(f.base, f.other.token)).data.records).toEqual([]);
  const discussion = `${f.base}/${saved.data.id}/advisor-message`;
  expect((await f.call(discussion, f.other.token, { text: "Uninvited" })).status).toBe(404);
  expect((await f.call(discussion, f.helper.token, { text: "Review expenses next appointment" })).status).toBe(201);
  const current = (await f.call(f.base, f.owner.token)).data.records[0];
  expect(current.payload.messages).toEqual([expect.objectContaining({ by: "advisor", text: "Review expenses next appointment" })]);
  const edit = { title: "Advisor review", id: saved.data.id, version: current.version };
  expect((await f.call(f.base, f.owner.token, { ...edit, payload: { ...payload, recipientId: f.other.id } })).status).toBe(409);
  expect((await f.call(f.base, f.owner.token, { ...edit, payload: { ...payload, recipientId: "", expires: "" } })).status).toBe(200);
  expect((await f.call(discussion, f.helper.token, { text: "After revocation" })).status).toBe(404);
  expect((await f.call(f.base, f.owner.token)).data.records[0].payload.messages).toHaveLength(1);
});

it("refreshes opted-in property and vehicle values without replacing the saved estimate", async () => {
  const f = await fixture();
  vi.stubEnv("RENTCAST_API_KEY", "rentcast-fixture");
  vi.stubEnv("MARKETCHECK_API_KEY", "marketcheck-fixture");
  const property = (await f.call(`${f.root}/physical-assets`, f.owner.token, { name: "House", category: "Real estate",
    estimate: { amountMinor: 11100000, asOf: f.today, sourceName: "Original review", sourceType: "manual" } })).data.asset;
  const vehicle = (await f.call(`${f.root}/physical-assets`, f.owner.token, { name: "Car", category: "Vehicles" })).data.asset;
  const base = `${f.root}/asset-valuation-schedule`;
  const propertyPlan = { enabled: true, days: 7, input: { kind: "property", address: "101 Fixture Street, Example City, AL 35645" }, consent: true };
  const vehiclePlan = { enabled: true, days: 30, input: { kind: "vehicle", vin: "2T3DWRFV3LW077677", miles: 76000, zip: "35645", dealer: "independent" }, consent: true };
  expect((await f.call(`${base}/${property.id}`, f.helper.token)).status).toBe(404);
  expect((await f.call(`${base}/${property.id}`, f.owner.token, { ...propertyPlan, consent: false }, "PUT")).status).toBe(400);
  expect((await f.call(`${base}/${property.id}`, f.owner.token, propertyPlan, "PUT")).status).toBe(200);
  expect((await f.call(`${base}/${vehicle.id}`, f.owner.token, vehiclePlan, "PUT")).status).toBe(200);
  const request = vi.fn<typeof fetch>(async (target, options) => {
    const url = new URL(String(target));
    if (url.hostname === "api.rentcast.io") {
      expect(new Headers(options?.headers).get("X-Api-Key")).toBe("rentcast-fixture");
      expect(url.searchParams.get("address")).toBe(propertyPlan.input.address);
      return new Response(JSON.stringify({ price: 200000, priceRangeLow: 180000, priceRangeHigh: 225000 }));
    }
    expect(url.origin).toBe("https://api.marketcheck.com");
    expect(url.searchParams.get("vin")).toBe(vehiclePlan.input.vin);
    expect(url.searchParams.get("miles")).toBe("76000");
    return new Response(JSON.stringify({ marketcheck_price: 15000, msrp: 30000 }));
  });
  const now = new Date(Date.now() + 1000);
  expect(await revalueDueAssets(db, now, request)).toBe(2);
  expect(await revalueDueAssets(db, now, request)).toBe(0);
  const house = await f.call(`${base}/${property.id}`, f.owner.token);
  expect(house.data.observations).toEqual([expect.objectContaining({ source: "RentCast", amountMinor: 20000000, highMinor: 22500000, current: true })]);
  expect((await f.call(`${base}/${vehicle.id}`, f.owner.token)).data.observations[0]).toMatchObject({ source: "MarketCheck", amountMinor: 1500000 });
  const saved = await db.query("SELECT payload_json FROM physical_asset_estimates WHERE asset_id=$1", [property.id]);
  expect(saved).toHaveLength(1);
  expect(JSON.parse(String(saved[0].payload_json)).amountMinor).toBe(11100000);
  const racing = vi.fn<typeof fetch>(async () => {
    expect((await f.call(`${base}/${property.id}`, f.owner.token, { enabled: false }, "PUT")).status).toBe(200);
    return new Response(JSON.stringify({ price: 250000 }));
  });
  expect(await revalueDueAssets(db, new Date(now.getTime() + 7 * 86400000), racing)).toBe(0);
  expect(racing).toHaveBeenCalledOnce();
  expect((await f.call(`${base}/${property.id}`, f.owner.token)).data.observations).toHaveLength(1);
});

it("connects a Plaid institution and reads posted transactions and statement fields within the consented product", async () => {
  const f = await fixture();
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY", "ab".repeat(32));
  vi.stubEnv("PLAID_CLIENT_ID", "fixture-client");
  vi.stubEnv("PLAID_SECRET", "fixture-secret");
  vi.stubEnv("PLAID_ENV", "sandbox");
  let sequence = 0;
  const request = vi.fn<typeof fetch>(async (target, options) => {
    const url = new URL(String(target));
    expect(url.origin).toBe("https://sandbox.plaid.com");
    expect(new Headers(options?.headers).get("PLAID-SECRET")).toBe("fixture-secret");
    const body = JSON.parse(String(options?.body));
    const accounts = [{ account_id: "checking", name: "Fixture institution", type: "credit", mask: "1234", balances: { iso_currency_code: "USD" } }];
    let result: unknown;
    if (url.pathname === "/link/token/create") {
      sequence++;
      expect(body.hosted_link).toEqual({});
      result = { link_token: `link-fixture-${sequence}`, hosted_link_url: "https://secure.plaid.com/link/l/fixture", expiration: new Date(Date.now() + 3600000).toISOString() };
    } else if (url.pathname === "/link/token/get") {
      result = { link_sessions: [{ results: { item_add_results: [{ public_token: body.link_token.replace("link", "public"), institution: { name: "Fixture bank" } }] } }] };
    } else if (url.pathname === "/item/public_token/exchange") {
      result = { access_token: body.public_token.replace("public", "access"), item_id: body.public_token.replace("public", "item") };
    } else if (url.pathname === "/transactions/get") {
      expect(body.access_token).toBe("access-fixture-1");
      expect(body.options.include_original_description).toBe(true);
      if (body.options.account_ids) {
        expect(body.options.account_ids).toEqual(["checking"]);
        expect(body.options.count).toBe(500);
      } else {
        expect(body.options.count).toBe(100);
      }
      result = { accounts: [...accounts, { ...accounts[0], account_id: "savings" }], transactions: [
        { transaction_id: "one", account_id: "checking", date: f.today, name: "Fixture payee", amount: 2.50, pending: false, iso_currency_code: "USD",
          merchant_name: "Fixture Store", original_description: "POINT OF SALE FIXTURE 123",
          personal_finance_category: { detailed: "FOOD_AND_DRINK_GROCERIES", confidence_level: "HIGH" } },
        { transaction_id: "pending", account_id: "checking", date: f.today, name: "Pending payee", amount: 1, pending: true, iso_currency_code: "USD" },
        { transaction_id: "other", account_id: "savings", date: f.today, name: "Savings only", amount: 20, pending: false, iso_currency_code: "USD" },
      ], total_transactions: body.options.account_ids ? 501 : 3 };
    } else if (url.pathname === "/liabilities/get") {
      expect(body.access_token).toBe("access-fixture-2");
      result = { accounts, liabilities: { credit: [{ account_id: "checking", last_statement_balance: 125.5, minimum_payment_amount: 15, next_payment_due_date: addDays(f.today, 10) }] } };
    } else if (url.pathname === "/investments/holdings/get") {
      expect(body.access_token).toBe("access-fixture-3");
      result = { accounts, securities: [{ security_id: "position", ticker_symbol: "TEST", name: "Fixture security", type: "equity" }],
        holdings: [{ account_id: "checking", security_id: "position", quantity: 2.25, cost_basis: 45, institution_value: 50,
          institution_price: 22, institution_price_as_of: f.today, iso_currency_code: "USD" }] };
    } else if (url.pathname === "/investments/transactions/get") {
      expect(body.access_token).toBe("access-fixture-3");
      result = { accounts, securities: [{ security_id: "position", ticker_symbol: "TEST" }], total_investment_transactions: 3,
        investment_transactions: [{ account_id: "checking", investment_transaction_id: "trade-one", security_id: "position", date: f.today, type: "buy", subtype: "buy",
          amount: 45, quantity: 2.25, fees: 1, iso_currency_code: "USD" },
          { account_id: "checking", investment_transaction_id: "trade-two", security_id: "position", date: f.today,
            type: "sell", subtype: "sell", amount: -10, quantity: -1, iso_currency_code: "USD" },
          { account_id: "checking", investment_transaction_id: "cancel-two", date: f.today, type: "cancel", subtype: null,
            cancel_transaction_id: "trade-two", amount: null, quantity: null }] };
    } else if (url.pathname === "/item/remove") {
      expect(body.access_token).toBe("access-fixture-2"); result = { removed: true };
    } else throw new Error("Unexpected Plaid call");
    return new Response(JSON.stringify(result));
  });
  vi.stubGlobal("fetch", request);
  const path = `${f.root}/providers/plaid`;
  async function link(product: string) {
    const started = await f.call(`${path}/start`, f.owner.token, { product, consent: true });
    expect(started.status).toBe(200);
    const { ticket } = started.data;
    expect(JSON.stringify(started.data)).not.toContain("link-fixture");
    const finished = await f.call(`${path}/finish`, f.owner.token, { ticket });
    expect(finished.status).toBe(200);
    expect((await f.call(`${path}/finish`, f.owner.token, { ticket })).data).toEqual(finished.data);
    return finished.data.id as string;
  }
  const activity = await link("transactions");
  const statements = await link("liabilities");
  const brokerage = await link("investments");
  expect((await f.call(path, f.helper.token)).data.connections).toEqual([]);
  const history = await f.call(`${path}/${activity}/refresh`, f.owner.token, {});
  expect(history).toMatchObject({ status: 200, data: { transactions: [
    expect.objectContaining({ amountMinor: -250, currency: "USD", payee: "Fixture Store", originalDescription: "POINT OF SALE FIXTURE 123",
      bankCategory: "FOOD_AND_DRINK_GROCERIES" }),
    expect.objectContaining({ accountId: "savings" }),
  ] } });
  const checkingHistory = await f.call(`${path}/${activity}/refresh`, f.owner.token, { accountId: "checking" });
  expect(checkingHistory).toMatchObject({ status: 200, data: { accounts: [{ id: "checking" }], transactions: [history.data.transactions[0]], nextOffset: 500 } });
  const lastPage = await f.call(`${path}/${activity}/refresh`, f.owner.token, { accountId: "checking", offset: checkingHistory.data.nextOffset });
  expect(lastPage).toMatchObject({ status: 200, data: { nextOffset: null } });
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Budget checking", kind: "checking", spaceId: f.spaceId, currency: "USD" });
  expect(account.status).toBe(201);
  const bankRow = checkingHistory.data.transactions[0];
  const preview = () => f.call(`${f.root}/import/preview`, f.owner.token, {
    spaceId: f.spaceId, accountId: account.data.id, format: "csv",
    mapping: { date: "Date", payee: "Payee", debit: "Debit", credit: "Credit", currency: "Currency", transactionId: "Transaction ID" },
    text: `Date,Payee,Debit,Credit,Currency,Transaction ID,Original Description,Transaction Category\n${bankRow.date},${bankRow.payee},2.50,,USD,${bankRow.id},${bankRow.originalDescription},${bankRow.bankCategory}`,
  });
  const bankPreview = await preview();
  expect(bankPreview).toMatchObject({ status: 200, data: { groups: [expect.objectContaining({ amountMinor: -250, duplicate: false })] } });
  const ledgerRows = () => db.query("SELECT id FROM transactions WHERE account_id=$1 AND payee=$2", [account.data.id, bankRow.payee]);
  expect(await ledgerRows()).toHaveLength(0);
  const bankCommit = await f.call(`${f.root}/import/${bankPreview.data.batchId}/commit`, f.owner.token,
    { accountId: account.data.id, rowNumbers: bankPreview.data.groups[0].rowNumbers });
  expect(bankCommit).toMatchObject({ status: 200, data: { created: 1 } });
  expect(await ledgerRows()).toHaveLength(1);
  expect(await db.query(`SELECT b.name,t.category_estimate_basis,t.original_description FROM transactions t
    JOIN splits s ON s.transaction_id=t.id JOIN buckets b ON b.id=s.bucket_id WHERE t.account_id=$1`, [account.data.id]))
    .toEqual([{ name: "Groceries", category_estimate_basis: "bank category", original_description: bankRow.originalDescription }]);
  expect((await preview()).data.groups).toEqual([expect.objectContaining({ duplicate: true })]);
  const balance = await f.call(`${path}/${statements}/refresh`, f.owner.token, {});
  expect(balance.data.liabilities).toEqual([expect.objectContaining({ statementMinor: 12550, minimumMinor: 1500, scheduledMinor: null })]);
  const investments = await f.call(`${path}/${brokerage}/refresh`, f.owner.token, {});
  expect(investments.data.positions).toEqual([expect.objectContaining({ symbol: "TEST", name: "Fixture security", quantity: 2.25, basisMinor: 4500, priceMinor: 2200 })]);
  expect(investments.data.trades).toEqual([
    expect.objectContaining({ symbol: "TEST", assetClass: "equity", amountMinor: 4500, feeMinor: 100, correction: false }),
    expect.objectContaining({ kind: "sell", amountMinor: -1000, quantity: -1, correction: true }),
    expect.objectContaining({ kind: "cancel", amountMinor: null, quantity: null, correction: true }),
  ]);
  const secrets = await db.query("SELECT secret FROM plaid_connections");
  expect(JSON.stringify(secrets)).not.toContain("access-fixture");
  expect((await f.call(`${path}/${statements}`, f.owner.token, undefined, "DELETE")).status).toBe(200);
  expect((await f.call(`${path}/${statements}/refresh`, f.owner.token, {})).status).toBe(404);
});

it("uses a scoped Coinbase read-only key and verifies an exact public-chain withdrawal once", async () => {
  const f = await fixture();
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY", "05".repeat(32));
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credentials = { name: "organizations/org-fixture/apiKeys/key-fixture",
    pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(), consent: true };
  const hash = "a".repeat(64), address = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
  const transfer = { id: "withdrawal-one", status: "completed", type: "send", amount: { amount: "-0.00100000", currency: "BTC" },
    created_at: new Date().toISOString(), network: { hash, network_name: "bitcoin" } };
  let permitTransfer = true;
  let received = 99000;
  const network = vi.fn(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "blockstream.info") {
      expect(url.pathname).toBe(`/api/tx/${hash}`);
      return Response.json({ txid: hash, status: { confirmed: true }, vout: [{ scriptpubkey_address: address, value: received }] });
    }
    expect(url.hostname).toBe("api.coinbase.com");
    const [header, payload, signature] = new Headers(init?.headers).get("Authorization")!.slice(7).split(".");
    expect(verify("sha256", Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toMatchObject({ uri: `GET api.coinbase.com${url.pathname}`, iss: "cdp" });
    if (url.pathname.endsWith("/key_permissions")) return Response.json({ can_view: true, can_trade: false, can_transfer: permitTransfer });
    if (url.pathname === "/v2/accounts") return Response.json({ data: [{ id: "btc-account", name: "BTC", type: "wallet", balance: { amount: "0.00200000", currency: "BTC" } }],
      pagination: { next_uri: "https://redirect.invalid/v2/accounts?starting_after=forbidden" } });
    if (url.pathname.endsWith("/transactions")) return Response.json({ data: [transfer] });
    if (url.pathname.endsWith("/withdrawal-one")) return Response.json({ data: transfer });
    throw new Error("Unexpected provider request");
  });
  vi.stubGlobal("fetch", network);
  const url = (suffix = "") => `${f.root}/coinbase-wallet${suffix}?spaceId=${f.spaceId}`;
  expect((await f.call(url(), f.owner.token, credentials)).status).toBe(400);
  permitTransfer = false;
  expect((await f.call(url(), f.owner.token, credentials)).status).toBe(201);
  expect((await f.call(url("/balances"), f.helper.token)).status).toBe(404);
  expect((await f.call(url("/balances"), f.owner.token)).data).toMatchObject({ accounts: [{ balance: { amount: "0.00200000" } }], next: null });
  expect((await f.call(url("/activity/btc-account"), f.owner.token)).data.activity).toMatchObject([transfer]);
  const book = await f.call(f.base, f.owner.token, { title: "My wallet", payload: { kind: "wallet-book", wallets: [{ key: "receiving", label: "Wallet", chain: "bitcoin", address }] } });
  expect(book.status).toBe(200);
  const match = { account: "btc-account", transactionId: transfer.id, bookId: book.data.id, walletKey: "receiving", consent: true };
  expect((await f.call(url("/match"), f.owner.token, match)).status).toBe(409);
  received = 100000;
  expect((await f.call(url("/match"), f.owner.token, match)).data.matched).toBe(true);
  expect((await f.call(url("/match"), f.owner.token, match)).data.matched).toBe(true);
  expect((await f.call(url(), f.owner.token, undefined, "DELETE")).status).toBe(200);
  expect((await f.call(url(), f.owner.token)).data).toMatchObject({ connected: false, matches: [{ hash }] });
});

it("keeps a recorded mileage trip private and rejects a trip filed in the wrong year", async () => {
  const f = await fixture();
  const year = Number(f.today.slice(0, 4));
  const trip = { key: "recorded", date: f.today, origin: "Office", destination: "Client site", purpose: "Site visit",
    distanceHundredths: 1480, business: true, parkingMinor: 400, tollsMinor: 0 };
  const payload = { kind: "mileage", year, unit: "mi", rateMinor: 72.5, trips: [trip] };
  const created = await f.call(f.base, f.owner.token, { title: "Business miles", payload });
  expect(created.status).toBe(200);
  const reloaded = await f.call(f.base, f.owner.token);
  expect(reloaded.data.records.find((record: { id: string }) => record.id === created.data.id)?.payload).toEqual(payload);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
  expect((await f.call(f.base, f.owner.token, { title: "Wrong year", payload: { ...payload, year: year - 1 } })).status).toBe(400);
});

it("refreshes an opted-in bank in the background, respects its interval and discards a refresh after it is disabled", async () => {
  const f = await fixture();
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY", "ab".repeat(32));
  const link = "test-refresh";
  const base = `${f.root}/providers/simplefin/${link}`;
  const secret = sealProviderSecret("https://fixture:password@bridge.simplefin.org/simplefin", `${f.hid}:${f.owner.id}:${link}`);
  await db.query("INSERT INTO bank_links(id,household_id,user_id,label,secret,created_at) VALUES($1,$2,$3,$4,$5,$6)", [link, f.hid, f.owner.id, "Fixture feed", secret, f.today]);
  const mock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ accounts: [{ id: "feed-checking", name: "Protected account", currency: "USD", balance: "27.99", "balance-date": 1795000000 }] })));
  const now = new Date(Date.now() + 1000);
  expect(await pollBankHistory(db, { now, request: mock })).toEqual({ updated: 0, failures: 0 });
  expect((await f.call(`${base}/background`, f.helper.token, { enabled: true })).status).toBeGreaterThanOrEqual(400);
  expect((await f.call(`${base}/background`, f.owner.token, { enabled: true })).status).toBe(200);
  const concurrent = await Promise.all([pollBankHistory(db, { now, request: mock }), pollBankHistory(db, { now, request: mock })]);
  expect(concurrent.reduce((sum, row) => sum + row.updated, 0)).toBe(1);
  expect(mock).toHaveBeenCalledOnce();
  const saved = await f.call(`${base}/preview?saved=1`, f.owner.token, {});
  expect(saved.data.accounts).toEqual([expect.objectContaining({ referenceBalance: "27.99", name: "Protected account" })]);
  expect((await f.call(`${base}/preview?saved=1`, f.helper.token, {})).status).toBe(404);
  expect(await pollBankHistory(db, { now, request: mock })).toEqual({ updated: 0, failures: 0 });
  const later = new Date(now.getTime() + 6 * 3600000);
  const disabledWhileFetching = vi.fn<typeof fetch>(async () => {
    expect((await f.call(`${base}/background`, f.owner.token, { enabled: false })).status).toBe(200);
    return new Response(JSON.stringify({ accounts: [{ id: "feed-checking", name: "New data", currency: "USD", balance: "29.99", "balance-date": 1795000000 }] }));
  });
  expect(await pollBankHistory(db, { now: later, request: disabledWhileFetching })).toEqual({ updated: 0, failures: 0 });
  expect(disabledWhileFetching).toHaveBeenCalledOnce();
  expect((await f.call(`${base}/preview?saved=1`, f.owner.token, {})).data.accounts[0].referenceBalance).toBe("27.99");
});

it("posts approved bank matches once, leaves ambiguous rows for review, and stops in flight", async () => {
  const f = await fixture();
  vi.stubEnv("BUDGETCENTS_PROVIDER_KEY", "ab".repeat(32));
  const link = "posting-feed";
  const base = `${f.root}/providers/simplefin/${link}`;
  const secret = sealProviderSecret("https://fixture:password@bridge.simplefin.org/simplefin", `${f.hid}:${f.owner.id}:${link}`);
  await db.query("INSERT INTO bank_links(id,household_id,user_id,label,secret,created_at) VALUES($1,$2,$3,$4,$5,$6)", [link, f.hid, f.owner.id, "Posting feed", secret, f.today]);
  const owner = f.owner.token;
  const today = new Date().toISOString().slice(0, 10);
  const nextDate = addDays(today, 1);
  const ledger = await f.call(`${f.root}/accounts`, owner, { name: "Automatic ledger", kind: "checking", spaceId: f.spaceId, openingBalanceMinor: 20000, openingDate: today });
  expect(ledger.status).toBe(201);
  const row = (id: string, amount: string, date = nextDate, description = "Grocery Store") => ({ id, amount, posted: Date.parse(date) / 1000, description });
  const example = row("example", "-10", today);
  const response = (transactions: ReturnType<typeof row>[], errors: string[] = []) => new Response(JSON.stringify({
    accounts: [{ id: "feed-checking", name: "Bank checking", currency: "USD", balance: "200.00", "balance-date": example.posted, transactions }], errors,
  }));
  const initial = new Date(Date.now() + 1000);
  expect((await f.call(`${base}/background`, owner, { enabled: true })).status).toBe(200);
  expect(await f.app.pollBanks({ now: initial, request: async () => response([example]) })).toEqual({ updated: 1, failures: 0 });
  const preview = await f.call(`${base}/preview?saved=1`, owner, {});
  const rule = { previewId: preview.data.previewId, externalAccountId: "feed-checking", accountId: ledger.data.id, exampleId: example.id, type: "expense", consent: true };
  expect((await f.call(`${base}/posting-rules`, f.helper.token, rule)).status).toBe(403);
  expect((await f.call(`${base}/posting-rules`, owner, { ...rule, consent: false })).status).toBe(400);
  const created = await f.call(`${base}/posting-rules`, owner, rule);
  expect(created).toMatchObject({ status: 201, data: { startsAfter: today } });
  expect((await f.call(`${base}/posting-rules`, owner, rule)).status).toBe(409);
  const possibleDuplicate = await f.call(`${f.root}/transactions`, owner, { spaceId: f.spaceId, accountId: ledger.data.id, date: nextDate,
    payee: "Entered manually", amountMinor: -2000, type: "expense", bankStatus: "posted", splits: [] });
  expect(possibleDuplicate.status).toBe(201);
  const matching = row("match", "-31.50");
  const feed = [example, matching, row("existing", "-20"), row("refund", "6"), row("other", "-5", nextDate, "Other Store"),
    row("ambiguous-1", "-14"), row("ambiguous-2", "-14"), { ...row("pending", "-18"), pending: true }];
  const pollDate = new Date(`${nextDate}T23:00:00Z`);
  const imported = () => db.query("SELECT external_id FROM bank_imported_rows WHERE link_id=$1", [link]);
  expect(await f.app.pollBanks({ now: pollDate, request: async () => response(feed, ["Fixture connection warning"]) })).toEqual({ updated: 1, failures: 0 });
  expect(await imported()).toEqual([]);
  const later = new Date(pollDate.getTime() + 6 * 3600000);
  expect(await f.app.pollBanks({ now: later, request: async () => response(feed) })).toEqual({ updated: 1, failures: 0 });
  expect(await imported()).toEqual([{ external_id: "match" }]);
  const [posted] = await db.query("SELECT payee,amount_minor,type,bank_status FROM transactions WHERE household_id=$1 AND provider_transaction_id IS NOT NULL", [f.hid]);
  expect(posted).toEqual({ payee: "Grocery Store", amount_minor: -3150, type: "expense", bank_status: "posted" });
  const changed = row("match", "-32");
  const retry = new Date(later.getTime() + 6 * 3600000);
  expect(await f.app.pollBanks({ now: retry, request: async () => response([changed]) })).toEqual({ updated: 1, failures: 0 });
  expect(await imported()).toEqual([{ external_id: "match" }]);
  const history = await f.call(`${base}/preview?saved=1`, owner, {});
  expect(history.data.accounts[0].rows[0].status).toBe("changed");
  const connections = `${f.root}/providers/simplefin`;
  expect((await f.call(connections, owner)).data.rules).toEqual([expect.objectContaining({ posted_count: 1 })]);
  expect((await f.call(connections, f.helper.token)).data.rules).toEqual([]);
  const afterRetry = new Date(retry.getTime() + 6 * 3600000);
  expect(await f.app.pollBanks({ now: afterRetry, request: async () => {
    expect((await f.call(`${base}/background`, owner, { enabled: false })).status).toBe(200);
    return response([row("disabled", "-8")]);
  } })).toEqual({ updated: 0, failures: 0 });
  expect(await imported()).toEqual([{ external_id: "match" }]);
  expect((await f.call(connections, owner)).data.rules).toEqual([]);
});

it("previews brokerage trades, retains FIFO gains, and rejects stale and overlapping imports", async () => {
  const f = await fixture();
  const owner = f.owner.token;
  const account = await f.call(`${f.root}/accounts`, owner, { name: "Brokerage statement", kind: "brokerage", visibility: "private", spaceId: f.spaceId });
  expect(account.status).toBe(201);
  const url = `${f.root}/brokerage-import/trades?spaceId=${f.spaceId}`;
  const body = {
    accountId: account.data.id, currency: "USD",
    trades: [
      { reference: "a", date: addDays(f.today, -20), symbol: "TEST", side: "buy", quantityMicro: 2_000_000, netMinor: 2000 },
      { reference: "b", date: addDays(f.today, -20), symbol: "TEST", side: "buy", quantityMicro: 1_000_000, netMinor: 3000 },
      { reference: "c", date: addDays(f.today, -10), symbol: "TEST", side: "sell", quantityMicro: 1_000_000, netMinor: 1500 },
    ],
  };
  const initial = await f.call(url, owner, body);
  expect(initial).toMatchObject({ status: 200, data: { imported: 0, trades: [expect.anything(), expect.anything(), { gainMinor: 500 }], preview: expect.any(String) } });
  expect(await db.query("SELECT id FROM holdings WHERE account_id=$1", [body.accountId])).toEqual([]);
  expect((await f.call(url, f.helper.token, body)).status).toBe(403);
  expect((await f.call(url, owner, { ...body, trades: [{ ...body.trades[0], netMinor: 2100 }, ...body.trades.slice(1)], preview: initial.data.preview })).status).toBe(409);
  const tooLarge = { ...body, trades: [...body.trades.slice(0, 2), { ...body.trades[2], quantityMicro: 4_000_000 }] };
  expect((await f.call(url, owner, tooLarge)).status).toBe(409);
  const saved = await f.call(url, owner, { ...body, preview: initial.data.preview });
  expect(saved).toMatchObject({ status: 200, data: { imported: 3, duplicates: 0 } });
  expect((await f.call(url, owner, { ...body, preview: initial.data.preview })).data).toMatchObject({ imported: 0, duplicates: 3 });
  const [position] = await db.query("SELECT quantity,cost_basis_minor,lot_revision FROM holdings WHERE account_id=$1", [body.accountId]);
  expect(position).toEqual({ quantity: "2.000000", cost_basis_minor: 4000, lot_revision: 3 });
  const lots = await f.call(`${f.root}/lots`, owner);
  expect(lots.data.sales).toEqual([expect.objectContaining({ symbol: "TEST", basisMinor: 1000, gainMinor: 500 })]);
  const history = `${url}&accountId=${account.data.id}`;
  expect((await f.call(history, owner)).data.trades[0]).toMatchObject({ reference: "c", gainMinor: 500 });
  expect((await f.call(history, f.helper.token)).status).toBe(404);
  const corrected = { ...body, trades: [{ ...body.trades[0], netMinor: 2100 }] };
  expect((await f.call(url, owner, corrected)).status).toBe(409);
  const overlapping = { ...body, trades: [{ ...body.trades[0], reference: "new-old-trade" }] };
  expect((await f.call(url, owner, overlapping)).status).toBe(409);
  expect(await db.query("SELECT id FROM transactions WHERE account_id=$1", [body.accountId])).toEqual([]);

  const cashPath = `${f.root}/brokerage-import/trades/cash?spaceId=${f.spaceId}`;
  const match = { accountId: body.accountId, reference: "c", action: "preview" };
  const cash = await f.call(`${f.root}/transactions`, owner, { spaceId: f.spaceId, accountId: body.accountId, date: addDays(f.today, -9),
    payee: "Trade settlement", amountMinor: 1500, type: "income", bankStatus: "posted", splits: [] });
  expect(cash.status).toBe(201);
  expect((await f.call(cashPath, f.helper.token, match)).status).toBe(404);
  expect((await f.call(cashPath, owner, match)).data).toMatchObject({ linked: null, candidates: [{ id: cash.data.id }] });
  expect((await f.call(cashPath, owner, { ...match, action: "link", transactionId: cash.data.id })).data.linked).toBe(cash.data.id);
  expect((await f.call(history, owner)).data.trades[0].cashId).toBe(cash.data.id);
  expect((await f.call(cashPath, owner, { ...match, action: "unlink", transactionId: "stale" })).status).toBe(409);
  expect((await f.call(cashPath, owner, { ...match, action: "unlink", transactionId: cash.data.id })).data.linked).toBeNull();
  expect(await db.query("SELECT id FROM transactions WHERE account_id=$1", [body.accountId])).toEqual([{ id: cash.data.id }]);

  const dates = [-18, -11, -7, -1].map((offset) => addDays(f.today, offset));
  const readHistory = `${f.root}/portfolio-captures/history?spaceId=${f.spaceId}`;
  const reconstruct = { accountId: body.accountId, includeCash: false, dates, confirmedComplete: true };
  const closesPath = `${f.root}/portfolio-captures/historical-closes?spaceId=${f.spaceId}`;
  const privateCloses = { accountId: body.accountId, currency: "USD", quotes: [{ symbol: "TEST", date: dates[1], priceMinor: 1000 }] };
  expect((await f.call(closesPath, f.helper.token, privateCloses, "PUT")).status).toBe(404);
  expect((await f.call(closesPath, owner, privateCloses, "PUT")).data.saved).toBe(1);
  expect((await f.call(readHistory, f.helper.token, reconstruct)).status).toBe(404);
  expect(await f.call(readHistory, owner, reconstruct)).toMatchObject({ status: 200, data: {
    points: [{ date: dates[1], total: 3000 }, { date: dates[2], total: 2000 }],
    missing: [{ date: dates[0], symbols: ["TEST"] }, { date: dates[3], symbols: ["TEST"] }],
  } });
});

it("matches a broker-confirmed full loss and retains adjusted basis and holding period on the remaining lot", async () => {
  const f = await fixture();
  const owner = f.owner.token;
  const account = await f.call(`${f.root}/accounts`, owner, { name: "Taxable broker", kind: "brokerage", visibility: "private", spaceId: f.spaceId });
  const opening = addDays(f.today, -50), original = addDays(f.today, -400);
  const soldOn = addDays(f.today, -20), reentered = addDays(f.today, -12);
  const imported = await f.call(`${f.root}/brokerage-import?spaceId=${f.spaceId}`, owner, { accountId: account.data.id, currency: "USD",
    statementDate: opening, opId: "wash-opening", positions: [{ symbol: "WASH", name: "Fixture", assetClass: "equity", quantity: "2",
      basisMinor: 10000, priceMinor: null, acquired: original }] });
  expect(imported.status).toBe(201);
  const [first] = (await f.call(`${f.root}/lots`, owner)).data.lots;
  const sell = `${f.root}/lots/sell`;
  const sold = await f.call(sell, owner, { holdingId: first.holdingId, quantityMicro: 2_000_000, proceedsMinor: 7000,
    soldOn, opId: "wash-loss", expectedRevision: first.revision });
  expect(sold.data.gainMinor).toBe(-3000);
  const tradesPath = `${f.root}/brokerage-import/trades?spaceId=${f.spaceId}`;
  const trades = { accountId: account.data.id, currency: "USD", trades: [{ reference: "replacement", date: reentered,
    symbol: "WASH", side: "buy", quantityMicro: 2_000_000, netMinor: 8000 }] };
  const preview = await f.call(tradesPath, owner, trades);
  expect((await f.call(tradesPath, owner, { ...trades, preview: preview.data.preview })).data.imported).toBe(1);
  const washPath = `${f.root}/lots/sales/${sold.data.id}/wash`;
  const review = { lotId: first.id, action: "preview" };
  expect((await f.call(washPath, f.helper.token, review)).status).toBe(404);
  const match = await f.call(washPath, owner, review);
  expect(match.data).toMatchObject({ candidates: [{ basis: 11000, taxPeriodStart: addDays(original, 8) }] });
  const change = { ...review, action: "apply", reference: "Broker confirmed", replacement: match.data.candidates[0].id, signature: match.data.signature };
  expect((await f.call(washPath, owner, change)).status).toBe(200);
  expect((await f.call(washPath, owner, change)).status).toBe(409);
  const after = (await f.call(`${f.root}/lots`, owner)).data;
  const [replacement] = after.lots;
  expect(replacement.costBasisMinor).toBe(11000);
  expect(after.taxAdjustments).toEqual([expect.objectContaining({ disallowed_minor: 3000 })]);
  const next = await f.call(`${f.root}/lots/preview`, owner, { holdingId: first.holdingId, quantityMicro: 1_000_000, proceedsMinor: 6500,
    soldOn: f.today, opId: "test-tacked-date", expectedRevision: replacement.revision });
  expect(next.data.sales[0]).toMatchObject({ basisMinor: 5500, holdingPeriod: "long-term" });
  const active = await f.call(washPath, owner, review);
  expect((await f.call(washPath, owner, { ...change, action: "reverse", signature: active.data.signature })).status).toBe(200);
  expect((await f.call(`${f.root}/lots`, owner)).data.lots[0].costBasisMinor).toBe(8000);
});

it("exports an owner-only tax worksheet and preserves draft rental ownership", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private tax account", kind: "checking", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 10000, openingDate: addDays(f.today, -100) });
  expect(account.status).toBe(201);
  const payee = "=2+2";
  const posted = await f.call(`${f.root}/transactions`, f.owner.token, { spaceId: f.spaceId, accountId: account.data.id, date: f.today, payee, amountMinor: 2500, type: "income", bankStatus: "posted", splits: [] });
  expect(posted.status).toBe(201);
  const tax = { kind: "tax-mapping", accountId: account.data.id, year: Number(f.today.slice(0, 4)), mappings: [{ key: "x", source: "income", sourceId: "", form: "My form", line: "one", label: "Receipts" }] };
  const saved = await f.call(f.base, f.owner.token, { title: "Private worksheet", payload: tax });
  expect(saved.status).toBe(200);
  const url = `${f.base}/${saved.data.id}/tax-export`;
  const result = await f.call(url, f.owner.token);
  expect(result.data).toMatchObject({ rowCount: 1, unmapped: 0, groups: [{ amountMinor: 2500 }] });
  expect((await f.call(url, f.helper.token)).status).toBe(404);
  const csv = await f.request(`${url}?format=csv`, f.owner.token);
  expect(csv.headers.get("cache-control")).toBe("no-store");
  expect(await csv.text()).toContain("'=2+2");
  const rental = await f.call(f.base, f.owner.token, { title: "Rental", payload: {
    kind: "rental", location: "Fixture property", currency: "USD", jobs: [],
    leases: [{ key: "a", unit: "A", tenant: "tenant", firstDue: f.today, ends: addDays(f.today, 30), rentMinor: 100000 }], entries: [],
  } });
  expect(rental.status).toBe(200);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
});

it("requires a visible matching transaction and prevents repeated statement associations", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private Amazon charges", visibility: "private", kind: "checking", spaceId: f.spaceId, openingBalanceMinor: 10000, openingDate: f.today });
  expect(account.status).toBe(201);
  const txn = await f.call(`${f.root}/transactions`, f.owner.token, { spaceId: f.spaceId, accountId: account.data.id, date: f.today, payee: "AMZN", amountMinor: -2500, type: "expense", bankStatus: "posted", splits: [] });
  expect(txn.status).toBe(201);
  const row = { key: "1", reference: "order-reference", date: f.today, currency: "USD", amountMinor: -2500, description: "Private order", transactionId: "" };
  const body = { provider: "amazon", rows: [row] };
  const preview = `${f.base}/commerce-matches`;
  expect((await f.call(preview, f.owner.token, body)).data.results).toEqual([{ key: "1", candidates: [expect.objectContaining({ id: txn.data.id })] }]);
  expect((await f.call(preview, f.helper.token, body)).data.results).toEqual([{ key: "1", candidates: [] }]);
  const payload = { ...body, kind: "commerce", rows: [{ ...row, transactionId: txn.data.id }] };
  expect((await f.call(f.base, f.owner.token, { title: "Order", payload })).status).toBe(200);
  expect((await f.call(f.base, f.owner.token, { title: "Repeated", payload })).status).toBe(409);
  const details = `${f.base}/commerce-details/${txn.data.id}`;
  expect((await f.call(details, f.owner.token)).data.details).toEqual([expect.objectContaining({ provider: "amazon", description: "Private order" })]);
  expect((await f.call(details, f.helper.token)).status).toBe(404);
});

it("matches multiple Amazon order items to multiple posted charges, shows their evidence, and prevents reuse", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private Amazon group", visibility: "private", kind: "checking", spaceId: f.spaceId, openingBalanceMinor: 8000, openingDate: f.today });
  expect(account.status).toBe(201);
  async function addCharge(amount: number) {
    const created = await f.call(`${f.root}/transactions`, f.owner.token, { spaceId: f.spaceId, accountId: account.data.id, date: f.today, payee: "AMZN", amountMinor: -amount, type: "expense", bankStatus: "posted", splits: [] });
    expect(created.status).toBe(201);
    return String(created.data.id);
  }
  const first = await addCharge(1500);
  const second = await addCharge(500);
  const rows = [
    { key: "item-1", reference: "line-1", orderId: "order-1", date: f.today, currency: "USD", amountMinor: -1200, description: "Item one", transactionId: "" },
    { key: "item-2", reference: "line-2", orderId: "order-1", date: f.today, currency: "USD", amountMinor: -800, description: "Item two", transactionId: "" },
  ];
  const suggestions = `${f.base}/amazon-charge-suggestions`;
  expect((await f.call(suggestions, f.owner.token, { rows, used: [] })).data.suggestions[0].sort()).toEqual([first, second].sort());
  expect((await f.call(suggestions, f.helper.token, { rows, used: [] })).data.candidates).toEqual([]);
  const group = { key: "group-1", rowKeys: rows.map((row) => row.key), transactionIds: [first, second] };
  const payload = { kind: "commerce", provider: "amazon", rows, groups: [group] };
  expect((await f.call(f.base, f.owner.token, { title: "Unbalanced", payload: { ...payload, groups: [{ ...group, transactionIds: [first] }] } })).status).toBe(400);
  const saved = await f.call(f.base, f.owner.token, { title: "Balanced", payload });
  expect(saved.status).toBe(200);
  const posted = `${f.base}/commerce-details/${second}`;
  expect((await f.call(posted, f.owner.token)).data.details).toMatchObject([{ description: "Item one", orderId: "order-1" }, { description: "Item two", orderId: "order-1" }]);
  expect((await f.call(posted, f.helper.token)).status).toBe(404);
  expect((await f.call(f.base, f.owner.token, { title: "Reused ledger entry", payload: { ...payload, rows: rows.map((row) => ({ ...row, orderId: "different-order" })) } })).status).toBe(409);
  expect((await f.call(f.base, f.owner.token, { title: "Unlinked", id: saved.data.id, version: saved.data.version, payload: { ...payload, groups: [] } })).status).toBe(200);
  expect((await f.call(posted, f.owner.token)).data.details).toEqual([]);
});

it("stores private Venmo statement details with masked source account identifiers", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private Venmo ledger", visibility: "private", kind: "checking", spaceId: f.spaceId, openingBalanceMinor: 5000, openingDate: f.today });
  expect(account.status).toBe(201);
  const posted = await f.call(`${f.root}/transactions`, f.owner.token, { spaceId: f.spaceId, accountId: account.data.id, date: f.today, payee: "Venmo", amountMinor: -1250, type: "expense", bankStatus: "posted", splits: [], notes: "Other private ledger notes" });
  expect(posted.status).toBe(201);
  const rows = [{ key: "one", reference: "v-123", date: f.today, currency: "USD", amountMinor: -1250, description: "Dinner split", transactionId: posted.data.id,
    venmo: { from: "Pat", to: "Lee", type: "Payment", fundingSource: "Card 4250-0000-0000-1111", feeMinor: 0 } }];
  const saved = await f.call(f.base, f.owner.token, { title: "Venmo", payload: { kind: "commerce", provider: "venmo", rows } });
  expect(saved.status).toBe(200);
  expect(JSON.stringify(saved.data)).not.toContain("4250-0000");
  const path = `${f.base}/commerce-details/${posted.data.id}`;
  expect((await f.call(path, f.owner.token)).data.details[0]).toMatchObject({ provider: "venmo", description: "Dinner split", venmo: { to: "Lee", fundingSource: "Card •••• 1111", feeMinor: 0 } });
  expect((await f.call(path, f.helper.token)).status).toBe(404);
  const preview = await f.call(`${f.base}/commerce-matches`, f.owner.token, { provider: "venmo", rows });
  expect(JSON.stringify(preview.data)).not.toContain("Other private ledger notes");
});

it("shares a group only with verified members and versions edits without reviving access after rejoining", async () => {
  const f = await fixture();
  const payload = { kind: "group-expenses", people: [{ key: "first", name: "One" }, { key: "second", name: "Two" }], expenses: [], settlements: [] };
  const record = await f.call(f.base, f.owner.token, { title: "Group", payload });
  expect(record.status).toBe(200);
  const endpoint = `${f.base}/${record.data.id}/group-access`;
  expect((await f.call(endpoint, f.helper.token)).status).toBe(404);
  expect((await f.call(endpoint, f.owner.token, { userId: f.helper.id, permission: "edit" })).status).toBe(400);
  expect((await f.call(endpoint, f.owner.token, { userId: f.helper.id, permission: "view" })).status).toBe(200);
  expect((await f.call(f.base, f.helper.token)).data.records).toMatchObject([{ id: record.data.id, owned: false, canEdit: false }]);
  expect((await f.call(f.base, f.helper.token, { id: record.data.id, version: 1, title: "Denied", payload })).status).toBe(409);
  await db.query("UPDATE memberships SET role='editor' WHERE household_id=$1 AND user_id=$2", [f.hid, f.helper.id]);
  expect((await f.call(endpoint, f.owner.token, { userId: f.helper.id, permission: "edit" })).status).toBe(200);
  const saved = await f.call(f.base, f.helper.token, { id: record.data.id, version: 1, title: "Updated by contributor", payload });
  expect(saved.data).toMatchObject({ version: 2, owned: false, canEdit: true });
  expect((await f.call(f.base, f.owner.token, { id: record.data.id, version: 1, title: "Stale", payload })).status).toBe(409);
  expect((await f.call(`${f.base}/${record.data.id}?version=2`, f.helper.token, undefined, "DELETE")).status).toBe(409);
  expect((await f.call(f.base, f.other.token)).data.records).toEqual([]);
  await db.query("DELETE FROM memberships WHERE household_id=$1 AND user_id=$2", [f.hid, f.helper.id]);
  await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'editor',$3)", [f.hid, f.helper.id, new Date().toISOString()]);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
});

it("imports investment positions and lots atomically and uses priced holdings in a private plan seed", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private brokerage", kind: "brokerage", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 0, openingDate: f.today });
  expect(account.status).toBe(201);
  const root = `${f.root}/brokerage-import`;
  const body = { accountId: account.data.id, currency: "USD", statementDate: f.today, opId: "fixture-import-once", positions: [
    { symbol: "FUND", name: "Fixture Fund", assetClass: "Equity", quantity: "2.5", basisMinor: 10000, priceMinor: 5500, acquired: addDays(f.today, -60) },
  ] };
  expect((await f.call(root, f.owner.token, body)).status).toBe(201);
  expect((await f.call(root, f.owner.token, body)).data).toEqual({ duplicate: true, holdings: 1, lots: 1 });
  expect((await f.call(root, f.owner.token, { ...body, opId: "different-operation" })).status).toBe(409);
  expect((await f.call(root, f.helper.token)).data.accounts).toEqual([]);
  const { lots } = (await f.call(`${f.root}/lots`, f.owner.token)).data;
  expect(lots).toEqual([expect.objectContaining({ symbol: "FUND", quantityMicro: 2500000, costBasisMinor: 10000 })]);
  const seed = `${f.base}/long-plan-start`;
  expect((await f.call(seed, f.owner.token)).data.investmentsMinor).toBe(13750);
  expect((await f.call(seed, f.helper.token)).data.investmentsMinor).toBe(0);
});

it("reports domestic cash flow without calling a currency provider and keeps private balances out of shared views", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private report account", kind: "checking", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 9000, openingDate: f.today });
  expect(account.status).toBe(201);
  expect((await f.call(`${f.root}/transactions`, f.owner.token, { accountId: account.data.id, spaceId: f.spaceId, date: f.today, type: "expense", amountMinor: -450, payee: "Fixture", bankStatus: "posted", splits: [] })).status).toBe(201);
  const url = `${f.root}/currency-report`;
  expect((await f.call(url, f.owner.token)).data).toMatchObject({ base: "USD", balanceMinor: 8550, spendingMinor: 450, missing: [], providerUnavailable: false });
  expect((await f.call(url, f.helper.token)).data).toMatchObject({ balanceMinor: 0, spendingMinor: 0 });
  const csv = await f.request(`${url}?format=csv`, f.owner.token);
  expect(csv.headers.get("cache-control")).toBe("no-store");
  expect(await csv.text()).toContain("Private report account");
});

it("keeps recurring detections and expected refunds scoped to visible posted transactions", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private purchases", kind: "checking", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 100000, openingDate: addDays(f.today, -100) });
  expect(account.status).toBe(201);
  async function post(day: number, amountMinor: number, type: "expense" | "refund" = "expense", bankStatus = "posted") {
    const txn = await f.call(`${f.root}/transactions`, f.owner.token, { spaceId: f.spaceId, accountId: account.data.id, date: addDays(f.today, day), payee: "Fixture recurring", amountMinor, type, bankStatus, splits: [] });
    expect(txn.status).toBe(201);
    return txn.data.id as string;
  }
  await post(-18, -2000);
  await post(-11, -2000);
  const purchaseId = await post(-4, -2000);
  await post(-1, -2000, "expense", "pending");
  const recurring = `${f.base}/recurring`;
  const candidates = await f.call(recurring, f.owner.token);
  expect(candidates.data.suggestions).toEqual([expect.objectContaining({ payee: "Fixture recurring", cadence: "weekly", dismissed: false })]);
  expect((await f.call(recurring, f.helper.token)).data.suggestions).toEqual([]);
  const key = candidates.data.suggestions[0].key;
  expect((await f.call(recurring, f.owner.token, { key, dismissed: true })).status).toBe(200);
  expect((await f.call(recurring, f.owner.token)).data.suggestions[0].dismissed).toBe(true);
  expect((await f.call(recurring, f.owner.token, { key, dismissed: false })).status).toBe(200);
  const { cadence, nextDate, amountMinor, payee } = candidates.data.suggestions[0];
  expect((await f.call(`${f.root}/schedules`, f.owner.token, { spaceId: f.spaceId, name: "Renamed monthly bill", cadence, nextDate, amountMinor, payee, accountId: account.data.id, direction: "outflow", type: "bill" })).status).toBe(201);
  expect((await f.call(recurring, f.owner.token)).data.suggestions).toEqual([]);
  const refundId = await post(-2, 500, "refund");
  const payload = { kind: "return", purchaseId, expectedMinor: 2000, dueDate: addDays(f.today, -1), reference: "", refundIds: [refundId], cancelled: false, notes: "" };
  const saved = await f.call(f.base, f.owner.token, { title: "Return fixture", payload });
  expect(saved.status).toBe(200);
  expect((await f.call(`${f.base}/returns`, f.owner.token)).data.saved).toEqual([expect.objectContaining({ id: saved.data.id, status: "Overdue", postedMinor: 500, remainderMinor: 1500 })]);
  expect((await f.call(f.base, f.owner.token, { title: "Duplicate", payload })).status).toBe(409);
  expect((await f.call(`${f.base}/returns`, f.helper.token)).data).toMatchObject({ purchases: [], refunds: [], saved: [] });
});

it("saves valid invoice records privately and rejects duplicate numbers and overpayments", async () => {
  const f = await fixture();
  const payload = { kind: "invoice", number: "F-01", issuer: "Seller", customer: "Buyer", issueDate: f.today, dueDate: addDays(f.today, 30), state: "issued", taxBps: 0, notes: "", items: [{ key: "work", description: "Work", quantity: 2, unitMinor: 1000 }], payments: [] };
  const saved = await f.call(f.base, f.owner.token, { title: "Fixture invoice", payload });
  expect(saved.status).toBe(200);
  expect((await f.call(f.base, f.owner.token, { title: "Duplicate", payload: { ...payload, number: "f-01" } })).status).toBe(409);
  expect((await f.call(f.base, f.owner.token, { id: saved.data.id, version: saved.data.version, title: "Fixture invoice", payload: { ...payload, payments: [{ key: "payment", date: f.today, amountMinor: 2001, reference: "" }] } })).status).toBe(400);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
});

it("saves a private report definition and rejects unusable ranges or accounts", async () => {
  const f = await fixture();
  const payload = { kind: "spending-report", period: "last-month", filters: { from: addDays(f.today, -10), to: f.today, tag: "travel" } };
  const saved = await f.call(f.base, f.owner.token, { title: "Travel expenses", payload });
  expect(saved.status).toBe(200);
  expect((await f.call(f.base, f.owner.token)).data.records).toEqual([expect.objectContaining({ payload })]);
  expect((await f.call(f.base, f.helper.token)).data.records).toEqual([]);
  expect((await f.call(f.base, f.owner.token, { title: "Bad range", payload: { ...payload, filters: { ...payload.filters, from: "1990-01-01" } } })).status).toBe(400);
  expect((await f.call(f.base, f.owner.token, { title: "Bad account", payload: { ...payload, filters: { ...payload.filters, accountId: "missing" } } })).status).toBe(404);
});

it("issues report keys that only read one saved report and stop working after a change or revocation", async () => {
  const f = await fixture();
  const make = async (name: string, amount: number) => {
    const account = await f.call(`${f.root}/accounts`, f.owner.token, { name, kind: "checking", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 10000, openingDate: f.today });
    expect(account.status).toBe(201);
    expect((await f.call(`${f.root}/transactions`, f.owner.token, { accountId: account.data.id, spaceId: f.spaceId, date: f.today, type: "expense", amountMinor: -amount, payee: name, notes: "Do not export me", bankStatus: "posted", splits: [] })).status).toBe(201);
    return account.data.id;
  };
  const accountId = await make("In scope", 300);
  await make("Out of scope", 400);
  const payload = { kind: "spending-report", period: "month", filters: { accountId, from: f.today, to: f.today } };
  const saved = await f.call(f.base, f.owner.token, { title: "Feed fixture", payload });
  expect(saved.status).toBe(200);
  const route = `${f.base}/${saved.data.id}/read-tokens`;
  const issue = () => f.call(route, f.owner.token, { label: "Worksheet", validDays: 30 });
  expect((await f.call(route, f.helper.token)).status).toBe(404);
  const first = await issue();
  expect(first.status).toBe(201);
  const auth = first.data.token;
  const report = await f.call(first.data.path, auth);
  expect(report.data.rows).toEqual([{ Date: f.today, Merchant: "In scope", Category: "Uncategorized", Currency: "USD", AmountMinor: 300 }]);
  expect((await f.call("/api/households", auth)).status).toBe(401);
  expect((await f.call(first.data.path, f.owner.token)).status).toBe(401);
  const state = await f.call(route, f.owner.token);
  expect(JSON.stringify(state.data)).not.toContain(auth);
  expect(state.data.tokens[0].last_read_at).toBeTruthy();
  expect((await f.call(`${route}/${state.data.tokens[0].id}`, f.owner.token, undefined, "DELETE")).status).toBe(200);
  expect((await f.call(first.data.path, auth)).status).toBe(401);
  const second = await issue();
  expect((await f.call(f.base, f.owner.token, { title: "Changed", payload, id: saved.data.id, version: saved.data.version })).status).toBe(200);
  expect((await f.call(second.data.path, second.data.token)).status).toBe(401);
  const grouped = await f.call(f.base, f.owner.token, { title: "By category", payload: { ...payload, layout: "categories" }, id: saved.data.id, version: 2 });
  expect(grouped.status).toBe(200);
  const third = await issue();
  const groupedResult = (await f.call(third.data.path, third.data.token)).data;
  expect(groupedResult).toMatchObject({ layout: "categories", columns: ["Label", "Currency", "GrossMinor", "RefundMinor", "NetMinor", "Transactions"],
    rows: [{ Label: "Uncategorized", NetMinor: 300, Transactions: 1 }] });
  const direct = `${f.base}/${saved.data.id}/report-output`;
  expect((await f.call(direct, f.owner.token)).data).toMatchObject({ ...groupedResult, rowCount: 1 });
  expect((await f.call(direct, f.helper.token)).status).toBe(404);
  const csv = await f.request(`${third.data.path}?format=csv`, third.data.token);
  expect(await csv.text()).toContain("Uncategorized,USD,300,0,300,1");
});

it("limits handoff files to the named verified member, expires access, and revokes persistently when a member leaves", async () => {
  const f = await fixture();
  const form = new FormData();
  form.set("file", new Blob(["Private instructions for fixture upload."]), "instructions.txt");
  const uploaded = await f.app.request(`${f.base}/documents`, { method: "POST", headers: { authorization: `Bearer ${f.owner.token}` }, body: form });
  expect(uploaded.status).toBe(201);
  const ownFiles = (await f.call(`${f.base}/documents`, f.owner.token)).data.documents;
  expect(ownFiles).toContainEqual(expect.objectContaining({ filename: "instructions.txt" }));
  expect((await f.call(`${f.base}/documents`, f.helper.token)).data.documents).toEqual([]);
  const payload = { kind: "handoff", recipientId: f.helper.id, expires: addDays(f.today, 2), tasks: [], contacts: "Agent", instructions: "Private instructions", documentIds: ["proof"] };
  const saved = await f.call(f.base, f.owner.token, { title: "Emergency bills", payload });
  expect(saved.status).toBe(200);
  const file = `${f.base}/${saved.data.id}/document/proof`;
  const helperList = (await f.call(f.base, f.helper.token)).data;
  expect(helperList.records).toEqual([expect.objectContaining({ owned: false, documents: [{ id: "proof", filename: "receipt.txt" }] })]);
  expect((await f.call(f.base, f.other.token)).data.records).toEqual([]);
  expect((await f.request(file, f.other.token)).status).toBe(404);
  const allowed = await f.request(file, f.helper.token);
  expect(allowed.headers.get("cache-control")).toBe("no-store");
  expect(await allowed.text()).toBe(f.evidence.toString());
  expect((await f.request(`${f.root}/physical-assets/documents/proof`, f.helper.token)).status).toBe(404);
  expect((await f.call(f.base, f.helper.token, { id: saved.data.id, version: 1, title: "Attempted edit", payload: { ...payload, recipientId: "", expires: "", documentIds: [] } })).status).toBe(409);
  await db.query("UPDATE planning_workspaces SET expires_on=$1 WHERE id=$2", [addDays(f.today, -1), saved.data.id]);
  expect((await f.request(file, f.helper.token)).status).toBe(404);
  await db.query("UPDATE planning_workspaces SET expires_on=$1 WHERE id=$2", [addDays(f.today, 2), saved.data.id]);
  expect((await f.request(`${f.root}/members/${f.helper.id}`, f.owner.token, undefined, "DELETE")).status).toBe(200);
  await db.query("INSERT INTO memberships(household_id,user_id,role,created_at) VALUES($1,$2,'readonly',$3)", [f.hid, f.helper.id, new Date().toISOString()]);
  expect((await f.request(file, f.helper.token)).status).toBe(404);
  expect((await f.call(f.base, f.owner.token)).data.records[0].payload.recipientId).toBe("");
});

it("keeps policies and claim evidence private, rejects stale saves and leaves the ledger untouched", async () => {
  const f = await fixture();
  const before = await db.query("SELECT * FROM transactions ORDER BY id");
  const policy = await f.call(f.base, f.owner.token, { title: "House", payload: { kind: "policy", insurer: "Fixture insurer", policyReference: "Test", contact: "", renews: "", deductibleMinor: 10000, limitMinor: 1000000, basis: "replacement", riders: "", notes: "" } });
  const claim = { kind: "claim", policyId: policy.data.id, incidentDate: f.today, reference: "Fixture claim", status: "preparing", expenseIds: [], reimbursementIds: [], notes: "Evidence only", items: [{ assetId: "fixture-asset", name: "Camera", serial: "R1", condition: "Owned", quantity: 1, resaleMinor: 50000, replacementMinor: 70000, valuationDate: f.today, documentIds: ["proof"] }] };
  const saved = await f.call(f.base, f.owner.token, { title: "Sample claim", payload: claim });
  expect(saved.status).toBe(200);
  const revised = await f.call(f.base, f.owner.token, { id: saved.data.id, version: 1, title: "Updated claim", payload: claim });
  expect(revised.data.version).toBe(2);
  expect((await f.call(f.base, f.owner.token, { id: saved.data.id, version: 1, title: "Stale copy", payload: claim })).status).toBe(409);
  const exportPath = `${f.base}/${saved.data.id}/evidence`;
  const archive = await f.request(exportPath, f.owner.token);
  const zip = Buffer.from(await archive.arrayBuffer());
  expect(archive.headers.get("content-type")).toBe("application/zip");
  expect(zip.readUInt32LE()).toBe(0x04034b50);
  expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
  expect(zip.readUInt16LE(zip.length - 12)).toBe(3);
  let central = zip.readUInt32LE(zip.length - 6);
  const names = [];
  for (let entry = 0; entry < 3; entry += 1) {
    expect(zip.readUInt32LE(central)).toBe(0x02014b50);
    const length = zip.readUInt16LE(central + 28), local = zip.readUInt32LE(central + 42);
    const filename = zip.subarray(central + 46, central + 46 + length).toString();
    expect(zip.subarray(local + 30, local + 30 + length).toString()).toBe(filename);
    names.push(filename);
    central += 46 + length;
  }
  expect(names).toEqual(["claim-summary.txt", "evidence.json", "evidence/1-receipt.txt"]);
  expect(zip.includes(f.evidence)).toBe(true);
  expect((await f.request(exportPath, f.other.token)).status).toBe(404);
  expect((await f.call(f.base, f.other.token)).data.records).toEqual([]);
  expect(await db.query("SELECT * FROM transactions ORDER BY id")).toEqual(before);
});

it("loads account-scoped cash snapshots and uses only visible statement evidence", async () => {
  const f = await fixture();
  const account = await f.call(`${f.root}/accounts`, f.owner.token, { name: "Private checking fixture", kind: "checking", visibility: "private", spaceId: f.spaceId, openingBalanceMinor: 80000, openingDate: f.today });
  expect(account.status).toBe(201);
  const visible = await f.call(`${f.base}/snapshot?accountId=${account.data.id}`, f.owner.token);
  expect(visible.data.startingMinor).toBe(80000);
  expect((await f.call(`${f.base}/snapshot?accountId=${account.data.id}`, f.other.token)).status).toBe(404);
  const verification = await f.call(`${f.base}/verification?year=${f.today.slice(0, 4)}`, f.other.token);
  expect(verification.status).toBe(200);
  expect(JSON.stringify(verification.data)).not.toContain("Private checking fixture");
});

it("persists a payment checklist and a multi-event scenario separately with no ledger writes", async () => {
  const f = await fixture();
  const cash = (await f.call(`${f.root}/accounts`, f.owner.token, { name: "Checking fixture", kind: "checking", spaceId: f.spaceId, openingBalanceMinor: 18000, openingDate: f.today })).data.id;
  const before = await db.query("SELECT * FROM transactions ORDER BY id");
  const tasks = [{ key: "water", label: "Pay water", date: f.today, owner: "Owner", done: false, amountMinor: 3500 }];
  expect((await f.call(f.base, f.owner.token, { title: "Payday", payload: { kind: "payments", accountId: cash, days: 45, bufferMinor: 5000, essentialsMinor: 2000, useExpectedPay: false, rules: [], goal: "fees", tasks } })).status).toBe(200);
  const changes = [
    { key: "repair", label: "Repair", date: f.today, amountMinor: -25000, kind: "expense" },
    { key: "pay", label: "Expected pay", date: addDays(f.today, 5), amountMinor: 40000, kind: "income" },
  ];
  expect((await f.call(f.base, f.owner.token, { title: "Scenario", payload: { kind: "scenario", accountId: cash, days: 60, includeExpectedIncome: true, changes, tasks: [] } })).status).toBe(200);
  const list = (await f.call(f.base, f.owner.token)).data.records;
  expect(list.find((record: { title: string }) => record.title === "Payday").payload.tasks).toEqual(tasks);
  expect(list.find((record: { title: string }) => record.title === "Scenario").payload.changes).toEqual(changes);
  expect(await db.query("SELECT * FROM transactions ORDER BY id")).toEqual(before);
});

it("previews and applies estimates only in the selected account and preserves confirmed categories", async () => {
  const f = await fixture();
  const owner = f.owner.token;
  const createAccount = (name: string) => f.call(`${f.root}/accounts`, owner, { name, kind: "checking", spaceId: f.spaceId });
  const checking = await createAccount("Categorization checking");
  const other = await createAccount("Other account");
  expect(checking.status).toBe(201);
  expect(other.status).toBe(201);
  const groceries = (await f.call(`${f.root}/dashboard`, owner)).data.buckets.find((b: { name: string }) => b.name === "Groceries").id;
  const post = (accountId: string, payee: string, options = {}) => f.call(`${f.root}/transactions`, owner, {
    accountId, payee, date: f.today, amountMinor: -500, bankStatus: "posted", type: "expense", splits: [], ...options,
  });
  const purchase = await post(checking.data.id, "TST*RIVER CAFE");
  const unknown = await post(checking.data.id, "Order ID XF9D");
  const pets = await post(checking.data.id, "Petco");
  const separate = await post(other.data.id, "Publix");
  const confirmed = await post(checking.data.id, "Taco Bell", { reviewStatus: "reviewed", splits: [{ bucketId: groceries, role: "expense", amountMinor: 500 }] });
  for (const row of [purchase, unknown, pets, separate, confirmed]) expect(row.status).toBe(201);

  const options = { accountId: checking.data.id, includeManual: true, revisit: false };
  const endpoint = `${f.root}/transactions/categorization`;
  const first = await f.call(endpoint, owner, options);
  expect(first).toMatchObject({ status: 200, data: { proposed: 1, remaining: 2, newCategories: [] } });
  const preview = await f.call(endpoint, owner, { ...options, suggestCategories: true });
  expect(preview).toMatchObject({ status: 200, data: { proposed: 2, applied: 0, remaining: 1,
    samples: expect.arrayContaining([{ id: purchase.data.id, basis: "merchant" }, { id: pets.data.id, bucketId: "suggested:pets" }].map(part => expect.objectContaining(part))),
    newCategories: [{ id: "suggested:pets", name: "Pets" }],
  } });
  const filter = (accountId: string) => f.call(`${f.root}/transactions?bucketId=uncategorized&accountId=${accountId}`, owner);
  expect((await filter(checking.data.id)).data.total).toBe(3);
  const petsCategory = () => db.query("SELECT id FROM buckets WHERE space_id=$1 AND name='Pets'", [f.spaceId]);
  expect(await petsCategory()).toHaveLength(0);
  const applied = await f.call(endpoint, owner, { ...options, suggestCategories: true, confirm: preview.data.token });
  expect(applied).toMatchObject({ status: 200, data: { applied: 2, remaining: 1 } });
  const created = await petsCategory();
  expect(created).toHaveLength(1);
  const petRow = (await f.call(`${f.root}/transactions?ids=${pets.data.id}`, owner)).data.transactions[0];
  expect(petRow.splits[0].bucketId).toBe(created[0].id);
  expect((await filter(checking.data.id)).data.transactions).toEqual([expect.objectContaining({ id: unknown.data.id })]);
  expect((await filter(other.data.id)).data.transactions).toEqual([expect.objectContaining({ id: separate.data.id })]);
  const saved = (await f.call(`${f.root}/transactions?ids=${purchase.data.id},${confirmed.data.id}`, owner)).data.transactions;
  expect(saved).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: purchase.data.id, reviewStatus: "needs_review", tags: ["category-estimate"] }),
    expect.objectContaining({ id: confirmed.data.id, reviewStatus: "reviewed", splits: [expect.objectContaining({ bucketId: groceries })] }),
  ]));
});

it("binds settled investment cash previews to one account and rejects simulated activity and repeated IDs",async()=>{
  const f=await fixture(),owner=f.owner.token;
  const account=async(name:string)=>(await f.call(f.root+"/accounts",owner,{name,kind:"checking",spaceId:f.spaceId,currency:"USD"})).data.id;
  const cash=await account("Cash"), other=await account("Other");
  const header="Date,Activity ID,Type,Payee,Amount,Currency,Mode,Status\n";
  const line=f.today+",ref-1,dividend,Example,12.34,USD,real,settled";
  const preview=(rows:string)=>f.call(f.root+"/import/preview",owner,{spaceId:f.spaceId,accountId:cash,profile:"market-cash",format:"csv",text:header+rows});
  for(const invalid of [line.replace("real","paper"),line.replace("dividend","buy"),line.replace("settled","pending"),line+"\n"+line])
    expect((await preview(invalid)).status).toBe(400);
  const draft=await preview(line);
  expect(draft.status).toBe(200);
  expect(draft.data.groups[0].amountMinor).toBe(1234);
  const commit=(accountId:string)=>f.call(f.root+"/import/"+draft.data.batchId+"/commit",owner,{accountId,rowNumbers:[2]});
  expect((await commit(other)).status).toBe(400);
  expect((await commit(cash)).data.created).toBe(1);
  expect((await preview(line)).data.groups[0].duplicate).toBe(true);
});
