
# S3-08 — Testing and Defect Resolution

**Issue:** #55  
**Prepared by:** Efe Genc  
**Sprint:** 3  
**Testing date:** 5 December 2026  

## 1. Testing Objective

The objective of this testing activity was to verify the
correct operation of the two integrated BRFN marketplace
functionalities:

- Functionality A: Customer checkout and order preparation.
- Functionality B: Payment and order confirmation.

Testing covered successful execution, alternative paths,
exception handling, business rules, recovery mechanisms
and protection against duplicate processing.

## 2. Testing Environment

| Component | Configuration |
|---|---|
| Operating system | Windows |
| Development environment | Visual Studio Code |
| Node.js | 22.23.5 |
| npm | 10.9.9 |
| Process engine | Camunda 8.10.4 |
| Camunda REST API | http://localhost:8081/v2 |
| Database | SQLite |
| Payment service | Simulated HTTP payment service |
| Payment data | Sandbox test data only |

The integration tests used an isolated database for each
scenario. The payment waiting duration was reduced to
one second for testing, compared with the normal
30-second default.

## 3. Test Reproduction

The existing automated test suite was executed using:

```powershell
npm test
```

Camunda was started using:

```powershell
.\c8run.exe start --port 8081 -disable-connectors -no-browser
```

The integrated test suite was executed from the
repository root using:

```powershell
$env:CAMUNDA_REST_URL = "http://localhost:8081/v2"

node scripts/check-integrated-camunda.js --evidence "docs/evidence/issue-55/integrated-test-results.json"
```

The integration script deployed both operational BPMN
models and seven Camunda Forms, started the required
worker and simulated external service, and executed
the scenarios through the Camunda API.

Service tasks were executed by the workers rather than
being manually completed.

## 4. Automated Test Results

| Metric | Result |
|---|---:|
| Total tests | 189 |
| Passed | 189 |
| Failed | 0 |
| Skipped | 0 |
| Success rate | 100% |

The automated suite covered:

- Stock validation and basket amendment.
- Fulfilment validation and the 48-hour preparation rule.
- Marketplace and producer-specific order creation.
- Payment processing and recovery.
- Commission calculation.
- Inventory updates.
- Producer notifications.
- Duplicate-request protection.
- Database persistence and concurrent operations.

[Full automated test results](evidence/issue-55/automated-test-results.txt)

## 5. Integrated Test Matrix

| ID | Scenario | Related process elements | Expected result | Actual result | Status |
|---|---|---|---|---|---|
| IT-01 | Successful multi-producer purchase with amendment | Stock validation, amend basket, fulfilment validation, order creation, payment and confirmation | Insufficient stock is corrected and the amended purchase completes successfully | Order confirmed, £16 payment, £0.80 commission, one charge and two producer notifications | PASS |
| IT-02 | Payment decline and retry | Payment result gateway, decline notification, retry decision | Customer can retry without a duplicate charge | Two payment attempts and one successful charge | PASS |
| IT-03 | Payment decline and cancellation | Retry or cancel, close pending orders | Order cancelled without payment or inventory deduction | Order cancelled, zero charges and unchanged stock | PASS |
| IT-04 | Payment service outage and worker restart | Payment result, wait before checking again, query original attempt | Original attempt is recovered without duplicate charging | HTTP 503 recorded, original attempt recovered and one successful charge | PASS |
| IT-05 | Producer notification failure | Multi-instance producer notification activity | Failed notification can be retried without repeating other completed effects | Two producer notifications delivered; farm-b required two attempts | PASS |
| IT-06 | Invalid card and retry | Card validation, card failure notification, retry decision | Invalid card rejected before payment, followed by successful retry | Order confirmed with one successful charge | PASS |
| IT-07 | Checkout cancellation | Review order and checkout decision gateway | Checkout ends without creating orders or payment processes | Zero orders and zero payment processes | PASS |
| IT-08 | Payment retry limit | Payment attempt tracking and cancellation path | Order cancelled after the maximum permitted attempts | Three attempts, zero charges and unchanged stock | PASS |
| IT-09 | Cancellation during basket amendment | Amend basket Form and cancellation gateway | Checkout cancelled before order creation | Zero orders, payment processes and inventory deductions | PASS |
| IT-10 | Cancellation during fulfilment selection | Fulfilment Form and cancellation gateway | Checkout cancelled before order creation | Zero orders, payment processes and inventory deductions | PASS |
| IT-11 | Stock changes before order creation | Final stock recheck and amendment path | Order creation prevented when stock becomes insufficient | Stock rechecked; no orders, payment processes or inventory deductions | PASS |

**Integrated test result: 11/11 scenarios passed.**

[Full integrated test results](evidence/issue-55/integrated-test-results.json)

### 5.1 Duplicate Requests and Boundary Cases

| Scenario | Verification method | Result |
|---|---|---|
| Repeated order creation request | Automated component tests | PASS |
| Repeated payment request | Automated component tests | PASS |
| Repeated payment handoff | Integration script with direct handler invocation | PASS |
| Duplicate inventory deduction | Automated component tests and integrated outcome checks | PASS |
| Payment outage using the same attempt ID | Integrated Camunda test | PASS |
| Exactly 48-hour preparation time | Automated component tests | PASS |
| 47 hours and 59 minutes preparation time | Automated component tests | Rejected as expected |
| 24-hour preparation time | Integrated Camunda test | Rejected as expected |
| 72-hour preparation time | Integrated Camunda test | Accepted |
| Quantity equal to available stock | Automated component tests | PASS |

## 6. Defect Log

No blocking defects were identified during the executed
automated and integrated test scenarios.

### DEF-01 — Customer-side card validation variable

| Field | Description |
|---|---|
| Scenario | Invalid card followed by successful retry |
| Reproduction | Submit an invalid sandbox card, select retry, submit a valid card and inspect both completed process instances |
| Expected result | Both processes report the result of the latest completed card check. A card can pass validation and the payment can still decline. |
| Original result (5 December) | Customer process retained cardValid=false while the marketplace recorded cardValid=true |
| Customer instance | 2251799813687989 |
| Marketplace instance | 2251799813687969 |
| Severity | Low — provisional |
| Impact | Potentially misleading customer-side process data; no observed impact on payment or order confirmation |
| Status | Fixed and retested on 9 December. The decline and confirmation messages carry the marketplace's card-check result back to the customer. |
| Retest | Invalid card: customer saw false and no charge occurred. Valid retry: both processes showed true and one charge occurred. Customer instance `2251799814414551`, marketplace instance `2251799814414531`. [Camunda results](evidence/issue-55/checkout-regression-2026-12-09.json) |

The deliberately introduced payment service outage
and producer notification failure were expected test
conditions rather than unexpected application defects.
Both recovery scenarios passed.

## 7. Testing Limitations

- Customer user tasks were completed through the
  Camunda API during integration testing.
- Operate screenshots were collected by inspecting
  the completed process instances.
- Full visual usability and accessibility testing of
  the Forms was not performed during this test pass.
- Some duplicate-request and exact boundary cases
  were verified at component level rather than
  independently triggered through Camunda.
- The integration tests used simulated payment and
  notification services, not production services.
- The 9 December regression check also covers a valid card followed by a payment decline. The customer's card status stays true while payment is declined.

## 8. Visual Evidence

| Evidence | Description |
|---|---|
| [01 — Successful checkout](evidence/issue-55/01-successful-checkout.png) | Completed checkout and payment handoff |
| [02 — Customer payment](evidence/issue-55/02-successful-customer-payment.png) | Successful customer payment and confirmation |
| [03 — Marketplace payment](evidence/issue-55/03-successful-marketplace-payment.png) | Payment recording, commission calculation, inventory update and notifications |
| [04 — Payment decline and retry](evidence/issue-55/04-payment-decline-and-retry.png) | Decline notification and subsequent successful recovery |
| [05 — Payment outage recovery](evidence/issue-55/05-payment-outage-and-recovery.png) | Querying the original payment attempt and successful recovery |
| [06 — Producer notification recovery](evidence/issue-55/06-producer-notification-recovery.png) | Successful notification after two attempts for farm-b |
| [07 — Invalid card and retry](evidence/issue-55/07-invalid-card-and-retry.png) | Card rejection, retry and final confirmation |

## 9. Final Evaluation

The executed tests demonstrate successful integration
between the checkout and payment functionalities across
the tested normal, alternative and exception paths.

All 189 automated tests and 11 integrated Camunda
scenarios passed. No confirmed blocking defects were
identified in the tested demonstration paths.

The 5 December run identified DEF-01. The 9 December retest passed all 189 component tests and 12 Camunda scenarios, including removal of the entire basket before payment. In the rendered amendment form, an existing quantity can be changed or set to zero, and negative quantities fail validation.

Before closing Issue #55, the remaining integrated
duplicate-request and boundary coverage should be
reviewed against the acceptance criteria.

These testing findings provide evidence for the final
model consistency and LESP evaluation in Issue #56.


