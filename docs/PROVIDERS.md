# Providers and personal-use setup

SimpleFIN, Finnhub, Resend HTTPS, SMTP, and Android Firebase Cloud Messaging clients are implemented. Configuration is separate from delivery verification. `GET /api/providers` reports configuration; it does not certify bank coverage or delivery. Calculations remain in Budget HQ Pro. No bank password is collected by Budget HQ Pro.

For a primarily personal U.S. installation, start with SimpleFIN for supported bank history, Finnhub for eligible personal stock/ETF quotes, Resend HTTPS for mail, and FCM for Android push. Supabase can supply PostgreSQL hosting; it does not supply bank aggregation or market prices.

| Service | Published entry price checked November 12, 2026 | Limits |
|---|---|---|
| [SimpleFIN Bridge](https://beta-bridge.simplefin.org/) | $15/year plus tax, or $1.50/month | Check the bank selector first. **America’s First Federal Credit Union (AmFirst, amfirst.org) coverage is unverified.** This is not America First Credit Union in Utah. |
| [Finnhub](https://finnhub.io/pricing) | Free personal plan where eligible | U.S. instrument coverage and personal-use terms apply. No public redistribution or fund look-through rights are implied. |
| [Resend](https://resend.com/pricing) | Free: 3,000 emails/month, 100/day | Verify a sending domain. Domain registration and hosting are separate costs. |
| [Firebase Cloud Messaging](https://firebase.google.com/pricing) | No messaging charge | Firebase project, messaging permission, Android configuration and device consent. Other Firebase products can cost money. |
| [Supabase](https://supabase.com/pricing) | Free development tier; paid hosting optional | An account is not a Budget HQ Pro deployment. No unrelated project was changed. The Node API and receipt files also need hosting. |

These are provider prices, not an all-in hosting estimate. Use manual/CSV entry if AmFirst is unsupported. SMS, credit-bureau feeds, property/vehicle estimates and professional-service providers can wait for a personal installation.

## SimpleFIN

Set `BUDGETCENTS_PROVIDER_KEY` to 32 random bytes encoded as 64 hex characters on the API server. Back it up securely with the database. Replacing it without re-encryption makes existing connections unreadable.

Check AmFirst in SimpleFIN's selector before subscribing. Obtain a one-time setup token, then enter it in Connections and explicitly grant read consent. The encrypted access credential is bound to that user, household and connection and never returned to a client. Only documented SimpleFIN HTTPS hosts are allowed; redirects are refused.

Preview posted history, map its account to a ledger account of the same currency, review types and explicitly confirm the selected rows. Web imports a batch; Android imports one selected USD row at a time. Previews expire after 15 minutes; fetched responses are cached for one hour. The feed requests up to 90 days of posted history. Pending rows are excluded. Bank balances never replace the ledger opening balance. Set an opening balance that excludes the history being imported. Select a counter-account for a transfer and the original purchase for a refund. Import only one transfer side.

Repeated provider account/id imports are skipped, including after reconnect by the same person in the same household. Changed imported records are refused for review. Changed provider ids, manual duplicates and another external transfer side still require human review. Missing provider history never deletes the ledger.

Enable background refresh on a connection to download posted history and reference balances on the server, approximately every six hours after a successful check. In a bank preview, open Automatic posting, pick a posted example and ledger account, and authorize future transactions with that exact payee and payment direction. The rule applies after the displayed UTC date. Keep transfer and refund descriptors out of posting rules and review them in the preview. Bank warnings pause automatic posting for that refresh. Possible duplicates and changed transactions stay available for review.

Connections show the last refresh, next check, and posting count for each rule. Failed attempts retry after the hourly provider window. Removing a rule or disabling background refresh stops future postings. Disconnect also clears local credentials and the cache. Revoke the token with SimpleFIN after disconnecting. Imported transactions remain.

The public SimpleFIN demo transport returned three accounts and 112 posted rows during this pass. It did not connect AmFirst or import personal data.

## Plaid and scheduled asset values

Set server-only `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` (`sandbox` or `production`), and the same `BUDGETCENTS_PROVIDER_KEY` used for bank encryption. When needed for OAuth, set `PLAID_REDIRECT_URI` to the registered HTTPS Connections URL. In **Connections**, authorize transaction history, credit and loan statements, or brokerage holdings and activity through Plaid Hosted Link. Choose a single institution per authorization. For bank history, choose a Plaid account and select **Review import in budget** to preview posted transactions in a budget account, then confirm the selected rows. Adjust the dates on the import screen if the range exceeds 2,500 source entries. CSV export is also available. Verify brokerage exports against the broker statement before opening Brokerage Imports. Statements show the provider's returned data and retrieval time. Check institution and product coverage before enabling production. [Hosted Link](https://plaid.com/docs/link/hosted-link/) · [Liabilities](https://plaid.com/docs/api/products/liabilities/) · [Investments](https://plaid.com/docs/api/products/investments/)

## Stripe invoice monitoring

Prepare an invoice-specific endpoint using a standard Stripe Payment Link. In Stripe, add the generated endpoint and select `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`, and `charge.dispute.created`. Save the endpoint signing secret in the invoice monitor. Use the tracked checkout link containing the generated client reference. Verified live events record a payment only when it matches the saved balance and currency. Test events update the monitor without recording a payment. Refunds and disputes appear for review. For bank deposits with fees or pooled payouts, reconcile against the processor statement. [Stripe signature verification](https://docs.stripe.com/webhooks/signature) · [Payment Link URL parameters](https://docs.stripe.com/payment-links/url-parameters)

## Coinbase wallet balances

Connect in **Wallet balances** with an ECDSA P-256 CDP key that has View enabled and Trade and Transfer disabled. The encrypted connection is scoped to the user and budget space. Lists page through available accounts and activity. A saved native Bitcoin or Ethereum address can be matched to a supported withdrawal after confirming the public transaction and exact received amount. Disconnecting deletes the key and preserves matched withdrawal evidence. [CDP key authentication](https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication) · [Permissions](https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/data-api/get-api-key-permissions) · [Transaction history](https://docs.cdp.coinbase.com/coinbase-app/track-apis/transactions)

## Bank payments

Set `BUDGETCENTS_DWOLLA_MODE=sandbox`, `BUDGETCENTS_DWOLLA_CLIENT_ID`, `BUDGETCENTS_DWOLLA_SECRET` and a server-only JSON array in `BUDGETCENTS_DWOLLA_ENROLLMENTS`. Each enrollment has `householdId`, `spaceId`, `userId`, and an `accounts` array containing `key`, `label`, `role` (`checking`, `savings`, or `payee`), `customerId`, `fundingId`, and optionally `ledgerId`. Complete verification in the provider before binding accounts and verify that the final payee accepts the payment method. Customers save each authorization in Bank payments and submit on or after the selected date. Refresh provider status and manually link qualifying posted ledger evidence. Live mode requires approval for the selected funds flows and the explicit server setting `BUDGETCENTS_DWOLLA_LIVE_APPROVED=true`. [Dwolla transfer API](https://developers.dwolla.com/docs/connect/api-reference/transfers/initiate-a-transfer)

## Issuing sandbox

Live household cards require a consumer issuing program. Stripe's standard live Issuing supports commercial use cases. The sandbox ledger keeps unmatched captures visible and holds their test spending capacity until reconciliation. [Stripe Issuing eligibility](https://support.stripe.com/questions/how-to-apply-for-issuing)

Set `BUDGETCENTS_STRIPE_ISSUING_TEST_SECRET` to the Stripe test webhook signing secret. Configure `BUDGETCENTS_STRIPE_ISSUING_TEST_CARDS` as an array of card bindings with `card`, `label`, `household`, `space`, `owner`, `bucket`, and `maxMinor`. Point the test webhook to `/api/webhooks/issuing-sandbox`, set timeout to decline, and subscribe to `issuing_authorization.request`, `issuing_authorization.created`, `issuing_authorization.updated`, and `issuing_transaction.created`. The review page shows the issuer status and USD captures and refunds tied to a recorded authorization. Test captures count against the sandbox envelope, with credits applied for related test refunds. [Stripe authorization lifecycle](https://docs.stripe.com/issuing/purchases/authorizations)

## Consumer envelope card integration

Enroll `/api/webhooks/lithic-authorization` as the ASA responder and subscribe `/api/webhooks/lithic-card-events` to `card_transaction.updated`. Set separate secrets in `BUDGETCENTS_LITHIC_ASA_SECRET` and `BUDGETCENTS_LITHIC_EVENTS_SECRET`. Use `BUDGETCENTS_LITHIC_MODE=sandbox` for tests. Production needs `BUDGETCENTS_LITHIC_CONSUMER_PROGRAM_APPROVED=true`, the production issuer credentials, and issuer-verified decline and balance rules. Pre-issued cards can still be assigned through `BUDGETCENTS_LITHIC_CARDS`, with the issued card UUID, label, owner, household, space and bucket UUIDs, and maximum purchase cents.

To enable issuer card status, pause and resume for assigned cardholders, set `BUDGETCENTS_LITHIC_SANDBOX_CARD_KEY` or `BUDGETCENTS_LITHIC_PRODUCTION_CARD_KEY` in the corresponding environment. Use an issuer credential with the appropriate card permissions and no access to sensitive card details. Only active or paused cards can change state through the app. [Lithic card updates](https://docs.lithic.com/v1.0/reference/patchcardbytoken)

For in-app issuance and funding, configure the matching `BUDGETCENTS_LITHIC_SANDBOX_ENROLLMENTS` or `BUDGETCENTS_LITHIC_PRODUCTION_ENROLLMENTS` JSON array. Each entry contains Budget HQ Pro IDs `owner`, `household`, and `space`, plus issuer IDs `account`, `financial` (prepaid issuing account), and `bank` (verified individual funding account), masked `last4`, and positive cent limits `maxPurchase` and `maxLoad`. Add the matching `_TERMS_URL` and `_TERMS_REVISION` for the approved cardholder agreement. Use the program's verified onboarding records to create the enrollment mapping. The app checks account ownership and issuer status before submitting ACH funding. Configure `BUDGETCENTS_PUBLIC_URL` as the exact HTTPS origin for issuer-hosted card details. A card starts paused. A funding draft can be canceled locally until submission begins, and retries use the same payment token. [Lithic consumer prepaid program](https://docs.lithic.com/docs/quick-start-consumer-prepaid-ledger) · [Funding API](https://docs.lithic.com/reference/createpayment) · [Card details](https://docs.lithic.com/docs/embedded-card-ui)

The responder handles USD purchases without cash back. It reserves the greatest of the requested billing or hold amount. Network snapshots update the remaining hold and settled amount. Match a live settled debit to its exact posted expense in the card envelope to release its separate reserve. Card credits display for reconciliation and do not create extra envelope funding. [Lithic authorization](https://docs.lithic.com/docs/auth-stream-access-asa) · [Lithic transaction amounts](https://docs.lithic.com/docs/transactions)

## Service plan catalog

`BUDGETCENTS_SERVICE_CATALOG` accepts a JSON array of participating provider offers. Each row has a unique UUID `id`, `provider`, HTTPS `link`, `service` (`internet`, `mobile`, `tv`, or `home-security`), `currency` (`USD`), `zipCodes` (strings with five digits), `monthlyMinor`, `introductoryMinor`, `introductoryMonths`, `upfrontMinor`, `checkedOn`, `expires`, and `terms`. Set price fields in cents. Dates use `YYYY-MM-DD`. Search returns offers checked in the last 30 days that are still current. The provider confirms address eligibility. Service quote requests and acceptance use the configured outgoing mail service and private reply links.

To refresh a partner's catalog automatically, configure `BUDGETCENTS_SERVICE_CATALOG_URL` with its HTTPS URL and `BUDGETCENTS_SERVICE_CATALOG_PUBLIC_KEY` with its base64 DER Ed25519 public key in SPKI format. The partner serves `{ "version": 1, "publishedAt": "...Z", "offers": [...] }`. Send an unpadded base64url Ed25519 signature of the exact JSON bytes in `X-BudgetHQ-Catalog-Signature`. Searches use valid feeds published within the previous 24 hours. The server caches supported results for up to 15 minutes and falls back to the configured catalog when a feed cannot be verified or retrieved. Browsing the catalog sends no household or address data to the partner.

For multiple signed catalogs, set `BUDGETCENTS_SERVICE_CATALOG_FEEDS` to a JSON array of objects with `url` and `publicKey` properties. Each provider signs its own feed. Conflicting rows using the same listing UUID are excluded. Use a different UUID for each provider's listing. The legacy single feed settings still work.

With `BUDGETCENTS_PROVIDER_KEY` and mail configured, a user can authorize sharing a service address through the selected provider's private reply link. Set `quoteEmail` on participating catalog listings to support requests directly from search. The server checks the ID and ZIP against the current catalog before choosing the recipient. The address is encrypted in the request and omitted from the email. The provider confirms eligibility before submitting a quote.

Set `BUDGETCENTS_NEGOTIATION_DESK_EMAIL` for the staffed team or partner assigned to handle requests. An account with that verified email can open **Negotiation desk** in **Cancel, negotiate or switch a service** and answer its assigned, open requests. Customers review the desk address before sharing the provider, monthly cost and optional service reference. Staff can propose a plan or record an actual provider quote. The customer approves the exact terms, and the acceptance goes to the provider email saved when the request was opened. The same private link carries the address for a switch after the user approves an address-verified quote.

## Credit monitoring partner

Credit review reminders and monitoring alert emails use configured mail and the account's verified address. Each type of email requires opt-in and contains a generic reminder.

To activate a contracted bureau or reseller integration, set the provider encryption key, the contracted HTTPS `BUDGETCENTS_CREDIT_PARTNER_ENROLLMENT_URL` and a 32-byte hex `BUDGETCENTS_CREDIT_PARTNER_WEBHOOK_SECRET`. The enrollment URL receives one opaque `enrollment` challenge valid for 30 minutes. The partner handles identity verification and reports activation to `/api/webhooks/credit-monitoring`. Budget HQ Pro collects no credit-provider credentials or identity verification answers through this workflow.

The app's integration accepts JSON with `enrollment`, a stable `eventId` and `type`. The partner sends `enrolled`, `closed`, `report` or `alert`. A report includes `bureau`, `date` and `metrics` with open accounts, hard inquiries, derogatory items, collections and balance cents. An alert includes the bureau, date and one of `new-account`, `hard-inquiry`, `collection`, `derogatory-change` or `report-change`. Sign the exact timestamp, period and JSON bytes with HMAC SHA-256. Send the Unix timestamp and hex digest in `X-BudgetHQ-Timestamp` and `X-BudgetHQ-Signature`. Retry with the same body and event ID and a fresh timestamp. This is Budget HQ Pro's partner contract. Verify provider support before configuring it.

An enrollment that requests detailed report storage includes `report_details=requested`. The optional `details` field on a signed report accepts these fields.

| Field | Value |
| --- | --- |
| `score` | `null` or `{value, model, minimum, maximum}` with whole numbers within the reported range |
| `factors` | Up to 12 records with `code` and `description` |
| `accounts` | Up to 150 records with `lender`, `type`, `status`, nullable ISO `openedOn`, nullable USD `balanceMinor` and `limitMinor` |
| `inquiries` | Up to 150 records with `lender`, ISO `date` and `type` of `hard` or `soft` |
| `refreshDays` | Provider refresh interval in days, or `null` |

Send empty arrays when a list is unavailable. Omit account numbers, identity details and full report files. A user may disable further detailed report storage or delete details already saved. Set `BUDGETCENTS_CREDIT_PARTNER_REPORT_PORTAL` to the provider's optional sign-in page on the same HTTPS origin as enrollment, with no query string or fragment. The app shows this link to active enrollees.

## Tax and estate preparation

The 2025 wage worksheets use the published federal Form 1040 and Alabama Form 40. They support eligible single and joint W-2 returns within the limits shown in the form. Approved electronic submission requires a filing provider. The Alabama advance directive creates a print-ready form for in-person signature. The case can store the signed revision and collect separate witness confirmations. [IRS filing software approval](https://www.irs.gov/e-file-providers/how-tax-preparation-software-is-approved-for-electronic-filing) · [Alabama Form 40 instructions](https://www.revenue.alabama.gov/wp-content/uploads/2026/01/25f40bk.pdf) · [Alabama advance directive](https://www.alabamapublichealth.gov/cancer/assets/advdirective.pdf)

The tax preparer packet exports the latest worksheet, checklist and latest PDF for each document purpose from a private case. Alabama financial power-of-attorney and Tennessee advance-directive cases also offer printable documents for review alongside the linked official forms.

## Encrypted budget and Windows bank refresh

Open **Encrypted budget** in a household space and enable device approval. The owner can review and migrate the shared account and transaction history, envelope categories, assignments and split amounts. Transfers involving a private or hidden account and records assigned to other spaces are excluded. Repeat migration preserves prior encrypted edits and fills missing history. The shared budget accepts up to 16 MB of JSON that must fit in a 600 KB encrypted payload after optional compression. A migration that exceeds the limit fails before it is published.

After a successful migration the owner can set the encrypted budget as the household Home view. The standard dashboard remains accessible from the encrypted budget. Standard SimpleFIN posting to shared accounts in the migrated space is suspended while the encrypted budget is primary. Review or disconnect older standard bank connections separately if they are no longer needed.

To refresh a supported SimpleFIN account, use the **Encrypted bank sync devices** section to issue a token. On the trusted Windows PC, run the repository helper with Node.js 22 and the repository dependencies installed.

| Command | Action |
| --- | --- |
| `npm run encrypted-bank-sync -- configure` | Enter the device token, saved budget recovery key and a new SimpleFIN Bridge setup token at the private prompts. The helper protects the profile with the current Windows user's DPAPI. |
| `npm run encrypted-bank-sync -- list` | Claim the setup token locally and list bank account IDs, encrypted account IDs, and recent payees and directions. |
| `npm run encrypted-bank-sync -- authorize` | Approve future ordinary income or expenses for an exact payee, direction and matching account pair. Enter transfers separately. |
| `npm run encrypted-bank-sync -- once` | Refresh locally and push ciphertext only. The helper skips pending rows, pre-authorization history and ambiguous existing matches. |
| `npm run encrypted-bank-sync -- self-test` | Verify Windows profile encryption with a temporary in-memory value. No bank contact or profile change. |
| `npm run encrypted-bank-sync -- schedule` | Register an hourly Windows task for the next 30 days while the same Windows user is signed in. Rerun to renew the schedule. |
| `npm run encrypted-bank-sync -- renew` | Replace the expired device token and keep the locally approved posting rules. |
| `npm run encrypted-bank-sync -- clear-rules` | Remove the local posting authorizations. |
| `npm run encrypted-bank-sync -- unschedule` | Remove the Windows task. Revoke the device token from the encrypted budget to stop further access. |

The token expires after 30 days at most and stays tied to its approving owner session. Revoking that session or its device, rotating the recovery key or deleting the cloud budget revokes access. The helper keeps the SimpleFIN access credential, recovery key and rules on the PC and sends the Budget HQ Pro server only the scoped device token and encrypted ledger. It can post only rows that match a rule on that device. Test the first refresh with a verified SimpleFIN connection before enabling the schedule. [SimpleFIN protocol](https://www.simplefin.org/protocol.html) · [Windows secure string storage](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/convertfrom-securestring)

## Hosted filing partner

Use an approved e-file provider that has agreed to the integration below and to the applicable tax-data consent and retention terms. Set `BUDGETCENTS_TAX_FILING_URL` to its HTTPS entry page, `BUDGETCENTS_TAX_FILING_SECRET` to a dedicated 32-byte hex signing key, and `BUDGETCENTS_TAX_FILING_COVERAGE` to its verified authority/year pairs such as `US:2025,AL:2025`. Use the same provider encryption key as the tax workspace. Federal and state approvals and production requirements apply through the provider. [IRS filing software approval](https://www.irs.gov/e-file-providers/how-tax-preparation-software-is-approved-for-electronic-filing) · [Alabama developer approval](https://www.revenue.alabama.gov/wp-content/uploads/2021/12/810-3-27-.07a-1.pdf)

The portal receives an opaque `handoff` in the URL fragment. The portal must pass it to its own backend and remove it from the browser address. The backend signs a JSON POST to `/api/webhooks/tax-filing` using HMAC SHA-256 over the Unix timestamp, a period and the original JSON body. Send the timestamp and hex signature in `X-BudgetHQ-Timestamp` and `X-BudgetHQ-Signature`. Reuse the original body with a fresh signature for a retry.

| Event | Required fields and behavior |
| --- | --- |
| All | `handoff`, stable `eventId`, `type` and non-sensitive `providerRef` unique to the attempt |
| `claimed` | Claim within 30 minutes, before the portal accepts a filing. The response supplies `authority`, `taxYear` and the worksheet only if the user opted to share it. |
| `submitted` | Send the matching `authority`, `taxYear` and ISO `date` after transmission. |
| `accepted`, `rejected` | Send the matching `authority`, `taxYear`, ISO `date` and base64 `pdf` of the authoritative acknowledgment, at most 4 MB. |
| `closed` | Close a claimed handoff that was never transmitted. |

The portal collects identification and signatures. It must handle IRS or state transmission and resolve errors before reporting a status. The app retains the signed-event fingerprint, case history and the encrypted acknowledgment. The worksheet copy is cleared when the attempt is submitted, canceled or closed. Configure production after validating Federal and state test cases with the participating provider.

Set server-only `RENTCAST_API_KEY` for U.S. residential address estimates and `MARKETCHECK_API_KEY` for U.S. VIN pricing. Verify each plan permits scheduled requests. Opt in on a single asset and enter the address or the VIN, market ZIP and odometer mileage. Scheduled results appear separately from saved estimates until reviewed. [RentCast](https://developers.rentcast.io/reference/value-estimate) · [MarketCheck](https://docs.marketcheck.com/docs/api/cars/market-insights/marketcheck-price)

The same `ALPHA_VANTAGE_API_KEY` can provide ETF fees and constituents under a compatible plan. Fund Review shows the provider's original units for confirmation before applying a profile. CSV constituent weights remain available without a provider setup. [ETF profiles](https://www.alphavantage.co/documentation/#etf-profile)

## Amazon and Venmo statements

For personal Amazon accounts, use the [Amazon data request](https://www.amazon.com/gp/privacycentral/dsar/preview.html) and upload the relevant order or refund CSV in **Amazon & Venmo matching**. Map a charge or item reference and optionally the order ID. For each group, select items with one currency and direction, review posted charge suggestions, and link the group when the totals balance. Save the record to see those details in Activity.

**Provider needed for automatic Amazon Business retrieval.** The proposed option is the [Amazon Business Reconciliation API](https://docs.business.amazon.com/docs/reconciliation-api-overview). Use it only for authorized Amazon Business accounts after developer onboarding and approval for the relevant reporting roles. Keep the CSV workflow for personal accounts.

Personal Venmo users can download an [account statement CSV](https://help.venmo.com/cs/articles/transaction-history-vhel281). **Provider needed for direct personal Venmo history.** Confirm that a proposed partner offers permissioned statement-level personal data, including notes and counterparties. [Braintree Venmo](https://developer.paypal.com/braintree/articles/guides/payment-methods/venmo) is a merchant checkout option.

## Prices, lots and retirement

**Provider needed for automatic historical benchmarks.** Configure the server-only `ALPHA_VANTAGE_API_KEY` with a plan and usage rights that cover monthly adjusted data. Investment Performance can then retrieve adjusted USD observations for SPY, VTI, or BND. It compares these ETF proxies with valuations on the same dates. Without an eligible provider, users can import a benchmark series in their portfolio currency. See the [Alpha Vantage API documentation](https://www.alphavantage.co/documentation/).

Set server-only `FINNHUB_API_KEY`. Investments can preview a USD stock/ETF quote and explicitly confirm its source/date. Confirmation changes investment valuation and potentially net worth; it does not post transactions or change cash/Ready to Assign. Stale/expired previews fail. Requests are rate limited across server processes. Delayed/stale dates stay visible. This is an on-request price client, not streaming or a brokerage connection.

Web and Android can add lots to existing holdings, correct basis, preview/confirm a FIFO sale and read realized-gain history. Creation uses an operation id; edits/sales require the current lot revision. Sales reduce holding shares and basis, retaining allocations. **They do not post cash proceeds:** record the matching deposit once separately. Android connected investment controls support USD; use the web for another currency. Wash-sale adjustments, specific-lot election, tax filing, historical benchmark feeds and licensed fund look-through are still absent.

The monthly retirement comparison models traditional and other funds, gross withdrawals, assumed flat tax, monthly cent remainders, prior-December balances and Uniform Lifetime required distributions. Unspent distributions remain in other funds. Both withdrawal orders are shown. It starts January 1 and supports post-2022 modeling only. Inherited accounts and the younger-spouse sole-beneficiary case are rejected because their tables are absent. The separate annual model is unchanged. Tax brackets, inflation, contribution limits and early-withdrawal penalties are not modeled here. Source: [IRS Publication 590-B](https://www.irs.gov/publications/p590b).

## Email

For Resend, verify the sending domain, create a sending-only API key restricted to that domain, and set server-only `RESEND_API_KEY`, a plain sender address in `RESEND_FROM` (for example `noreply@budgethqpro.com`), the public HTTPS `BUDGETCENTS_PUBLIC_URL`, and `BUDGETCENTS_MAIL_ENABLED=true`. The app sends through `https://api.resend.com/emails` with a stable idempotency key per message. Requests time out after 20 seconds and do not follow redirects. Keep the API key out of source control and browser builds. [Railway restricts SMTP to Pro and above](https://docs.railway.com/networking/outbound-networking); the HTTPS connection works on its lower-cost plans.

Alternatively leave `RESEND_API_KEY` empty and set `SMTP_URL` and a plain sender address in `SMTP_FROM`, with the same public URL and enable switch. Use `smtps://` for implicit TLS or `smtp://` with required STARTTLS. URL-encode credentials. Certificate validation is required; plaintext loopback is allowed only in tests. A Resend key selects HTTPS explicitly; a failed or incomplete Resend setup never silently falls back to SMTP.

New verification/reset/invitation messages queue when configured. A worker claims each row before sending. Old development-outbox rows never become a delivery backlog. Expired rows are not sent. Failed or ambiguous attempts are not automatically resent; request a fresh link after fixing configuration. Provider acceptance is recorded separately from inbox delivery. Delivery/bounce webhooks are not implemented.

Alert mail additionally requires verified account email, enrollment consent in Connections and email consent in that household's alert settings. Messages are generic links to authenticated Alerts, without account names, payees or amounts. The explicit real-test control targets only the current verified account address. Keep delivery off on development machines unless intentionally testing real mail.

## Android push and remote alerts

Enable the FCM API and authorize a service account for server messaging. Store its JSON only on the API server as `FCM_SERVICE_ACCOUNT_JSON`; set `BUDGETCENTS_PUSH_ENABLED=true`. Build Android with public `FIREBASE_PROJECT_ID`, `FIREBASE_APP_ID`, `FIREBASE_API_KEY`, and `FIREBASE_SENDER_ID`. Never include the private service-account JSON in an APK or repository.

Sign in on the phone, grant Android notification permission and enroll it in Connections. Opt-out/sign-out disables local display, clears local enrollment and deletes the FCM token. Remote payloads contain only a generic kind and opaque delivery-event id. The app checks sign-in and notification settings before posting a generic notification. Opening it still passes authentication/session lock and visibility checks.

When mail or push is enabled, the server checks eligible member alerts every minute. A remote copy requires in-app delivery, household channel consent, channel enrollment, a visible target, and a condition generated after enrollment. Quiet hours, snooze, read/resolved state and membership are rechecked. One remote row exists per person/condition/channel. Crashes and ambiguous failures are not automatically resent; an attempted row can remain unproven after a crash. Expired FCM tokens are removed.

`GET /api/notifications/remote-history` distinguishes queued, attempted, accepted, failed, cancelled and delivered. Provider acceptance has `provenDelivered=false`. Only an authenticated recipient's Android posting receipt supplies device evidence; it does not prove reading. SMTP inbox receipts are absent. FCM data messages can be delayed by power-saving or a force-stopped app. Web push and SMS remain unimplemented. Older message-test sinks remain explicitly simulated.

## Supabase and hosting

Budget HQ Pro owns authentication and runs a Node API. Server-side `DATABASE_URL` can point to Supabase PostgreSQL; this does not migrate the app to Supabase Auth, Storage or Realtime. Keep these tables inaccessible to the public Data API: disable that API for a dedicated project, or use a non-exposed schema with reviewed permissions. Never expose the database password or service-role key in clients. Review migrations/backups before using a real database. Do not repurpose unrelated projects without a migration plan.

The API needs persistent receipt files, Tesseract/Poppler, HTTPS and a running process for workers. Node does not automatically read `.env`: export environment values, or run `node --env-file=.env --import tsx apps/api/src/server.ts` from the repository root. Gradle reads Firebase values from the build environment.

## Remaining service integrations

Direct e-filing, automated savings transfers, SMS/web push and staffed coaching appointments require separate service integrations. Live consumer card issuance, monitoring enrollment and catalog coverage depend on connected programs and participating providers. Supported provider clients and manual workflows are described above.

## Activity and setup checks

Connections separates provider settings from enrollment and service delivery.
Specialist valuations require RentCast or MarketCheck settings. Photo identification
requires a configured vision model. Review the proposed identity, variant and
condition before saving an estimate. Retailer listings show asking prices.

The Windows encrypted helper reads up to 90 days of SimpleFIN activity. It
holds corrections to recognized IDs and ambiguous accounts for review. Shared
refresh and encrypted-device refresh remain separate.

Coinbase saves bounded activity cursors and Crypto.com Exchange saves unfinished
time windows. Browse saved history shows 50 events per page after archival on
refresh. Replacing the connection or disconnecting it removes archived activity.
Older data already dropped by earlier releases requires provider availability.

Bitcoin address activity uses [Blockstream confirmed history](https://github.com/Blockstream/esplora/blob/master/API.md).
Solana uses [finalized signatures](https://solana.com/docs/rpc/http/getsignaturesforaddress).
These are manual public lookups. They send an address to the provider and do
not post ledger entries. Ethereum and token lookups still show balances only.
