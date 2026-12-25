# Budget HQ PRO quality release — December 25, 2026

## Safety and verification

- Use a disposable local household for browser and transaction tests. Do not test writes against a user's real ledger or live banking provider.
- PR verification must pass domain, web and API builds/tests, the isolated browser smoke test and the production container build. A successful source test is not evidence of a live provider connection.
- The audit addresses the offline outbox, corrections and held bank activity, exchange partial-history visibility, money math and input validation, scoped dashboard caches and the Friday–Thursday budget view.
- A queued edit remains on this device until acknowledged. Uncertain non-idempotent operations require review against the ledger before a deliberate retry. Export waiting edits before clearing browser storage. Export files contain private data.
- Plaid normally attempts mapped accounts every six hours; wallet readers normally attempt saved connections every fifteen minutes. These are schedules, not guaranteed upstream transaction delivery. A successful fetch and latest posted transaction date are separate measures. Partial wallet history retains previous activity and is retried; a history beyond provider limits may need a statement import or additional continuation work.
- Held Plaid items remain in an account-specific review inbox outside the ledger until resolved or explicitly dismissed. Disabling/disconnecting the mapping removes that review inbox; existing ledger records stay.
- Friday–Thursday weeks show explicit weekly paycheck amounts, never infer a weekly paycheck from an old monthly total. Previous and next months are included only when their mapped account matches.
- Currency exponent fixes apply to future formatting and parsing. Do not automatically rescale historical values; reconcile affected non-USD accounts against statements before any correction.

## Release checklist

1. Confirm all CI steps and database schema creation/migration are green.
2. Back up the database and receipt volume through approved infrastructure. Verify a nonproduction restore, record schema version and test balance reconciliation.
3. Verify authenticated browser on a disposable household at desktop and mobile sizes. Validate sign-in, sign-out, navigation, activity, monthly budget and offline replay. Inspect actual signed-device releases separately.
4. Deploy the same tested commit; smoke-check the public site and monitor the bank and wallet poll summaries. Review linked accounts individually in Connections, including mapping, permissions, recent transaction date, held rows and error/next attempt.
5. Observe at least 24–48 hours of automatic operation and reconcile counts against provider statements. For a disconnected, expired or unsupported account, request the user's action; do not claim it was synced.

## Still dependent on external access or additional development

Market Pulse does not push transactions into the household ledger, and its watchlists are browser-local. Public-address wallet balance checks are not a complete historical transaction feed. Live card issuing, bureau enrollment, automatic bill negotiation, and other partner workflows require their actual provider approval and credentials. Signed Android/iOS and encrypted Windows helper verification, a real restore drill, valuation accuracy validation, and browser-session credential hardening remain separate acceptance tasks.

## Follow-up implementation and acceptance

| Finding | Work on this branch | Remaining acceptance |
| --- | --- | --- |
| 07, 16 | Overdue warnings, feed dates, warning counts and idle worker logs | Reconcile each authorized mapping with statements over 24–48 hours |
| 08, 09, 19 | Encrypted continuation, archive and paginated history, 10,013-event test | Real exchange response limits, delayed events and storage growth |
| 17 | Explicit settled cash CSV import | Verified live source, account mapping and treatment of trades |
| 18 | On-demand BTC changes and Solana signatures | Ethereum and tokens, background consent and chain reorganization handling |
| 25 | Configuration reporting for partner services | Contracts, enrollment and delivery |
| 26, 32 | Larger isolated browser suite and Android compile check | Production test household and signed native devices |
| 30 | Encrypted dashboard, cache cleanup and session change handling | Browser bearer migration and offline edit protection |
| 33 | Longer encrypted-device lookback and changed-ID holds | Trusted device and schedule verification |
| 34 | Revised platform, provider, security and Markets notes | Recheck against each deployed revision |
| 35 | Variant and duplicate URL filtering | Real completed-sale benchmarks and image accuracy |
| 36 | Local restore with receipt verification and repeat migration | Production backups, retention and provider restore drill |
| 37 | Account favorites proxy regression | Two-device sync and offline conflict acceptance |

Run the disposable recovery check with `npm run test -w @budgetcents/api -- quality-recovery`.
Before a production rollout, restore matching database and receipt backups into
an isolated environment with workers disabled. Compare account totals, pending
items, encrypted history and receipt hashes before and after migration. Record
backup identifiers and restore time. Never point the drill at a live ledger.

## Optional extended checks

After building, run `node scripts/browser-quality-smoke.mjs --all-routes` with
Chrome available through `BHQ_CHROME`. This checks signed-in navigation at
1366 and 390 pixels, encrypted dashboard persistence, uncaught exceptions,
unexpected sign-outs and page overflow. The separately hosted Markets document
requires a separate authenticated test. This sweep does not submit every form.

On Windows, `npm run encrypted-bank-sync -- self-test` checks the native profile
protection round trip without accessing a saved profile. The helper now selects
the system Windows PowerShell modules even when launched from PowerShell 7.
