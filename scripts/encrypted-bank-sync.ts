import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { stdin, stdout } from "node:process";
import { claimSimplefin, fetchSimplefin, simplefinTransactions } from "../apps/api/src/providers/simplefin.js";
import { ledgerAccounts, readPrivateLedger } from "../apps/web/src/private-ledger.js";
import { openLedger } from "../apps/web/src/vault-crypto.js";
import { bankPayee, encryptedBankDevice, refreshEncryptedBank, type BankDeviceConfig, type BankRule } from "./encrypted-bank-engine.js";

type Profile={origin:string;token:string;recovery:string;bank:string;bankKind:"setup"|"access";rules:string};
const directory=dirname(fileURLToPath(import.meta.url)),root=dirname(directory);
const taskName="Budget HQ Pro Encrypted Bank Sync";

// PowerShell 7 can pass its own module search path to Windows PowerShell 5.1.
// Use the inbox modules for DPAPI and Task Scheduler in both interactive and unattended flows.
function windowsPowerShell() {
  const root=process.env.SystemRoot;
  if(!root)throw new Error("Windows PowerShell is unavailable.");
  const folder=join(root,"System32","WindowsPowerShell","v1.0");
  const env={...process.env};
  for(const k of Object.keys(env))if(k.toLowerCase()==="psmodulepath")delete env[k];
  env.PSModulePath=join(folder,"Modules");
  return {executable:join(folder,"powershell.exe"),env};
}

function powershell(command:string,value:string) {
  const utf8="[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ";
  const {executable,env}=windowsPowerShell();
  const result=spawnSync(executable,["-NoProfile","-NonInteractive","-WindowStyle","Hidden","-Command",utf8+command],
    {env,input:value,encoding:"utf8",windowsHide:true,timeout:30_000,maxBuffer:200_000});
  if(result.status!==0) throw new Error("Windows could not access this user's encrypted profile or scheduled task.");
  return result.stdout.trim();
}

const dpapiOpen=String.raw`
  $ErrorActionPreference = 'Stop'
  $data = [Console]::In.ReadToEnd() | ConvertFrom-Json
  function Reveal($value) {
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR(($value | ConvertTo-SecureString))
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  }
  @{token=(Reveal $data.token);recoveryKey=(Reveal $data.recovery);access=(Reveal $data.bank);rules=(Reveal $data.rules)} |
    ConvertTo-Json -Compress
`;

function protect(value:string) {
  return powershell("$ErrorActionPreference='Stop'; ConvertTo-SecureString ([Console]::In.ReadToEnd() | ConvertFrom-Json) -AsPlainText -Force | ConvertFrom-SecureString",
    JSON.stringify(value));
}

function saveProfile(path:string,profile:Profile) {
  const temporary=`${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary,JSON.stringify(profile),{flag:"wx"});
  renameSync(temporary,path);
}

async function profile(path:string) {
  const sealed=JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/,"")) as Profile;
  const raw=JSON.parse(powershell(dpapiOpen,JSON.stringify(sealed))) as Omit<BankDeviceConfig,"rules">&{rules:string};
  const values:BankDeviceConfig={...raw,rules:JSON.parse(raw.rules) as BankRule[]};
  const client=encryptedBankDevice(sealed.origin,values.token);
  const snapshot=await client.read();
  const ledger=readPrivateLedger(await openLedger(snapshot.envelope,snapshot.envelope.owner,snapshot.envelope.space,values.recoveryKey));
  if(sealed.bankKind==="setup") {
    values.access=await claimSimplefin(values.access);
    sealed.bank=protect(values.access);
    sealed.bankKind="access";
    saveProfile(path,sealed);
  }
  return {sealed,values,ledger};
}

const scheduler=String.raw`
  $ErrorActionPreference='Stop'
  $data=[Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($data.remove) {
    if (Get-ScheduledTask -TaskName $data.name -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $data.name -Confirm:$false
    }
  } else {
    $action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $data.arguments -WorkingDirectory $data.root
    $trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 30)
    $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    Register-ScheduledTask -TaskName $data.name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  }
`;

async function run() {
  if(process.platform!=="win32"||!process.env.LOCALAPPDATA) throw new Error("Run this helper under your Windows user account.");
  const profilePath=join(process.env.LOCALAPPDATA,"BudgetHQPro","EncryptedBankSync","profile.json");
  const command=process.argv[2]??"help";
  if(command==="help") {
    console.log("Encrypted bank sync commands: self-test, configure, renew, list, authorize, clear-rules, once, schedule, unschedule");
    return;
  }
  if(command==="self-test") {
    const sample=crypto.randomUUID();
    const protectedSample=protect(sample);
    const data=JSON.parse(powershell(dpapiOpen,JSON.stringify({
      token:protectedSample,recovery:protectedSample,bank:protectedSample,rules:protect("[]")
    })));
    if(data.token!==sample || data.recoveryKey!==sample || data.access!==sample || data.rules!=="[]")
      throw new Error("The encrypted device self-test failed.");
    console.log("Windows profile protection passed. No profile was changed and no bank connection was used.");
    return;
  }
  if(command==="configure"||command==="renew") {
    const {executable,env}=windowsPowerShell();
    const result=spawnSync(executable,["-NoProfile","-File",join(directory,"encrypted-bank-profile.ps1"),
      "-ProfilePath",profilePath,"-Mode",command==="renew"?"Renew":"Configure"],{env,stdio:"inherit",windowsHide:true});
    if(result.status!==0) throw new Error("The encrypted profile could not be saved.");
    console.log("Encrypted profile saved for this Windows user.");
    return;
  }
  if(command==="unschedule") {
    powershell(scheduler,JSON.stringify({name:taskName,remove:true}));
    console.log("Scheduled refresh removed.");
    return;
  }
  if(!["list","authorize","clear-rules","once","schedule"].includes(command)) throw new Error("Use the help command to see available actions.");
  const {sealed,values,ledger}=await profile(profilePath);
  if(command==="once") {
    const result=await refreshEncryptedBank(sealed.origin,values);
    console.log(`Encrypted refresh added ${result.posted} transactions. Held ${result.held} for review. Provider warnings: ${result.warnings}.`);
    return;
  }
  if(command==="schedule") {
    if(!values.rules.length) throw new Error("Authorize an account and payee before scheduling refresh.");
    const argumentsString=`-NoProfile -NonInteractive -WindowStyle Hidden -File "${join(directory,"run-encrypted-bank-sync.ps1")}" -Node "${process.execPath}" -Root "${root}"`;
    powershell(scheduler,JSON.stringify({name:taskName,root,arguments:argumentsString}));
    console.log("Hourly refresh is scheduled while this Windows user is signed in.");
    return;
  }
  if(command==="clear-rules") {
    saveProfile(profilePath,{...sealed,rules:protect("[]")});
    console.log("Saved posting authorizations cleared.");
    return;
  }
  const end=Math.floor(Date.now()/1000)+1;
  const result=await fetchSimplefin(values.access,end-14*86400,end);
  const destinations=ledgerAccounts(ledger);
  if(command==="list") {
    console.table(destinations.map(({id,name,currency})=>({id,name,currency})));
    for(const account of result.accounts) {
      console.log(`Bank account ${account.name} (${account.currency}): ${account.id}`);
      const payees=simplefinTransactions(account).map(row=>`${row.amountMinor>0?"inflow":"outflow"}: ${bankPayee(row.payee)}`);
      console.log([...new Set(payees)].join("\n"));
    }
    return;
  }
  const input=createInterface({input:stdin,output:stdout});
  try {
    const externalAccountId=(await input.question("SimpleFIN account ID: ")).trim();
    const ledgerAccountId=(await input.question("Encrypted budget account ID: ")).trim();
    const payee=bankPayee(await input.question("Exact payee shown in list: "));
    const direction=(await input.question("Direction (inflow or outflow): ")).trim();
    const source=result.accounts.find(account=>account.id===externalAccountId);
    const destination=destinations.find(account=>account.id===ledgerAccountId);
    if(!source||!destination||source.currency!==destination.currency||
      (direction!=="inflow"&&direction!=="outflow")||
      !simplefinTransactions(source).some(row=>bankPayee(row.payee)===payee&&row.amountMinor!==0&&(row.amountMinor>0?"inflow":"outflow")===direction)) {
      throw new Error("Choose matching accounts and a posted payee and direction shown by list.");
    }
    if((await input.question("Authorize future ordinary transactions that match these details? Type YES: ")).trim()!=="YES") return;
    const remaining=values.rules.filter(rule=>rule.externalAccountId!==externalAccountId||rule.payee!==payee||rule.direction!==direction);
    const startsAfter=new Date().toISOString().slice(0,10);
    saveProfile(profilePath,{...sealed,rules:protect(JSON.stringify([...remaining,{externalAccountId,ledgerAccountId,payee,direction,startsAfter}]))});
    console.log("Posting authorization saved on this device.");
  } finally {input.close();}
}

run().catch((error:unknown)=>{
  // Provider errors may include URLs or bank data. Print only the helper's own messages.
  const safe=error instanceof Error&&error.constructor===Error&&!/https?:|ENOENT|EPERM/.test(error.message);
  console.error(safe?error.message:"Encrypted bank sync could not finish. Check the local profile and provider connection.");
  process.exitCode=1;
});
