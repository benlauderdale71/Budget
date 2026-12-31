export const suiteGroups = [
  {name:"Everyday money", tools:[
    ["/expected-refunds","Expected refunds","Track posted, partial and overdue refunds against purchases"],
    ["/group-expenses","Group expenses","Split shared costs and track who has been reimbursed"],
    ["/","Home","Household dashboard and recent changes"],["/activity","Activity","Transactions, splits, matching and reconciliation"],["/plan","Budget plan","Categories, envelopes and assignments"],["/monthly-budget","Monthly budget tracker","Pay-period budget, imported items and unplanned transaction review"],["/accounts","Accounts","Balances, transfers and account access"],["/receipts","Receipts","Scan and review receipts"],["/spending","Spending report","Categories, merchants and purchases"],
  ]},
  {name:"Assets & markets", tools:[
    ["/portfolio-review","Portfolio fees & risk","Estimate fees, symbol concentration and the impact of price shocks"],
    ["/investment-performance","Investment performance","Compare returns after cash flows with an adjusted benchmark"],
    ["/wallet-balances","Crypto wallet balances","Check native Bitcoin and Solana balances from public addresses"],
    ["/brokerage-import","Import brokerage records","Preview positions or import buys and sales from a brokerage CSV"],
    ["/rentals","Rental operations","Manage leases, rent, deposits and property maintenance"],
    ["/private-commitments","Investment commitments","Schedule capital calls and track remaining commitments"],
    ["/employee-equity","Employee equity","Track grants, vesting dates and option exercise costs"],
    ["/insurance","Insurance inventory & claims","Policies, riders, evidence packets and recovery expenses"],
    ["/physical-assets","Physical assets","Inventory, photos, imports and resale values"],["/stocks-crypto/","Stocks & Crypto","Market Pulse charts, research, watchlists and paper trading"],["/wealth","Net worth","Assets, debts and household net worth"],["/investments","Investments","Holdings, lots and prices"],["/retirement","Retirement","Monthly projections and scenarios"],
  ]},
  {name:"Planning", tools:[
    ["/long-range-plan","Long-range household plan","Project assets, debt, retirement, taxes and healthcare year by year"],
    ["/payment-planner","Paycheck payment planner","Compare what to pay each payday while protecting a cash cushion"],["/what-if","Household what-if planner","Test multiple changes against your forecast and save an action checklist"],
    ["/calculators","Financial calculators","Compare budget, mortgage, loan, savings, investing, retirement, tax and business scenarios"],
    ["/paychecks","Paychecks","Expected income and pay periods"],["/calendar","Calendar","Paychecks, bills and due dates"],["/bills","Bills","Recurring bills and subscriptions"],["/bills/import","Import bills","Preview and import bill records"],["/goals","Goals","Savings targets and envelopes"],["/bank-payments","Bank payments","Send enrolled bill payments and savings transfers"],["/debts","Debts","Loan, payment and refinance plans"],["/forecast","Forecast","Cash and paycheck projections"],["/catch-up","Paycheck catch-up","Overdue bills and installments"],["/alerts","Alerts","Upcoming bills and balance alerts"],
  ]},
  {name:"Reports & data", tools:[
    ["/currency-report","Multicurrency report","Consolidate posted activity and account balances using dated exchange rates"],
    ["/statement-matching","Amazon & Venmo matching","Link statements and their descriptions to posted activity"],
    ["/tax-worksheet","Tax worksheet","Map ledger splits to tax labels and export reviewed records"],
    ["/tax-filing","Tax filing","Prepare federal and state filing records and track acknowledgments"],
    ["/mileage","Business mileage","Record trips and export annual mileage"],
    ["/invoices","Invoices & receivables","Prepare invoices and track payments received"],
    ["/data-verification","Financial data verification","Trace reports to statements, find stale bank feeds and review overlapping imports"],
    ["/credit-reviews","Credit report review","Review bureau summaries and monitor credit changes"],
    ["/encrypted-budget","Encrypted budget","Manage accounts, transactions and reports with approved devices and encrypted sync"],
    ["/encrypted-vault","Encrypted vault","Keep private notes available offline and sync ciphertext across devices"],
    ["/card-authorization-review","Envelope cards","Review authorizations and settled card purchases by budget envelope"],
    ["/reports","Reports","Spending, savings and exports"],["/statement-coverage","Statement coverage","Statement gaps and balance comparisons"],["/import","Import","Bank files, statement PDFs and merchant categories"],["/providers","Connections","Bank and other provider connections"],["/rules","Rules","Payee and category rules"],["/assistant","Assistant","Questions about your ledger"],
  ]},
  {name:"Household & settings", tools:[
    ["/financial-handoff","Financial handoff","Prepare a secure bill and document handoff for a trusted household member"],
    ["/estate-documents","Estate documents","Keep estate forms, signed copies and revision history together"],
    ["/advisor-workspace","Advisor workspace","Share chosen planning details and discuss next steps with a verified household member"],
    ["/household","Sharing","Household members, roles and spaces"],["/cases","Requests","Track outstanding requests"],["/credit","Credit","Track credit scores"],["/checklists","Checklists","Tax and estate tasks"],["/learn","Learn","Budgeting lessons"],["/help","Help","Find guidance for Budget HQ Pro"],["/setup","Setup","Household setup and onboarding"],["/settings","Settings","Security, appearance, backups and exports"],
  ]},
] as const;
export const mobileTabs = [["/","Home"],["/activity","Activity"],["/bills","Recurring"],["/monthly-budget","Budget"],["/more","All tools"]] as const;

export const everydayLinks = [
  ["/","Dashboard","Home"], ["/activity","Transactions","Activity"],
  ["/bills","Recurring","Recurring"], ["/spending","Spending","Spending"],
  ["/monthly-budget","Budget","Budget"], ["/accounts","Accounts","Accounts"],
  ["/wealth","Net worth","Markets"],
] as const;

export function findTools(query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  return suiteGroups.map(group => ({
    ...group,
    tools: group.tools.filter(tool => {
      const alias = everydayLinks.find(([path]) => path === tool[0])?.[1] ?? "";
      const text = [group.name, ...tool, alias].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    }),
  })).filter(group => group.tools.length);
}
