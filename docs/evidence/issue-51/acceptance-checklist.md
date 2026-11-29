# Issue 51 acceptance evidence

The tested change covers [issue #51](https://github.com/sungurz/bristol-food-marketplace/issues/51) and [product backlog item S3-04](../../product-backlog.md#sprint-3--completion-integration-and-demonstration). S3-04 requires customer retry after a decline, a defined outage recovery path, and protection against duplicate charges.

| Issue acceptance criterion | Evidence |
|---|---|
| Declined payment offers retry and cancel and preserves correct order state | Engine `decline-then-retry`, `decline-then-cancel` and `retry-limit`; automated shared-state and competing terminal-transition tests |
| Service outage follows documented recovery without false confirmation | Engine `outage-and-worker-restart`: order stays awaiting payment while unknown, original attempt is queried after worker restart; audit retains the initial HTTP 503 and final success |
| Retried/repeated requests cannot create duplicate charges | Automated duplicate request, stable submission/attempt, same-job reactivation and outage tests; engine report records one successful simulated charge after retry/recovery |
| Successful retry proceeds once; cancellation exits cleanly | Successful engine checks assert one inventory deduction and two producer-specific notifications; cancellation checks parent/producer states, unchanged stock, no charge or notifications, and completed processes |
| Tests/demo evidence covers decline, successful retry, repeated retry and outage | 185 passing automated tests, 11 passing actual engine scenarios, source hashes and six screenshots of the tested version |

The expected work is also covered: all payments are simulated; decline and outage have separate outcomes; customer retries are bounded to three attempts by default; technical recovery retains the attempt ID; and outcomes/errors are retained in the shared SQLite audit. Confirmation, cancellation, inventory and notifications use the saved checkout/order, not unrelated manual demo fixtures.

Read the [evidence index](README.md), [live report](../issue-51-shared-camunda-results.json), and [running/state contract](../../issue-51-shared-integration.md). The nine new regression tests include six races between independent SQLite connections, plus both ordered confirmation/cancellation cases. They supplement the shared tests in Kaan's PR #61.

The four SQLite regression tests from [Ahmet's PR #62](https://github.com/sungurz/bristol-food-marketplace/pull/62) also passed in an isolated checkout with #61 and this update. The combined automated run passed all 189 tests. The test from #62 remains in Ahmet's separate PR for review.
