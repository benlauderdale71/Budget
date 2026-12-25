# GitHub Actions efficiency baseline and release procedure

Audit: December 10, 2026 (Central). Repository: benlauderdale71/Budget. Four current workflow files were inspected. GitHub Actions history returned 53 run records between November 25 19:10 UTC and December 11 04:06 UTC. Durations below are measured from run_started_at to updated_at, not invoiced minutes; no per-step runner timestamps or account billing totals were accessible.

| Historical workflow | Runs | Failed | Elapsed minutes |
|---|---:|---:|---:|
| Verify web and API | 24 | 5 | 115.88 |
| Build iOS and widgets | 15 | 2 | 81.57 |
| Publish Android APKs | 8 | 0 | 2.77 |
| Stage Android Preview for local signing (retired) | 1 | 0 | 1.58 |
| Build unsigned Android preview 1.4.0 (retired) | 1 | 0 | 4.02 |
| Build unsigned Android preview 1.3.0 (retired) | 1 | 0 | 5.20 |
| Verify household import release (retired) | 3 | 2 | 6.27 |
| Total | 53 | 9 | 217.29 |

All visible runs had attempt 1. Repeated new PR revisions, not workflow rerun attempts, caused the observed repeats: 15 iOS checks on one finance-expansion branch (8 also ran web/API); 4 crypto wallet checks (3 failures), 3 merchant-category checks, 3 Plaid import checks. All active workflows were single-job; no Windows runners, matrix builds, automatic native Android compilation, or active schedules existed. No stored Actions artifacts were returned. Cache usage and billing access were unavailable. Repository metadata shows public visibility; standard hosted public-repo runs may be free, so elapsed resource savings are not an account-level invoice estimate.

## Active configuration

- Verify web and API: keep PR gate, skip drafts, cancel superseded PRs, classify changes using first-parent merge diff with conservative full fallback. Web-only builds/test:unit avoid redundant web typecheck and unaffected API/domain tests. Shared/API changes still run full cross-workspace tests and schema/integration checks. Docker builds occur for dependency/CI/container changes or explicit full milestone verification. Node downloads use lockfile-keyed npm caching, OCR packages only install if absent. Full manual verification retains the entire original regression and container test plus vulnerability audit. Security-only manual and weekly Monday advisory audit do not install or compile the application. The weekly audit is new and justified by changing advisory data; no additional schedules.
- Build iOS and widgets: manual only, retain existing Wallet CSV check, both unsigned schemes, and simulator install/launch. Cancel superseded diagnostic runs per ref; require native verification before merging relevant native changes.
- Package signed iOS app: stays manually dispatched on default branch, existing signing environment and secrets; serialize signing without cancellation, temporary IPA retention 7 days. Upload option unchanged.
- Publish Android APKs: preserve automatic publishing only when a signed APK is deliberately added/changed under downloads/android on main, or via manual dispatch. Script-only/workflow-only changes no longer publish. Existing signature validation and Releases assets unchanged; 10-minute timeout and non-cancelling release group. No Android compilation workflow is reintroduced.
- Production: Railway remains independent, Dockerfile and PostgreSQL unchanged; do not trigger deployment for CI/docs-only changes. Promote tested app changes through the existing production service, healthcheck and backup process. Full manual/local checks before a release candidate is deployed; no migration cancellation. No new infrastructure or runner purchase.

## Estimated savings (not measured after change)

Measured history is 217.29 elapsed minutes (all seven historical workflow names). For a comparable work window, illustrative optimized workload: 8–12 consolidated Linux PR checks at 3–5 min each, 1–2 full native verifications at 5–10 min, 1–2 full release gates at 5–7 min (reuse if already full), 8 existing release publication jobs at about 0.35 min and 2–3 security-only jobs at 0.5–1 min. This gives approximately 38–100 elapsed minutes, or 54–82% less across all historical work. The avoidable automatic iOS executions alone fall from 15 to 1–2 (87–93% fewer); routine Docker duplication is removed. The upper target depends on batching and native change frequency. No account billing estimate or achieved post-change reduction is claimed.

## Operations

Use Actions > Verify web and API > Run workflow > full for a formal web/API release candidate; security for advisory-only checks. Use Actions > Build iOS and widgets > Run workflow for necessary native verification; use Package signed iOS app for distribution. For Android build locally using the existing Gradle signing instructions; publish a verified APK under downloads/android on main or run Publish Android APKs manually. Use a new versionCode; never commit signing material. Do not spend on new runners or Railway environments for verification. Self-hosted runners are not recommended for untrusted PRs in this public financial application repository; a trusted existing local development machine can run tests without exposing secrets.

Review Actions history monthly: workflow counts and duration by name, failed revisions, cancellation counts, macOS runs, artifact/cache sizes and any paid usage in GitHub billing. Compare the same time window, not different workloads. Configure an account billing warning/budget only through the account owner's authorized billing settings; never raise a limit without approval. Preserve all published Releases; temporary caches/artifacts may expire per policy. Do not automatically retry failing tests. If a full candidate gate already passed on an identical tree, use that result. Check the Railway production deployment and /api/health separately; verify a disposable household when the release touches ledger or access logic.
