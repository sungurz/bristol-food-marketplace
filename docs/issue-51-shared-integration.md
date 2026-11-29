# Issue 51: shared payment recovery and saved order states

This update covers [issue #51](https://github.com/sungurz/bristol-food-marketplace/issues/51) and backlog item S3-04. It builds on Kaan's [PR #61](https://github.com/sungurz/bristol-food-marketplace/pull/61) at `13be499a59bf850023ce934032063c2fd1053dc8`.

## What the handoffs establish

Kaan's connected implementation already loads the real checkout/order and producer orders from one SQLite database. Payment, commission, confirmation, inventory and producer notifications use those saved records. Its integrated marketplace worker replaces the older individual workers for this journey.

Ahmet's [PR #62](https://github.com/sungurz/bristol-food-marketplace/pull/62) documents a race in the earlier file-based worker. The shared SQLite implementation in #61 serializes these transitions. The four SQLite regression tests from #62 at `e8f47f8790884566b5618c5aab78027ed1b73183` ran alongside this update in an isolated checkout. All 189 tests passed. The compatibility check applies to those four tests on the shared implementation. The team still needs to decide how to carry the regression test from #62 into the integrated branch.

| Event | Main order and both producer orders | Payment attempt |
|---|---|---|
| Order created | `awaiting_payment` | No charge yet |
| Decline | Stay `awaiting_payment` | Save `declined`; customer may create a new attempt |
| Unknown/outage | Stay `awaiting_payment` | Query/recover the original attempt; block unpaid cancellation |
| Final success | Confirm together in one SQLite transaction | One saved successful payment |
| Unpaid cancellation | Cancel together in one SQLite transaction | No confirmed or unresolved payment allowed |

Repeated follow-up reuses saved receipts. Inventory deduction and producer message IDs are persisted. Confirmation and cancellation cannot each commit half of the order state.

## Local changes for issue 51

Kaan's second handoff correctly identifies that the latest attempt status overwrites earlier uncertainty. The new `src/payment-audit.js` keeps separate timestamped, sequenced observations in the same workflow database: attempt creation, provider calls, outcomes, HTTP/connection errors, result rejection and reuse. A recovered success therefore retains the earlier unknown/error record.

State updates and their audit outcomes commit in one transaction. Identical observations from a repeated job are deduplicated; a different outcome from that same reactivated job is retained. The audit includes order ID, attempt ID, trusted amount, operation, reference and error details, without copying the test-card token or untrusted response body. These are application audit records, not a tamper-proof accounting system.

The existing confirmation/cancellation handlers and both BPMN diagrams remain unchanged. The engine checker now additionally verifies and exports the retained outage audit. There is no automatic reconstruction of history for attempts completed before this patch.

## Verification and its limits

| Check | Result |
|---|---|
| Pinned PR #61 baseline, Node 24.22.3 | 176 tests passed here |
| Patched version, same runtime | 185 tests passed here; 0 failures |
| New outage/error tests | Unknown/error retained after database reopen and recovery; same attempt, one simulated charge |
| Same-job reactivation | Both original error and later success retained |
| Duplicate/decline/retry/mismatch/late reply | Audit and payment state checks passed |
| Confirmation/cancellation | Both ordered cases plus six concurrent races across separate SQLite connections passed |
| Kaan's saved Camunda report | Reports 11 passing scenarios on the baseline; not a fresh patched run |
| Patched live Camunda run | All 11 scenarios passed on Gokdeniz's Mac, completed 2026-11-29T21:25:33.744Z; all 16 reported source hashes match this patch |

The saved baseline report's source hashes match the reviewed code and models. Three Form hashes match after converting repository LF line endings to Windows CRLF. This explains the byte differences; it is not a difference in Form content.

The automated tests use actual SQLite and an actual local HTTP simulation. Their Camunda client is a test double. Gokdeniz subsequently ran both `node --test` (185 passed, 0 failed, Node 26.13.1) and the live engine checker on his Mac. The engine report is saved as [issue-51-shared-camunda-results.json](evidence/issue-51-shared-camunda-results.json). It was extracted from his uploaded Terminal output, with Markdown formatting normalized; its 16 source hashes were independently matched to the reviewed files. The original file generated on his Mac remains the canonical engine output.

The engine outage result retains the original HTTP 503 error, intermediate `unknown` outcomes and final `succeeded` outcome on the same attempt, with one simulated charge. The `PRODUCER_NOTIFICATION_FAILED` log line is the checker's deliberate temporary fault; the following notification-recovery scenario passed.

## Run the isolated Camunda check on the Mac

Start Camunda 8 Run. From the patched project root, run:

```sh
node --test
mkdir -p docs/evidence
node scripts/check-integrated-camunda.js --evidence docs/evidence/issue-51-shared-camunda-results.json
```

The checker starts its own isolated workers, HTTP simulation and temporary databases. Do not start the old component workers for it. It deploys test copies of the two operational models and seven Forms, changes identifiers for isolation and uses one-second wait timers. It does not manually complete service tasks. It writes the evidence file only after all eleven scenarios pass, includes tested source hashes and outage audit, and cleans its temporary databases. Test deployments/completed run records remain in Camunda.

## Run the normal connected demonstration

Stop the old payment recovery, customer submission, card validation, commission and other individual component workers with Control-C before switching to this connected demonstration. Use a fresh shared database for the new real checkout; the old JSON demo ledger is not the shared database and is not migrated.

In terminal 1, from the patched project root:

```sh
export BRFN_STATE_DB="$HOME/brfn-data/issue51-shared.sqlite"
export CAMUNDA_REST_URL="http://localhost:8080/v2"
node scripts/brfn-state.js init
node src/sandbox-service.js
```

In terminal 2, from that same project root:

```sh
export BRFN_STATE_DB="$HOME/brfn-data/issue51-shared.sqlite"
export CAMUNDA_REST_URL="http://localhost:8080/v2"
node src/camunda-marketplace-worker.js
```

In terminal 3, from that same project root:

```sh
export BRFN_STATE_DB="$HOME/brfn-data/issue51-shared.sqlite"
export CAMUNDA_REST_URL="http://localhost:8080/v2"
node scripts/deploy-marketplace.js
node scripts/start-checkout.js
```

Use Tasklist to complete the actual checkout, choosing collection at least 48 hours ahead for both producers. The worker reads prices, amounts and order details from the saved checkout. Do not manually create payment processes using the old DEMO order IDs.

The default two-producer example totals 1600 pence: farm-a subtotal 1200, commission 60, payout 1140; farm-b subtotal 400, commission 20, payout 380. Total commission is 80 pence. This data comes from the real checkout and saved producer orders.

Inspect saved state with `node scripts/brfn-state.js show`. To inspect a payment's complete audit, replace `ORDER_ID` with the order ID printed/saved by the connected run:

```sh
node scripts/show-payment-audit.js ORDER_ID
```

The simulator derives its separate provider database from the shared database path. Preserve both files between restarts; changing filenames starts different state. Re-running `init` does not replenish sold stock. Normal payment query waits default to 30 seconds; `testScenario` can remain `outage` after the saved payment becomes `succeeded` because it records the selected simulation, not the latest outcome.

## Evidence and closure

The [evidence index](evidence/issue-51/README.md) includes the engine report, actual automated-test output, an acceptance mapping and six screenshots of this shared version. Four Terminal captures show the 185/0 test summary, the saved eleven-scenario summary, and both outage audit outcomes for the same attempt. Two Operate captures show the completed retry and outage instances, each with a confirmed order and successful payment.

The Camunda/audit screenshots display results from the completed report dated `2026-11-29T21:25:33.744Z`; they do not represent a new engine run at screenshot time. The test-summary image is a later automated-test rerun with the same 185/0 result. Source-linked JSON and tests remain the full verification record.

Review this change against the #61 branch while #61 is open. Once the team agrees on the integrated version and #61 reaches `main`, review this PR's diff against `main` before merging.
