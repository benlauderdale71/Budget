// Local-only browser gate: disposable demo data, installed CI Chrome, no live providers.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const work=await mkdtemp(join(tmpdir(),"bhq-smoke-"));
const origin="http://127.0.0.1:18291";
const api=spawn(process.execPath,["--import","tsx","apps/api/src/server.ts"],{
  env:{PATH:process.env.PATH,HOME:process.env.HOME,NODE_ENV:"test",PORT:"18291",HOST:"127.0.0.1",
    BUDGETCENTS_DATA:join(work,"db"),BUDGETCENTS_WEB:resolve("apps/web/dist"),DEMO_LOGIN:"true",SEED_DEMO:"true"},
  stdio:["ignore","pipe","pipe"]
});
let browser,ws,apiLog="";
api.stdout.on("data",d=>apiLog+=String(d));api.stderr.on("data",d=>apiLog+=String(d));
async function until(action,label,limit=20000){
  const end=Date.now()+limit;let err;
  while(Date.now()<end){try {const result=await action();if(result)return result;}catch(e){err=e;}await sleep(150);}
  throw new Error("Timeout: "+label+(err?" ("+err.message+")":""));
}
try {
  await until(async()=>{const r=await fetch(origin+"/api/health");return r.ok&&(await r.json()).demoLogin;},"disposable API started",45000);
  const chrome=process.env.BHQ_CHROME||"google-chrome";
  browser=spawn(chrome,["--headless=new","--no-sandbox","--disable-dev-shm-usage","--disable-background-networking","--no-first-run","--remote-debugging-port=0","--user-data-dir="+join(work,"chrome"),"about:blank"],{stdio:"ignore"});
  browser.on("error",e=>console.error("Chrome launch:",e.message));
  const port=await until(async()=>Number((await readFile(join(work,"chrome","DevToolsActivePort"),"utf8")).split("\n")[0]),"Chrome debugging port");
  const page=await until(async()=>(await (await fetch("http://127.0.0.1:"+port+"/json/list")).json()).find(t=>t.type==="page"),"Chrome page");
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok,fail)=>{ws.addEventListener("open",ok,{once:true});ws.addEventListener("error",fail,{once:true});});
  let sequence=0;const pending=new Map();const exceptions=[];
  ws.addEventListener("message",event=>{
    const message=JSON.parse(String(event.data));
    if(message.method==="Runtime.exceptionThrown")exceptions.push(message.params?.exceptionDetails?.text??"Browser exception");
    if(!message.id)return;const item=pending.get(message.id);if(!item)return;pending.delete(message.id);clearTimeout(item.timer);
    if(message.error)item.reject(new Error(message.error.message));else item.resolve(message.result);
  });
  function cdp(method,params={}){
    return new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{pending.delete(id);reject(new Error("CDP timeout: "+method));},10000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});
  }
  async function evaluate(expression){
    const out=await cdp("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    if(out.exceptionDetails)throw new Error(out.exceptionDetails.exception?.description??out.exceptionDetails.text);
    return out.result.value;
  }
  async function selectDashboard(full) {
    const target = full ? ".dashboard-row" : ".overview-grid";
    const button = full ? ".home-switch button:last-child" : ".home-switch button:first-child";
    await until(()=>evaluate(`(() => {
      if (document.querySelector(${JSON.stringify(target)})) return true;
      document.querySelector(${JSON.stringify(button)})?.click();
      return false;
    })()`),full ? "custom layout" : "overview");
  }
  async function waitPage(path,expression){
    await cdp("Page.navigate",{url:origin+path});
    await until(()=>evaluate(`location.pathname===${JSON.stringify(path)} && document.readyState==="complete" && (${expression})`),path+" loaded");
  }
  await cdp("Runtime.enable");await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride",{width:1366,height:900,deviceScaleFactor:1,mobile:false});
  await waitPage("/login",'document.querySelector(".auth-panel") && [...document.querySelectorAll("button")].some(b=>b.textContent.includes("Open the sample household"))');
  await evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent==="Join a household").click()');
  await until(()=>evaluate('document.body.innerText.includes("Ask your household owner for an invitation")'),"join instructions");
  assert.equal(await evaluate('Boolean(document.querySelector("input[name=currency]"))'),false);
  await evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent.includes("Open the sample household")).click()');
  await until(()=>evaluate('Boolean(document.querySelector(".shell .sidebar"))'),"authenticated demo shell");
  await until(()=>evaluate('!!document.querySelector(".overview-grid")'),"overview");
  await selectDashboard(true);
  await selectDashboard(false);
  await evaluate('document.getElementById("tool-filter").focus()');
  await cdp("Input.insertText",{text:"monthly budget"});
  await until(()=>evaluate(`document.querySelectorAll('nav[aria-label="Primary"] a').length<10 && document.querySelector('nav[aria-label="Primary"] a[href="/monthly-budget"]')!==null`),"sidebar tool search");
  console.log("Authenticated demo and sidebar tool search passed.");
  if (process.argv.includes("--all-routes")) {
    const source=await readFile(resolve("apps/web/src/suite-navigation.ts"),"utf8");
    const paths=[...new Set(Array.from(source.split("export const mobileTabs")[0].matchAll(/\["(\/[^"]*)",/g),match=>match[1]))]
      .filter(path=>path!=="/stocks-crypto/");
    await waitPage("/more",'!!document.querySelector(".directory")');
    const links = await evaluate('[...document.querySelectorAll(".directory a")].map(a=>a.getAttribute("href"))');
    for(const path of [...paths,"/stocks-crypto/"]) assert.ok(links.includes(path),"Missing tool "+path);
    await waitPage("/",'!!document.querySelector(".overview-grid")');
    assert.ok(paths.length>=63,"Navigation coverage unexpectedly decreased");
    await until(()=>evaluate('Object.keys(localStorage).filter(k=>k.startsWith("budgetcents.cache.")).some(k=>{const v=JSON.parse(localStorage.getItem(k));return v.dashboard.version===1 && v.dashboard.data.length>0})'),"encrypted dashboard persisted");
    await cdp("Network.enable");
    await cdp("Network.setBlockedURLs",{urls:["*/dashboard*"]});
    try {
      await waitPage("/",'document.body.innerText.includes("These figures are not the current ledger")');
    } finally { await cdp("Network.setBlockedURLs",{urls:[]}); }
    await evaluate('[...document.querySelectorAll("button")].find(b=>b.textContent==="Try again").click()');
    await until(()=>evaluate('!document.body.innerText.includes("These figures are not the current ledger") && !!document.querySelector("main h1")'),"live dashboard restored");
    console.log("Scoped dashboard recovered from encrypted storage and reconnected.");
    const issues=[];
    for(const mobile of [false,true]){
      await cdp("Emulation.setDeviceMetricsOverride",{width:mobile?390:1366,height:mobile?844:900,deviceScaleFactor:1,mobile});
      for(const path of paths){
        try {
          await waitPage(path,'Boolean(document.querySelector("main h1"))');
          await sleep(150);
          assert.equal(await evaluate('Boolean(document.querySelector(".auth-panel"))'),false,"unexpected sign-out");
          assert.equal(await evaluate('document.documentElement.scrollWidth<=window.innerWidth+2'),true,"page overflow");
        } catch(error) { issues.push({path,mobile,error:error.message}); }
      }
      console.log(mobile?"Mobile":"Desktop",paths.length,"routes checked.");
    }
    assert.deepEqual(issues,[],"Route failures: "+JSON.stringify(issues));
    await cdp("Emulation.setDeviceMetricsOverride",{width:1366,height:900,deviceScaleFactor:1,mobile:false});
  }
  for(const path of ["/","/activity","/accounts","/monthly-budget","/providers","/reports","/more","/wallet-balances","/physical-assets","/import","/investments"]){
    await waitPage(path,'Boolean(document.querySelector("main .page h1") || document.querySelector("main h1"))');
    assert.equal(await evaluate('Boolean(document.querySelector(".auth-panel"))'),false,"unexpected sign-out on "+path);
    console.log("Authenticated desktop:",path);
  }
  await cdp("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await waitPage("/monthly-budget",'Boolean(document.querySelector(".finance-workspace"))');
  assert.equal(await evaluate('document.documentElement.scrollWidth<=window.innerWidth+2'),true,"mobile monthly budget has horizontal page overflow");
  assert.equal(await evaluate('Boolean(document.querySelector(".finance-week-picker"))'),true);
  for(const path of ["/wallet-balances","/providers","/physical-assets","/import","/investments"]) {
    await waitPage(path,'Boolean(document.querySelector("main h1"))');
    assert.equal(await evaluate('document.documentElement.scrollWidth<=window.innerWidth+2'),true,"mobile overflow on "+path);
    console.log("Authenticated mobile:",path);
  }
  await waitPage("/more",'Boolean(document.querySelector("main h1"))');
  assert.equal(await evaluate('Boolean(document.querySelector(".tool-search"))'),true);
  await waitPage("/",'!!document.querySelector(".overview-grid")');
  await evaluate('document.querySelector("#dashboard-customize").click()');
  await until(()=>evaluate('!!document.querySelector("#dash-hide-worth")'),"layout editor");
  await evaluate('document.querySelector("#dash-hide-worth").click()');
  await until(()=>evaluate('document.querySelector("#dash-restore-worth")?.getAttribute("aria-disabled")==="false"'),"saved hidden card");
  await evaluate('document.querySelector(".dialog button").click()');
  await selectDashboard(false);
  await waitPage("/",'!!document.querySelector(".overview-grid")');
  assert.equal(await evaluate('!!document.querySelector("[data-card-id=worth]")'),false,"hidden card reappeared");
  console.log("Mobile layout preference and hidden card survived reload.");
  assert.deepEqual(exceptions,[],"uncaught browser errors");
  console.log("Isolated browser quality smoke passed: login, join, demo, navigation search, eleven desktop routes and seven mobile routes.");
} catch(error) {
  console.error(apiLog.slice(-3000));throw error;
} finally {
  ws?.close();browser?.kill();api.kill();await sleep(300);await rm(work,{recursive:true,force:true}).catch(()=>{});
}
