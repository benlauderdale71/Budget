# Competitive feature implementation

The numbering follows the 42-feature competitive review. “Implemented” means usable in this branch. “Partial” identifies the workflow available in this branch and the remaining product work. Platform dependencies are release prerequisites. Production deployment and device verification are separate from branch tests.

| # | Feature | Status and remaining work |
| --- | --- | --- |
| 1 | Multiple bank providers | Pending. Add institution routing, linking and reconnection adapters, and deployment credentials for each approved aggregator. |
| 2 | Unattended bank sync | Partial. Opted-in SimpleFIN feeds run server-side, update posted history and reference balances, report failures, and can be disabled. Users approve ledger imports. Automatic posting rules and additional providers remain. |
| 3 | Live statements, minimums and due dates | Pending. Add provider liability and statement fields, freshness tracking, and coverage by institution. |
| 4 | Recurring-charge discovery | Implemented. Bills detects patterns in posted expenses and lets users review evidence, dismiss a match, or create a schedule. |
| 5 | Subscription cancellation concierge | Pending. Integrate authorized cancellation channels and track requests, provider acknowledgments, and effective dates. |
| 6 | Bill negotiation | Pending. Requires a negotiation partner or staffed operations, identity consent, outcome tracking, and fee disclosures. |
| 7 | Provider-switch marketplace | Pending. Requires supplier coverage, comparable offers, eligibility, referral terms, and switch confirmation. |
| 8 | Savings goal transfers | Pending. Requires a money movement partner, bank account authorization, funding and reversal records, and reconciliation. |
| 9 | Bill pay | Pending. Requires a payment partner, payee verification, settlement and retry handling, and payment activity audit. |
| 10 | Envelope-enforced debit card | Pending. Requires an issuer and processor, real-time authorization, funding and fallback limits, and network settlement. |
| 11 | Credit bureau monitoring | Pending. Requires a bureau or reseller contract, enrollment and identity consent, and report and alert delivery. |
| 12 | Amazon purchase matching | Partial. Map user-supplied purchase and refund CSV columns and confirm suggested matches. Automatic data retrieval and many-to-many order and charge matching remain. |
| 13 | Venmo enrichment | Partial. Import signed Venmo statement rows and save reviewed references and descriptions against posted activity. Direct sync and enrichment inside the transaction editor remain. |
| 14 | Apple Wallet | Pending. Requires approved FinanceKit entitlement, native iOS integration, Apple-device authorization, and ledger reconciliation. |
| 15 | Expected refunds | Implemented. Track one return per ledger purchase, combine linked and explicitly selected posted refunds, and flag outstanding and overdue amounts. |
| 16 | Group expenses and settlement | Partial. Private group books support equal, weighted, and exact splits, recorded reimbursements, and suggested settlements. Participant invitations, shared editing, and payment collection remain. |
| 17 | Consolidated multicurrency reporting | Pending. Define dated FX conversion rules, configure a rate provider, and distinguish transaction and valuation currencies. |
| 18 | Brokerage and trade imports | Pending. Add statement or provider ingestion that reconciles transactions, positions, and lots. |
| 19 | Dividends and corporate actions | Pending. Apply verified events to holdings, cash, fractional shares, and cost basis with correction history. |
| 20 | Automatic historical benchmarks and performance | Pending. Add adjusted historical series, cash-flow-adjusted performance, and date and currency alignment. |
| 21 | Holding-level fund fees and risk | Pending. Add fund reference data, classifications, fee coverage, holding weights, and an explained risk methodology. |
| 22 | Tax-aware lot selection and gains reports | Partial. Preview FIFO, LIFO, highest basis per share, or selected lots, see holding-period classification, then review or export realized gains by year. Wash-sale tracking and jurisdiction-specific adjustments remain. |
| 23 | Live crypto wallet and exchange balances | Pending. Add read-only chain and exchange adapters, balance freshness, and fee, token, and transfer reconciliation. |
| 24 | Scheduled property and vehicle valuations | Pending. Requires permitted address and VIN valuation feeds, scheduled updates, coverage reporting, and valuation dates. |
| 25 | Capital calls and commitments | Implemented. Record funds, call and distribution dates, paid amounts, overdue calls, unfunded commitments, and net contributions. |
| 26 | Integrated multidecade plan | Pending. Join assets, debts, retirement, income, and household scenarios in a common annual model. |
| 27 | Historical stress testing | Pending. Provide historical return and inflation series and replay them against cash flows and rebalancing. |
| 28 | Year-by-year taxes and healthcare | Pending. Model tax years, jurisdictions, premiums, subsidies, and statutory updates in a multiyear plan. |
| 29 | Roth conversion optimization | Pending. Compare conversion paths using multiyear tax rules, benefits interactions, and configurable objectives. |
| 30 | Employee equity vesting | Implemented. Save stock grants and dated vesting, distinguish vested and unallocated units, and model entered prices, option exercise cost, and withholding. |
| 31 | Federal and state filing | Pending. Requires filing coverage, forms and tax-year updates, submission access, verification, and acceptance handling. |
| 32 | Tax mapping and export | Implemented. Save tax-year, account, and form and line labels, map posted splits or existing codes, review unmapped activity, and export a traceable CSV worksheet. Filing and tax-provider-specific formats are separate. |
| 33 | Estate documents | Pending. Requires jurisdiction-vetted templates, signing and witnessing workflows, and document revision history. |
| 34 | Emergency release | Pending. Extend the existing handoff workflow with verified event handling, review, revocation, and delivery confirmation. |
| 35 | Advisor workspace and services | Pending. Add scoped advisor access and engagement workflows and validate applicable service requirements. |
| 36 | Invoices and receivables | Partial. Save numbered invoices, download print-ready documents, record payments, and see balances and overdue amounts. Delivery, hosted checkout, and automatic payment matching remain. |
| 37 | Rental operations | Implemented. Save property records, track leases and rent due, record rent, expenses and deposits, manage maintenance, and export annual rent rolls and cash statements. |
| 38 | Mileage | Partial. Manual trip capture supports business and personal classification, miles or kilometers, a configurable rate, parking and tolls, and CSV export. Automatic trip detection remains. |
| 39 | Spreadsheet feeds and custom reports | Partial. Save and reopen private spending reports with fixed or rolling dates and the existing filters and exports. Live spreadsheet refresh and additional report families remain. |
| 40 | Public developer API and AI connectors | Pending. Add scoped user consent, revocable credentials, stable versions, quotas, and external documentation. |
| 41 | Local-first and end-to-end encrypted sync | Pending. Requires a sync protocol, device keys, recovery and revocation design, and migration from existing server-side storage. |
| 42 | Native Apple apps and widgets | Pending. Requires native Apple targets and signing, secure session storage, widgets, and device and distribution testing. |
