# Issue 51 evidence

This evidence accompanies the issue 51 update tested on Kaan/Morpheus-1's PR #61 commit `13be499a59bf850023ce934032063c2fd1053dc8`. Team PR comparison and merge approval remain separate.

## Reports and test output

| Evidence | Result and provenance |
|---|---|
| [Live Camunda report](../issue-51-shared-camunda-results.json) | Eleven scenarios passed on Gokdeniz's Mac at `2026-11-29T21:25:33.744Z`; all sixteen source hashes matched the reviewed files |
| [Mac automated test output](automated-tests-mac.txt) | User-supplied Terminal output, Node 26.13.1: 185 tests passed, 0 failed; extracted without shell prompts or installer commands |
| [Local automated test output](automated-tests-local.tap) | Actual local TAP output, Node 24.22.3: 185 tests passed, 0 failed |
| [Camunda console output](camunda-run-output.txt) | Eleven PASS lines and the deliberately injected notification failure, extracted from the user's supplied output |
| [Verification summary](verification-summary.json) | Counts, source/attachment/image hashes, audit checks and limits of the comparison |
| [Acceptance mapping](acceptance-checklist.md) | Issue requirements mapped to tests and engine scenarios |

The live report was reconstructed from the user's uploaded Terminal output by normalizing Markdown non-breaking indentation and one escaped filename dot. The results, IDs, timestamps and hashes are retained. It is not a newly executed or invented engine run. The original JSON produced on the Mac is the canonical capture.

The outage history records an HTTP 503 and unknown outcome, then recovery to succeeded under `ATT-e9319d72b498075f6f019e5dd7d54d94`. There was one attempt and one simulated charge. The producer-notification failure was injected on purpose, and notification recovery passed.

## New screenshots of the tested version

Gokdeniz supplied these six screenshots of the tested version. The two Operate captures show the marketplace instances listed in the live report.

| Screenshot | Visible evidence |
|---|---|
| [185 automated tests passed](screenshots/s3-04-shared-tests-passed.png) | Later test rerun shows 185 tests, 185 passes and 0 failures |
| [Eleven Camunda scenarios passed](screenshots/s3-04-shared-camunda-passed.png) | Recorded report date and all eleven PASS results, displayed by reading the saved JSON |
| [Original outage error](screenshots/s3-04-shared-outage-error.png) | Sequence 3: matching order/attempt identity, unknown status, HTTP 503 and SANDBOX_HTTP_503 error |
| [Recovery of the original attempt](screenshots/s3-04-shared-outage-recovered.png) | Sequence 7: the same order/attempt succeeds via a status query; attempts and simulatedCharges both equal 1 |
| [Successful retry in Operate](screenshots/s3-04-shared-operate-retry.png) | Marketplace instance `2251799814129681` completed with `orderStatus: confirmed` and `paymentStatus: succeeded` |
| [Recovered outage in Operate](screenshots/s3-04-shared-operate-outage.png) | Marketplace instance `2251799814130691` shows the same recovered attempt as the audit, with a confirmed order and successful payment |

The Camunda/audit images display the report dated `2026-11-29T21:25:33.744Z`; they do not represent another engine run at screenshot time. The audit events occurred at `21:24:44.254Z` and `21:24:49.186Z`. Their original times, references and sequence numbers match the report. The test-summary screenshot is a later automated-test rerun, whose duration differs from the earlier complete Mac text log.

No additional screenshot is required for this review package. The report and automated tests retain the full state, retry, idempotency, cancellation and follow-up verification. The screenshots supplement that evidence rather than replacing it.
