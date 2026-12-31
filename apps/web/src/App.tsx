import { lazy, Suspense, useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { mobileTabs, everydayLinks, findTools } from "./suite-navigation.js";
import { SuiteIcon } from "./SuiteIcon.js";
import { api, discardQueuedEdit, downloadBlob, flushQueue, queuedEdits } from "./api.js";
import { isDeviceSuite, openDeviceMarkets } from "./device-suite.js";
import { encryptedHomeKey, scoped, useAccess, useSession } from "./session.js";
import { DevMail, ResetPassword, VerifyEmail } from "./pages/AccountAccess.js";
import { Auth } from "./pages/Auth.js";
import { AndroidSignIn } from "./pages/AndroidSignIn.js";
import { Invite } from "./pages/Invite.js";
import { Setup } from "./pages/Setup.js";
import { Alerts } from "./pages/Alerts.js";
import { Home } from "./pages/Home.js";
import { Plan } from "./pages/Plan.js";
import { MonthlyBudget } from "./pages/MonthlyBudget.js";
import { Activity } from "./pages/Activity.js";
import { Accounts } from "./pages/Accounts.js";
import { Bills, Debts, Forecast, Goals } from "./pages/Planning.js";
import { BillImport } from "./pages/BillImport.js";
import { PhysicalAssets } from "./pages/PhysicalAssets.js";
import { StatementCoverage } from "./pages/StatementCoverage.js";
import { CatchUp } from "./pages/CatchUp.js";
import { SpendingReport } from "./pages/SpendingReport.js";
import { CalendarPage, Paychecks } from "./pages/Paychecks.js";
import { Receipts } from "./pages/Receipts.js";
import { Investments, Reports, Retirement, Wealth } from "./pages/Wealth.js";
import { Assistant, Cases, Checklists, Credit, HelpCenter, Household, ImportPage, Learn, More, Providers, Rules, Settings } from "./pages/Tools.js";
import { AccountDeletion, PrivacyPolicy } from "./pages/Legal.js";
import { Loading, useLoad } from "./ui.js";

const FinancialCalculators = lazy(() => import("./pages/FinancialCalculators.js").then((module) => ({ default: module.FinancialCalculators })));
const PaycheckPaymentPlanner = lazy(() => import("./pages/HouseholdPlanning.js").then((module) => ({ default: module.PaycheckPaymentPlanner })));
const HouseholdScenarioPlanner = lazy(() => import("./pages/HouseholdPlanning.js").then((module) => ({ default: module.HouseholdScenarioPlanner })));
const DataVerification = lazy(() => import("./pages/DataVerification.js").then((module) => ({ default: module.DataVerification })));
const InsuranceWorkspace = lazy(() => import("./pages/InsuranceWorkspace.js").then((module) => ({ default: module.InsuranceWorkspace })));
const FinancialHandoff = lazy(() => import("./pages/FinancialHandoff.js").then((module) => ({ default: module.FinancialHandoff })));
const AdvisorWorkspace = lazy(() => import("./pages/AdvisorWorkspace.js").then((module) => ({ default: module.AdvisorWorkspace })));
const ExpectedRefunds = lazy(() => import("./pages/FinanceTrackers.js").then((module) => ({ default: module.ExpectedRefunds })));
const MileageTracker = lazy(() => import("./pages/FinanceTrackers.js").then((module) => ({ default: module.MileageTracker })));
const PrivateInvestmentCommitments = lazy(() => import("./pages/InvestmentPlanning.js").then((module) => ({ default: module.PrivateInvestmentCommitments })));
const EmployeeEquity = lazy(() => import("./pages/InvestmentPlanning.js").then((module) => ({ default: module.EmployeeEquity })));
const GroupExpenses = lazy(() => import("./pages/GroupExpenses.js").then((module) => ({ default: module.GroupExpenses })));
const Invoices = lazy(() => import("./pages/Invoices.js").then((module) => ({ default: module.Invoices })));
const Rentals = lazy(() => import("./pages/Rentals.js").then((module) => ({ default: module.Rentals })));
const TaxWorksheet = lazy(() => import("./pages/TaxWorksheet.js").then((module) => ({ default: module.TaxWorksheet })));
const StatementMatching = lazy(() => import("./pages/StatementMatching.js").then((module) => ({ default: module.StatementMatching })));
const LongRangePlan = lazy(() => import("./pages/LongRangePlan.js").then((module) => ({ default: module.LongRangePlan })));
const CurrencyReport = lazy(() => import("./pages/CurrencyReport.js").then((module) => ({ default: module.CurrencyReport })));
const BrokerageImport = lazy(() => import("./pages/BrokerageImport.js").then((module) => ({ default: module.BrokerageImport })));
const WalletBalances = lazy(() => import("./pages/WalletBalances.js").then((module) => ({ default: module.WalletBalances })));
const FundReview = lazy(() => import("./pages/FundReview.js").then((module) => ({ default: module.FundReview })));
const InvestmentPerformance = lazy(() => import("./pages/InvestmentPerformance.js").then((module) => ({ default: module.InvestmentPerformance })));
const ServiceReply = lazy(() => import("./pages/ServiceReply.js").then((module) => ({ default: module.ServiceReply })));
const LegalDocuments = lazy(() => import("./pages/LegalDocuments.js").then((module) => ({ default: module.LegalDocuments })));
const BankPayments = lazy(() => import("./pages/BankPayments.js").then((module) => ({ default: module.BankPayments })));
const EncryptedVault = lazy(() => import("./pages/EncryptedVault.js").then((module) => ({ default: module.EncryptedVault })));
const CreditReviews = lazy(() => import("./pages/CreditReviews.js").then((module) => ({ default: module.CreditReviews })));
const CardAuthorizationReview = lazy(() => import("./pages/CardAuthorizationReview.js").then((module) => ({ default: module.CardAuthorizationReview })));

interface InstallPrompt extends Event {
  prompt: () => Promise<void>;
}

const ROLE_LABEL: Record<string, string> = {
  readonly: "Read-only",
  coach: "Coach",
  planner: "Planner",
  accountant: "Accountant",
};

function Shell({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const access = useAccess();
  const navigate = useNavigate();
  const [accountOpen,setAccountOpen]=useState(false);
  const [toolQuery,setToolQuery]=useState("");
  const [updateReady, setUpdateReady] = useState(false);
  const [install, setInstall] = useState<InstallPrompt | null>(null);
  const [standalone, setStandalone] = useState(false);
  useEffect(() => {
    const onUpdate = () => setUpdateReady(true);
    const onInstall = (event: Event) => {
      event.preventDefault();
      setInstall(event as InstallPrompt);
    };
    const onInstalled = () => { setInstall(null); setStandalone(true); };
    const display = window.matchMedia("(display-mode: standalone)");
    setStandalone(display.matches);
    window.addEventListener("budgetcents-update", onUpdate);
    window.addEventListener("beforeinstallprompt", onInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("budgetcents-update", onUpdate);
      window.removeEventListener("beforeinstallprompt", onInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);
  const [marketError,setMarketError]=useState("");
  useEffect(()=>{
    if(!isDeviceSuite())return;
    let opening=false;
    function marketClick(event:MouseEvent) {
      const link=event.target instanceof Element?event.target.closest("a[href]"):null;
      if(!(link instanceof HTMLAnchorElement))return;
      const url=new URL(link.href);
      if(url.origin!==location.origin || !/^\/stocks-crypto(?:\/|$)/.test(url.pathname))return;
      event.preventDefault();event.stopPropagation();
      if(opening)return;
      opening=true;setMarketError("");
      void api("/api/auth/market-session",{method:"POST"},{queue:false})
        .then(()=>openDeviceMarkets(url.pathname+url.search+url.hash))
        .catch(()=>setMarketError("Stocks & Crypto could not connect. Try opening Markets again."))
        .finally(()=>{opening=false;});
    }
    document.addEventListener("click",marketClick,true);
    return ()=>document.removeEventListener("click",marketClick,true);
  },[]);
  if (!session.ready) return <p className="state">Opening Budget HQ PRO…</p>;
  if (!session.user || !session.householdId) return <Navigate to="/login" replace />;
  const household = session.households.find((item) => item.id === session.householdId);
  const searching = Boolean(toolQuery.trim());
  const matchingTools = searching ? findTools(toolQuery) : [];
  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <aside className="sidebar">
        <div className="wordmark">Budget <i>HQ</i> PRO</div>
        <label htmlFor="tool-filter" className="sr">Find a tool</label><input id="tool-filter" className="tool-search" type="search" placeholder="Search all tools" value={toolQuery} onChange={e=>setToolQuery(e.target.value)}/>
        <nav aria-label="Primary">
          {!searching && everydayLinks.map(([to,label,icon]) =>
            <NavLink key={to} className="nav-link" to={to} end={to==="/"}><SuiteIcon name={icon}/>{label}</NavLink>)}
          {searching&&!matchingTools.length&&<p role="status" className="muted">No matching tools. Try another search.</p>}
          {matchingTools.map(group=><div key={group.name}><div className="nav-group">{group.name}</div>
            {group.tools.map(([to,label])=><NavLink className="nav-link" key={to} to={to} end={to==="/"} reloadDocument={to==="/stocks-crypto/"} onClick={()=>setToolQuery("")}>{label}</NavLink>)}</div>)}
          <NavLink className="nav-link" to="/more" onClick={()=>setToolQuery("")}><SuiteIcon name="All tools"/>All tools</NavLink>
          {!searching && <NavLink className="nav-link" to="/settings"><SuiteIcon name="Settings"/>Settings</NavLink>}
        </nav>
      </aside>
      <div className="main">
        <header className="mobile-mast">
          <NavLink to="/" className="mobile-brand" aria-label="Budget HQ Pro home"><img src="/icon-192.png" width="36" height="36" alt=""/><span><b>Budget HQ Pro</b><small>{household?.name}</small></span></NavLink>
          <button type="button" className="mobile-account" aria-expanded={accountOpen} aria-controls="budget-account-controls" aria-label="Account and search" onClick={()=>setAccountOpen(!accountOpen)}><SuiteIcon name="Account"/></button>
        </header>
        <header id="budget-account-controls" className={`topbar ${accountOpen?"mobile-open":""}`}>
          <form className="row" role="search" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            setAccountOpen(false);
            navigate(`/activity?q=${encodeURIComponent(String(data.get("q") ?? ""))}`);
          }}>
            <label className="sr" htmlFor="search">Search transactions</label>
            <input id="search" className="search" name="q" placeholder="Search payee or note" />
            <button className="btn-secondary" type="submit">Search</button>
          </form>
          <div className="topbar-controls">
            <label className="sr" htmlFor="household">Household</label>
            <select id="household" value={session.householdId} onChange={(event) => session.chooseHousehold(event.target.value)}>
              {session.households.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            <button className="btn-secondary" onClick={() => session.patchMe({ privacyMode: !session.user?.privacyMode })}>
              {session.user.privacyMode ? "Show amounts" : "Hide amounts"}
            </button>
            <button className="btn-quiet" onClick={() => session.signOut()}>Sign out</button>
          </div>
        </header>
        <main id="main" className="content" tabIndex={-1}>
          {household && Number(household.is_demo) === 1 ? <div className="banner demo">Sample household. The people, balances, and prices are fictional and stay separate from a household you create.</div> : null}
          {access.readOnly ? <div className="banner" role="status">{ROLE_LABEL[access.role] ?? "Read-only"} access can view shared accounts and the plan. Private accounts stay with their owner. {access.canReview ? "You can comment and mark a shared transaction for review. That does not change the amount, category, or balance." : "You can comment on a shared transaction. A comment does not change the amount, category, or balance."} Saving, importing, and deleting stay with an owner, admin, editor, or contributor.</div> : null}
          {session.incoming ? <div className="banner" role="status">{session.incoming} <button className="btn-secondary" type="button" onClick={() => session.acceptIncoming()}>Reload</button></div> : null}
          {session.offline ? <div className="banner bad" role="status">This browser is offline. A waiting transaction or assignment is not saved until the server accepts it. Figures from the last open session are not the current ledger.{session.queued ? ` ${session.queued} waiting.` : ""}</div> : null}
          {session.syncError ? <div className="banner bad" role="alert">{session.syncError} Your waiting edit has been retained.</div> : null}
          {session.queued>0&&<OutboxReview/>}
          {updateReady ? <div className="banner" role="status">A new version is ready. Unsent transactions stay on this device. <button className="btn-secondary" type="button" onClick={() => {
            sessionStorage.setItem("budgetcents.reload", "1");
            navigator.serviceWorker.getRegistration().then((registration) => registration?.waiting?.postMessage("skip-waiting"));
          }}>Reload to update</button></div> : null}
          {!isDeviceSuite() && !standalone && install ? <div className="banner" role="status">Install Budget HQ PRO on this device. It opens in its own window. The installed copy still needs a completed online load before it can start offline. <button className="btn-secondary" type="button" onClick={() => { void install.prompt(); setInstall(null); }}>Install</button></div> : null}
          {marketError && <p className="banner bad" role="alert">{marketError}</p>}
          {children}
        </main>
      </div>
      <nav className="tabbar" aria-label="Mobile">
        {mobileTabs.map(([to,label])=><NavLink key={to} to={to} end={to==="/"}><SuiteIcon name={label}/><span>{label}</span></NavLink>)}
      </nav>
    </div>
  );
}

function BudgetHome() {
  const session=useSession(),location=useLocation();
  if(!session.user?.id||new URLSearchParams(location.search).get("standard")==="1") return <Home/>;
  return <PrimaryBudgetHome key={`${session.user.id}:${session.householdId}:${session.spaceId??""}`} viewer={session.user.id}/>;
}

function PrimaryBudgetHome({viewer}:{viewer:string}) {
  const s=useSession();
  const endpoint=scoped(s.householdId,"/encrypted-vault/shared-ledger/primary",s.spaceId);
  const state=useLoad(()=>s.offline||!s.householdId?Promise.resolve(null):
    api<{spaceId:string|null;enabled:boolean}>(endpoint,{cache:"no-store"}),[endpoint,s.offline,s.tick,s.householdId]);
  useEffect(()=>{
    if(!state.data?.spaceId) return;
    if(state.data.enabled&&!s.spaceId) s.adoptSpace(state.data.spaceId);
    try {
      const key=encryptedHomeKey(viewer,s.householdId,state.data.spaceId)+":household";
      if(state.data.enabled) localStorage.setItem(key,"yes");else localStorage.removeItem(key);
    } catch { /* Browser storage can be unavailable. */ }
  },[state.data,s.spaceId,s.householdId,s.adoptSpace,viewer]);
  if(s.spaceId) {
    const key=encryptedHomeKey(viewer,s.householdId,s.spaceId);
    try {
      if(localStorage.getItem(key)==="yes"||((s.offline||state.error)&&localStorage.getItem(key+":household")==="yes")) {
        return <Navigate to="/encrypted-budget" replace/>;
      }
    } catch { /* Browser storage can be unavailable. */ }
  }
  if(state.data?.enabled) return s.spaceId?<Navigate to="/encrypted-budget" replace/>:<Loading/>;
  if(state.loading&&!s.offline&&s.householdId) return <Loading/>;
  return <Home/>;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<Auth />} />
      <Route path="/android/sign-in" element={<AndroidSignIn />} />
      <Route path="/apple/sign-in" element={<AndroidSignIn />} />
      <Route path="/verify" element={<VerifyEmail />} />
      <Route path="/reset" element={<ResetPassword />} />
      <Route path="/dev/mail" element={<DevMail />} />
      <Route path="/privacy" element={<PrivacyPolicy />} />
      <Route path="/delete-account" element={<AccountDeletion />} />
      <Route path="/invite/:token" element={<Invite />} />
      <Route path="/service-reply" element={<Suspense fallback={<Loading />}><ServiceReply /></Suspense>} />
      <Route path="*" element={<Shell><Routes>
        <Route path="/" element={<BudgetHome />} />
        <Route path="/plan" element={<Plan />} />
        <Route path="/monthly-budget" element={<MonthlyBudget />} />
        <Route path="/activity" element={<Activity />} />
        <Route path="/accounts" element={<Accounts />} />
        <Route path="/wealth" element={<Wealth />} />
        <Route path="/physical-assets" element={<PhysicalAssets />} />
        <Route path="/statement-coverage" element={<StatementCoverage/>}/>
        <Route path="/catch-up" element={<CatchUp/>}/>
        <Route path="/forecast" element={<Forecast />} />
        <Route path="/calculators" element={<Suspense fallback={<Loading label="Loading financial calculators" />}><FinancialCalculators /></Suspense>} />
        <Route path="/payment-planner" element={<Suspense fallback={<Loading />}><PaycheckPaymentPlanner /></Suspense>} />
        <Route path="/what-if" element={<Suspense fallback={<Loading />}><HouseholdScenarioPlanner /></Suspense>} />
        <Route path="/data-verification" element={<Suspense fallback={<Loading />}><DataVerification /></Suspense>} />
        <Route path="/insurance" element={<Suspense fallback={<Loading />}><InsuranceWorkspace /></Suspense>} />
        <Route path="/financial-handoff" element={<Suspense fallback={<Loading />}><FinancialHandoff /></Suspense>} />
        <Route path="/advisor-workspace" element={<Suspense fallback={<Loading />}><AdvisorWorkspace /></Suspense>} />
        <Route path="/expected-refunds" element={<Suspense fallback={<Loading />}><ExpectedRefunds /></Suspense>} />
        <Route path="/mileage" element={<Suspense fallback={<Loading />}><MileageTracker /></Suspense>} />
        <Route path="/private-commitments" element={<Suspense fallback={<Loading />}><PrivateInvestmentCommitments /></Suspense>} />
        <Route path="/employee-equity" element={<Suspense fallback={<Loading />}><EmployeeEquity /></Suspense>} />
        <Route path="/group-expenses" element={<Suspense fallback={<Loading />}><GroupExpenses /></Suspense>} />
        <Route path="/invoices" element={<Suspense fallback={<Loading />}><Invoices /></Suspense>} />
        <Route path="/rentals" element={<Suspense fallback={<Loading />}><Rentals /></Suspense>} />
        <Route path="/tax-worksheet" element={<Suspense fallback={<Loading />}><TaxWorksheet /></Suspense>} />
        <Route path="/tax-filing" element={<Suspense fallback={<Loading />}><LegalDocuments kind="tax" /></Suspense>} />
        <Route path="/bank-payments" element={<Suspense fallback={<Loading />}><BankPayments /></Suspense>} />
        <Route path="/encrypted-vault" element={<Suspense fallback={<Loading />}><EncryptedVault /></Suspense>} />
        <Route path="/encrypted-budget" element={<Suspense fallback={<Loading />}><EncryptedVault budgetOnly /></Suspense>} />
        <Route path="/credit-reviews" element={<Suspense fallback={<Loading />}><CreditReviews /></Suspense>} />
        <Route path="/card-authorization-review" element={<Suspense fallback={<Loading />}><CardAuthorizationReview /></Suspense>} />
        <Route path="/estate-documents" element={<Suspense fallback={<Loading />}><LegalDocuments kind="estate" /></Suspense>} />
        <Route path="/statement-matching" element={<Suspense fallback={<Loading />}><StatementMatching /></Suspense>} />
        <Route path="/long-range-plan" element={<Suspense fallback={<Loading />}><LongRangePlan /></Suspense>} />
        <Route path="/currency-report" element={<Suspense fallback={<Loading />}><CurrencyReport /></Suspense>} />
        <Route path="/brokerage-import" element={<Suspense fallback={<Loading />}><BrokerageImport /></Suspense>} />
        <Route path="/wallet-balances" element={<Suspense fallback={<Loading />}><WalletBalances /></Suspense>} />
        <Route path="/portfolio-review" element={<Suspense fallback={<Loading />}><FundReview /></Suspense>} />
        <Route path="/investment-performance" element={<Suspense fallback={<Loading />}><InvestmentPerformance /></Suspense>} />
        <Route path="/receipts" element={<Receipts />} />
        <Route path="/paychecks" element={<Paychecks />} />
        <Route path="/calendar" element={<CalendarPage />} />
        <Route path="/bills" element={<Bills />} />
        <Route path="/bills/import" element={<BillImport />} />
        <Route path="/debts" element={<Debts />} />
        <Route path="/goals" element={<Goals />} />
        <Route path="/alerts" element={<Alerts />} />
        <Route path="/reports" element={<Reports />} />
        <Route path="/spending" element={<SpendingReport />} />
        <Route path="/investments" element={<Investments />} />
        <Route path="/retirement" element={<Retirement />} />
        <Route path="/assistant" element={<Assistant />} />
        <Route path="/import" element={<ImportPage />} />
        <Route path="/rules" element={<Rules />} />
        <Route path="/household" element={<Household />} />
        <Route path="/providers" element={<Providers />} />
        <Route path="/cases" element={<Cases />} />
        <Route path="/credit" element={<Credit />} />
        <Route path="/learn" element={<Learn />} />
        <Route path="/help" element={<HelpCenter />} />
        <Route path="/checklists" element={<Checklists />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="/setup" element={<Setup />} />
        <Route path="/more" element={<More />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes></Shell>} />
    </Routes>
  );
}



function OutboxReview(){
  const session=useSession();
  const [busy,setBusy]=useState(false),[message,setMessage]=useState("");
  const entries=queuedEdits();
  return <details className="banner" role="region" aria-label="Waiting edits"><summary>{entries.length} waiting edit{entries.length===1?"":"s"} on this device</summary>
    <p>These edits are not confirmed by the server. Review a conflict before retrying. Export a private copy before discarding anything.</p>
    {message&&<p role="status">{message}</p>}
    <div className="row"><button className="btn-secondary" disabled={busy||session.offline} onClick={async()=>{setBusy(true);try{const result=await flushQueue();setMessage(result.rejected||`${result.sent} edit(s) confirmed. ${queuedEdits().length} still waiting.`);if(result.sent)session.bump();}catch(e){setMessage(e instanceof Error?e.message:"Could not retry.");}finally{setBusy(false);}}}>Retry waiting edits</button>
    <button className="btn-secondary" disabled={busy} onClick={()=>{if(window.confirm("Export waiting edits? The file contains private financial information. Store it securely."))downloadBlob(new Blob([JSON.stringify(queuedEdits(),null,2)],{type:"application/json"}),"budgethqpro-waiting-edits.json");}}>Export waiting edits</button></div>
    <ul>{entries.map((item,i)=><li key={item.queueId??i}>{new Date(item.at).toLocaleString()} · {item.method} {item.path.includes("/transactions")?"transaction":"budget edit"} {item.lastError&&<strong> · {item.lastError}</strong>} {item.queueId&&(item.manualReview||(!item.opId&&item.method!=="PUT"&&item.method!=="DELETE"))&&<button className="btn-secondary" disabled={busy||session.offline||i!==0} onClick={async()=>{if(!window.confirm("Check your ledger first. Retry this edit only if the original operation did not take effect. Continue?"))return;setBusy(true);try{const result=await flushQueue(item.queueId);setMessage(result.rejected||`${result.sent} edit(s) confirmed.`);if(result.sent)session.bump();}finally{setBusy(false);}}}>Confirm &amp; retry</button>} {item.queueId&&<button className="btn-quiet" disabled={busy} onClick={async()=>{if(!window.confirm("Discard this unsent edit from this device? Check the ledger and export a copy first."))return;setBusy(true);try{await discardQueuedEdit(item.queueId!);setMessage("Waiting edit removed from this device; the ledger was not changed.");}catch(e){setMessage(e instanceof Error?e.message:"Could not remove edit.");}finally{setBusy(false);}}}>Discard edit</button>}</li>)}</ul>
  </details>;
}
