# Competitive feature implementation

The numbering follows the 42-feature competitive review. “Implemented” means usable in this branch. “Partial” identifies the workflow available in this branch and the remaining product work. Platform dependencies are release prerequisites. Production deployment and device verification are separate from branch tests.

| # | Feature | Status and remaining work |
| --- | --- | --- |
| 1 | Multiple bank providers | Pending. Add institution routing, linking and reconnection adapters, and deployment credentials for each approved aggregator. |
| 2 | Unattended bank sync | Implemented for supported SimpleFIN connections. Opt in to background refresh, authorize future postings by exact bank payee and direction, and choose a ledger account. Possible duplicates, changed transactions, and unmatched rows stay in the preview. Additional bank coverage is tracked in item 1. |
| 3 | Live statements, minimums and due dates | Pending. Add provider liability and statement fields, freshness tracking, and coverage by institution. |
| 4 | Recurring-charge discovery | Implemented. Bills detects patterns in posted expenses and lets users review evidence, dismiss a match, or create a schedule. |
| 5 | Subscription cancellation concierge | Pending. Integrate authorized cancellation channels and track requests, provider acknowledgments, and effective dates. |
| 6 | Bill negotiation | Pending. Requires a negotiation partner or staffed operations, identity consent, outcome tracking, and fee disclosures. |
| 7 | Provider-switch marketplace | Pending. Requires supplier coverage, comparable offers, eligibility, referral terms, and switch confirmation. |
| 8 | Savings goal transfers | Pending. Requires a money movement partner, bank account authorization, funding and reversal records, and reconciliation. |
| 9 | Bill pay | Pending. Requires a payment partner, payee verification, settlement and retry handling, and payment activity audit. |
| 10 | Envelope-enforced debit card | Pending. Requires an issuer and processor, real-time authorization, funding and fallback limits, and network settlement. |
| 11 | Credit bureau monitoring | Pending. Requires a bureau or reseller contract, enrollment and identity consent, and report and alert delivery. |
| 12 | Amazon purchase matching | Implemented for user-supplied CSVs. Import items, orders and refunds, review exact single or split charge suggestions, and reconcile many-to-many groups. Provider needed for automatic Amazon Business retrieval. |
| 13 | Venmo enrichment | Implemented for official statement CSVs. Attach sender, recipient, transfer type, note, masked funding or destination labels, and reported fees to verified Activity matches. Provider needed for direct personal-account sync. |
| 14 | Apple Wallet | Pending. Requires approved FinanceKit entitlement, native iOS integration, Apple-device authorization, and ledger reconciliation. |
| 15 | Expected refunds | Implemented. Track one return per ledger purchase, combine linked and explicitly selected posted refunds, and flag outstanding and overdue amounts. |
| 16 | Group expenses and settlement | Implemented for verified household members. Share a group with view or edit access, split expenses, suggest repayments, and record settlements. Provider needed for in-app collection. |
| 17 | Consolidated multicurrency reporting | Implemented for posted cash flow and book balances in a space. Convert to the household currency using dated reference rates, show missing conversions, and export source and converted amounts. Market-valued consolidation is separate. |
| 18 | Brokerage and trade imports | Partial. The CSV workflow is implemented for position snapshots and chronological buy and sell records. Trade imports update shares, FIFO lots and realized gains atomically, keep broker references in account history, and guard against overlapping or changed trades. Cash activity remains separate. Provider needed for direct brokerage connections. |
| 19 | Dividends and corporate actions | Pending. Apply verified events to holdings, cash, fractional shares, and cost basis with correction history. |
| 20 | Automatic historical benchmarks and performance | Partial. Save or import dated valuations, compare time- and money-weighted returns, align the benchmark to identical dates, and export the comparison. Monthly adjusted USD benchmark retrieval is implemented. Provider needed to activate it. Automated reconstruction of historical portfolio values remains. |
| 21 | Holding-level fund fees and risk | Partial. Weight entered expense ratios and stress shocks using priced holdings, track coverage, and aggregate symbol concentration. Automated fund reference data and underlying holdings look-through remain. |
| 22 | Tax-aware lot selection and gains reports | Partial. Preview FIFO, LIFO, highest basis per share, or selected lots, see holding-period classification, then review or export realized gains by year. Wash-sale tracking and jurisdiction-specific adjustments remain. |
| 23 | Live crypto wallet and exchange balances | Partial. Save public Bitcoin and Solana addresses and fetch native balances on demand with source and observation time. Token assets, exchange balances, and transfer reconciliation remain. |
| 24 | Scheduled property and vehicle valuations | Pending. Requires permitted address and VIN valuation feeds, scheduled updates, coverage reporting, and valuation dates. |
| 25 | Capital calls and commitments | Implemented. Record funds, call and distribution dates, paid amounts, overdue calls, unfunded commitments, and net contributions. |
| 26 | Integrated multidecade plan | Implemented. Seed the plan from visible cash, debt, priced holdings, and posted activity. Save and export up to 80 annual projections with separate retirement balances and year-specific changes. |
| 27 | Historical stress testing | Implemented. Replay a custom CSV or 2006–2025 U.S. inflation and five historical TSP fund returns. Set the asset mix, choose annual rebalancing or drift, compare against the same years of the baseline plan, and export returns, weights and projected outcomes. |
| 28 | Year-by-year taxes and healthcare | Partial. Model entered progressive tax bands, deductions, health costs, and annual subsidies. Automatic statutory rates, eligibility, and jurisdiction rules remain. |
| 29 | Roth conversion optimization | Partial. Compare entered conversions with filling user-defined tax bands after retirement. Rank modeled paths by unfunded expenses and after-tax ending position. Statutory limits, benefit interactions, and broader optimization remain. |
| 30 | Employee equity vesting | Implemented. Save stock grants and dated vesting, distinguish vested and unallocated units, and model entered prices, option exercise cost, and withholding. |
| 31 | Federal and state filing | Pending. Requires filing coverage, forms and tax-year updates, submission access, verification, and acceptance handling. |
| 32 | Tax mapping and export | Implemented. Save tax-year, account, and form and line labels, map posted splits or existing codes, review unmapped activity, and export a traceable CSV worksheet. Filing and tax-provider-specific formats are separate. |
| 33 | Estate documents | Pending. Requires jurisdiction-vetted templates, signing and witnessing workflows, and document revision history. |
| 34 | Emergency release | Implemented for trusted household contacts. Arm a saved private handoff with a designated recipient and two different verified approvers. Their attestations within seven days start a 24–72 hour waiting period. Access expires, can be revoked, and allows the recipient to acknowledge receipt. Saving a new version or removing a participant invalidates the release. Status is available in the app, with email notices when mail is configured. |
| 35 | Advisor workspace and services | Pending. Add scoped advisor access and engagement workflows and validate applicable service requirements. |
| 36 | Invoices and receivables | Partial. Save and print invoices, review suggestions from posted deposits, and link each deposit once. Email an issued invoice through a configured mail service with an optional Stripe or PayPal hosted payment link, and track provider acceptance. Provider needed for checkout settlement notifications and unattended reconciliation. |
| 37 | Rental operations | Implemented. Save property records, track leases and rent due, record rent, expenses and deposits, manage maintenance, and export annual rent rolls and cash statements. |
| 38 | Mileage | Partial. Record distance with foreground GPS or import GPX, then confirm the date, purpose, classification, parking and tolls before CSV export. Foreground Android capture requires a new app build with precise location permission. Automatic background trip detection remains. |
| 39 | Spreadsheet feeds and custom reports | Implemented. Save filter and date configurations with six detail or summary layouts, preview and export them, and refresh them in Excel or Google Sheets through expiring read-only report keys. Sheets can optionally refresh hourly. |
| 40 | Public developer API and AI connectors | Partial. A versioned JSON/CSV endpoint can read a single opted-in saved spending report using a scoped, expiring, revocable key. Wider API coverage and AI connector authorization remain. |
| 41 | Local-first and end-to-end encrypted sync | Pending. Requires a sync protocol, device keys, recovery and revocation design, and migration from existing server-side storage. |
| 42 | Native Apple apps and widgets | Pending. Requires native Apple targets and signing, secure session storage, widgets, and device and distribution testing. |

## Historical stress test sources

The built-in replay uses the published TSP fund returns in USD, with the G, F, C, S and I funds modeling five investment exposures. The engine uses each calendar year's published net fund returns and computes inflation from consecutive annual-average CPI-U levels. Returns apply before each year's cash flows. Inflation applies to the following year. Annual rebalancing resets to target weights between years. The drift option carries the previous year's resulting weights forward. Model balances share a common portfolio mix.

- [USPS TSP fact sheet for 2006–2019](https://about.usps.com/postal-bulletin/2021/pb22564/html/po_001.htm)
- [U.S. Department of Labor audit Exhibit I-7 for 2020–2022](https://www.dol.gov/sites/dolgov/files/EBSA/about-ebsa/our-activities/resource-center/reports/thrift-savings-plan-audit/state-street-global-advisors-trust-company-tsp-investment-management-operations-2023.pdf#page=20)
- FRTIB year-end performance reviews for [2023](https://www.frtib.gov/pdf/minutes/2024/Jan/Att2-December-2023-Investment-Program-Review.pdf#page=4), [2024](https://www.frtib.gov/pdf/minutes/2025/Jan/att2-FRTIB%20December%202024%20Investment%20Program%20Review.pdf#page=4), and [2025](https://www.frtib.gov/pdf/minutes/2026/Jan/Att2-FRTIB-Investment-Program-Review-January-2026.pdf#page=4)
- [BLS annual-average CPI-U levels, 2005–2025](https://www.bls.gov/pir/spm/spm_chart_2025data.htm)
