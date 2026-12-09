# Model traceability, LESP evaluation and Task 2 readiness

**Issues:** #39 (S2-13), #56 (S3-09)
**Prepared by:** Efe Genc
**Revision:** Sprint 3 — 9 December 2026 (review draft; outstanding model checks in section 6)

This document traces the stakeholder requirements of Use Case 2 to the strategic and operational models, the executable implementation recorded in the Sprint 3 repository snapshot and the available testing evidence. It evaluates the legal, ethical, social and professional (LESP) implications of the design and identifies components suitable for reuse in Task 2.

## 1. Scope and evidence

Functionality A covers checkout, stock and fulfilment validation, order preparation and payment handoff. Functionality B covers sandbox card validation, simulated payment, commission and producer allocation, order confirmation, stock deduction and notifications. Product listing, registration, real payments, actual weekly settlements, paid-order refunds and physical fulfilment are not implemented within this scope.

- [Strategic Dependency model (editable source)](../Diagrams/iStar-models/iStar-strategic-dependency-model.txt)
- [Strategic Rationale model (image)](../Diagrams/iStar-models/i-strategic-rationale-model.png)
- [Strategic BPMN](../Diagrams/Merged%20BPMN.bpmn)
- [Operational checkout BPMN](../Diagrams/Customer%20checkout%20and%20order%20preparation.bpmn)
- [Operational payment BPMN](../Diagrams/S2-04_Payment_and_Order_Confirmation_Operational.bpmn)
- [Camunda Forms](../forms/) and [implementation](../src/)
- [Functional scope](two-major-functionalities-scope.md) and [integration guide](integrated-marketplace.md)
- [Issue #55 test matrix and defect log](s3-08-testing-and-defects.md), [automated test output](evidence/issue-55/automated-test-results.txt) and [integrated test results](evidence/issue-55/integrated-test-results.json)

`scripts/deploy-marketplace.js` deploys exactly the two operational BPMNs and the seven Forms in `forms/` (four checkout Forms and three payment Forms). The other payment diagrams in `Diagrams/` (`s2-09-test-payment.bpmn` and `BRFN-S2-11-*.bpmn`) are earlier sprint deliverables kept for history; they are not part of the final executable system.

The recorded 5 December test pass contains 189 successful automated tests and 11 successful Camunda integration scenarios. The latter executed both operational models with seven Forms, real worker execution and simulated HTTP services. User tasks were completed through the API; screenshots support the execution evidence but are not a full usability or accessibility test. IT references below refer to the IDs in the Issue #55 test matrix. The 16 source-file SHA-256 values in the integration report match the reviewed repository archive after accounting for LF/CRLF line endings. This establishes the correspondence of those recorded source files to the test evidence, not the status of subsequent local edits or unlisted files. The strategic BPMN is not deployed by the integration script.

## 2. Traceability for Use Case 2

A = checkout operational BPMN; B = payment operational BPMN. SD arrows express dependence (depender to dependee), not necessarily the direction of data transmission. SR links below are based on visual inspection of the image, not validation of an editable source. Strategic BPMN labels refer to the revised diagram shown during the Sprint 3 review; the saved revised source and PNG still require final checking.

| ID | Stakeholder requirement (case study) | i* SD / SR | Strategic BPMN | Operational BPMN | Implementation and verification |
| --- | --- | --- | --- | --- | --- |
| T1 | Single and multi-vendor checkout (p.2) | SD: Multi-vendor order processed; SR: Create producer orders, Multi-vendor orders coordinated | Check stock, 48h rule and review checkout; Create order + producer parts | A: Make main order; Make each producer's order; Send orders to the payment steps | `create-marketplace-order`, `create-producer-order`, `handoff-payment`; `orderId`, `producerOrders`; IT-01 demonstrates a multi-producer order. |
| T2 | Requested quantities must be available (p.1) | SD: Up-to-date stock; SR: Check stock | Check stock, 48h rule and review checkout | A: Check items and stock amounts; availability decision; amend basket; final stock recheck | `validate-stock`, `revalidate-stock`; `brfn-checkout-amend.form`, `brfn-checkout-stock-recovery.form`; IT-01 and IT-11 demonstrate amendment and prevention of order creation after stock changes. |
| T3 | Delivery or collection arrangements per supplier (p.2) | SD: Delivery/collection details; SR: Confirm order & choose fulfilment | Review suppliers and confirm; BRFN checkout review; delivery/collection handover | A: Find producers and delivery/collection choices; Choose delivery or collection for each producer; validate choices | `prepare-fulfilment`, `validate-fulfilment`; `brfn-checkout-fulfilment.form`; IT-01 and IT-10. Physical handover is outside automated scope. |
| T4 | Producers need at least 48 hours of preparation (p.1–2) | SD: Order details (48h ahead); SR: Notify parties and the order details dependency | BRFN: Check stock, 48h rule and review checkout; Producer: Review confirmed order and allocation | A: Check the choices and 48-hour preparation time; B: Send each producer its confirmed order + allocation | `validate-fulfilment` is implemented; IT-01 checks rejection at 24 hours and acceptance at 72 hours. Component tests check 47h59m rejection and exactly 48h acceptance. The rule is checked during checkout; this does not guarantee 48 hours from a later payment confirmation. |
| T5 | Simple checkout with low administrative effort (p.1) | SD: Low Admin Effort; SR: Order through BRFN marketplace, Convenience, Review basket | Customer review and confirmation; one checkout journey | A: Check the order — confirm, change or cancel | `brfn-checkout-review.form`, `checkoutDecision`; IT-01 demonstrates review and confirmation; IT-07 demonstrates cancellation at review; IT-09 and IT-10 demonstrate earlier cancellation routes. Usability has not been formally measured. |
| T6 | Customer payment (p.2) | SD: Payment for the order; SR: Submit payment, Take simulated payment | Process sandbox payment; Retry payment; Close any pending orders | B: Enter sandbox test card details; Submit payment details; card and payment decisions; retry/cancel | `form_2.form`, `form_1.form`; `c-submit`, `b-attempt`, `b-request`, `c-cancel`, `b-close`; IT-01, IT-02, IT-03, IT-06 and IT-08. Simulated payment only. |
| T7 | External payment service interaction (p.2) | SD: Payment Request, Payment Result; SR: Accept test payment request, Return approved/declined/unavailable outcome | Test Payment pool; payment request and same-attempt reconciliation | B: Request sandbox payment; Receive payment result; wait and query original attempt | `b-request`, `b-query`, `sandbox-service.js`; `paymentAttemptId`, `paymentStatus`; IT-04 shows recovery after an outage and worker restart without a second charge. |
| T8 | Secure payment (p.2) | SD: Secure payment; SR: Payment security, Take simulated payment | Process sandbox payment; retry and cancellation routes | B: Request card validation; Test card valid?; persist attempt ID; payment result and recovery | `b-request-card-validation`, `b-notify-card-check-failed`, `b-attempt`; `cardCheckId`, `testCardToken`, `paymentAttemptId`; IT-02, IT-04, IT-06 and IT-08. These controls demonstrate prototype safeguards, not production security certification. |
| T9 | 5% commission and correct producer amounts (p.2) | SD: Weekly Payment, Transparent financial records; SR: Calculate 5% commission | Commission annotation on Confirm orders, update stock and notify | B: Calculate 5% commission and producer allocations | `b-commission`, `calculate-commission.mjs`; `commissionTotalInPence`; IT-01 records £16.00 total and £0.80 commission. Actual weekly settlements remain outside scope. |
| T10 | Producers receive their orders (p.1–2) | SD: Order details (48h ahead); SR: Notify parties, Prepare assigned orders | Producer specific order message; Review confirmed order and allocation | B: Send each producer its confirmed order + allocation; producer review shown as a non-executable participant | `b-producer`, `producer-notifications.js`, `producerNotificationResults`; IT-01 and IT-05 confirm two producer notifications and recovery of a temporary failure. The local inbox is simulated; physical preparation is not automated. |
| T11 | Stock updated following a sale (p.2) | SD: Up-to-date stock; SR: Check stock; producer stock availability maintenance | Confirm orders, update stock and notify | B: Update inventory without duplicate deduction | `b-inventory`, `payment-follow-up.js`, persistent inventory receipts; IT-01 confirms remaining stock, IT-02/IT-04 demonstrate successful recovery, IT-03/IT-08 demonstrate unchanged stock on unpaid cancellation. |
| T12 | Protect personal and payment data (p.2) | SD: Data protection; SR: Privacy of customer data | Not separately detailed at this level | A: collect basket and fulfilment choices; B: sandbox test tokens; restricted task outputs; per-producer message | Saved order data is authoritative; payment uses test tokens, order and attempt IDs; `c-submit`, `b-producer`, `sandbox-service.js`. IT-06 verifies invalid test card rejection, not data-protection compliance. No formal privacy/security assessment or production access-control verification is claimed. |

### 2.1 Additional Sprint 3 requirements

| ID | Requirement | Strategic link | Operational / implementation evidence | Limitation |
| --- | --- | --- | --- | --- |
| T13 | Cancel checkout before order creation (#49) | SD: Multi-vendor order processed, Low Admin Effort; strategic BRFN cancellation path | A: Cancel checkout? gateways and review decision; `cancelCheckout`, `checkoutDecision`; IT-07, IT-09, IT-10 record no orders or payment processes. | Customer cancellation is not separately shown in the strategic Customer pool. |
| T14 | Prevent duplicate effects during retries and recovery | SD: Payment Result, Secure payment; strategic same-attempt reconciliation | B: persist attempt ID, query original attempt, update inventory without duplicate deduction; IT-02, IT-04, IT-05; component duplicate-request tests and direct handoff-handler repetition. | The tested paths support the safeguards; not every duplicate or concurrent request was triggered independently through Camunda. |

### 2.2 Implementation reference map

| Function | Repository implementation |
| --- | --- |
| Stock and revalidation (T2, T11) | `src/stock-validation.js`, `src/stock-source.js`, `src/camunda-stock-worker.js` |
| Fulfilment (T3–T4) | `src/camunda-fulfilment-worker.js`, `src/camunda-validate-fulfilment-worker.js` |
| Order creation and state (T1, T13) | `src/order-creation.js`, `src/order-store.js`, `src/camunda-order-worker.js` |
| Payment handoff, validation and recovery (T6–T8, T14) | `src/payment-integration.js`, `src/payment-audit.js`, `src/sandbox-service.js` |
| Commission, stock deduction and notifications (T9–T11) | `src/calculate-commission.mjs`, `src/payment-follow-up.js`, `src/producer-notifications.js` |
| Shared worker and deployment | `src/camunda-marketplace-worker.js`, `scripts/deploy-marketplace.js` |

### 2.3 Assessment requirement coverage

| Assessment aspect | Model and implemented evidence | Limitation |
| --- | --- | --- |
| User interaction | A: amendment, fulfilment, review, stock recovery Forms; B: payment, retry and confirmation Forms | API-based integrated tests do not establish accessibility or user satisfaction. |
| Automated processing and business decisions | A: stock, 48-hour rule, order creation; B: card/payment decisions, commission, inventory | Unresolved exceptions may need human intervention. |
| Interface and service integration | `handoff-payment`; payment and card-check messages; simulated HTTP payment and producer notification services | Local services and test data only. |
| Data processing | Saved orders, payment attempts, producer allocations, inventory and notification results in SQLite | A shared production persistence and access-control design is needed. |
| Exception handling | IT-01–IT-11 cover stock changes, amendments, cancellations, decline, invalid card, retry limit, outage and notification recovery | Exact boundary cases and some duplicate requests were tested at component level. |

## 3. Model consistency review

The strategic BPMN is a high-level business model; the operational BPMNs provide executable detail. The following distinctions keep the models aligned without implying that all wider stakeholder goals have been implemented.

| Model | Sprint 3 review outcome | Outstanding action / limitation |
| --- | --- | --- |
| Strategic BPMN | Checkout now explicitly includes the 48-hour rule; payment no longer implies reservation; successful follow-up includes stock update; payment retry returns to payment rather than order creation; producer reviews confirmed order and allocation. | The Customer pool shows the main purchase path but lacks an explicit cancellation exit. Cancellation is modelled in the BRFN pool (*Leave* and *Cancel* → *Close any pending orders* → *Purchase cancelled*) and in detail in the operational models. Agree whether to add an explicit Customer cancellation outcome or record the abstraction with the model owner. The Producer path *Can fulfil? → No* is a manual business step that is not automated in Task 1. |
| i* SD | Four actors and their stakeholder dependencies retained. Weekly Payment and wider case-study goals remain legitimate requirements, even where not implemented in Task 1. | The reviewed editable SD source still labels the actor *BFRN Marketplace*. This is a minor naming inconsistency, not a change in actor identity or behaviour. Correct it and export both source and image if the team agrees; the correction is not claimed as completed. |
| i* SR | Core checkout, payment, commission, notification and producer goals are represented. Visual inspection did not establish a confirmed direction mismatch, but the Sprint 2 concern about *Delivery/collection details* and *Payment Request* remains open until the shared dependencies are checked against the editable SR source with its author. | BRFN's 48-hour validation and post-payment inventory update are not explicit as separate SR tasks; both are represented in the operational BPMNs and code. Only the SR image is available in the reviewed repository. Request the editable source and agree whether to add these elements with its author; completion is not yet confirmed. |
| Operational checkout | Stock recovery, amendment, fulfilment validation, checkout cancellation, final recheck, order split and handoff are consistent with the tested paths. | The handoff is modelled as a send task to the payment diagram. The worker starts both payment processes through the Camunda REST API with the order ID as business ID, with persisted start records to prevent duplicate starts. If acceptance cannot be established, a `PAYMENT_HANDOFF_UNCERTAIN` incident requires reconciliation. This explains the plain start events in the payment processes. |
| Operational payment | Card validation, same-order retry, cancellation acknowledgement, same-attempt reconciliation, commission, inventory and per-producer notifications are represented. | DEF-01 remains open for clarification (provisional low severity). Permanent failures and paid-stock shortages require operational intervention. Non-executable provider and producer pools describe external behaviour rather than deployed Camunda processes. |

#### Strategic BPMN changes shown during Sprint 3 review

| Model | Before | After | Reason |
| --- | --- | --- | --- |
| Strategic BPMN | *Reserve stock / test payment* | *Process sandbox payment* | No stock is reserved; stock is rechecked before order creation and deducted after payment. |
| Strategic BPMN | *Check stock and review checkout* | *Check stock, 48h rule and review checkout* | The 48-hour rule is checked by the system (`validate-fulfilment`), not by producers. |
| Strategic BPMN | Producer *Check stock and 48 hour lead time* | Producer *Review confirmed order and allocation* | Producers receive orders that are already checked, as in the operational producer pool. |
| Strategic BPMN | *Confirm orders and notify* | *Confirm orders, update stock and notify* | Inventory is deducted once after successful payment (`b-inventory`). |
| Strategic BPMN | *Review again* returned to checkout and order creation | *Retry payment* loops back to *Process sandbox payment*; the unused gateway was removed | A retry uses the same order; no new order is created. |

The above changes were observed in the edited strategic diagram. Confirm that the saved `.bpmn` and exported PNG contain the same revision before committing. The SD naming correction is a proposed follow-up, not a completed change.

The previous Sprint 2 statement that `validate-fulfilment` was not implemented is superseded by the current implementation and tests. The stock policy is now explicit: no reservation during checkout or payment, final recheck before order creation, deduction after successful payment. If stock disappears before deduction after payment, the system requires manual reconciliation (`PAID_STOCK_REVIEW_REQUIRED`). It does not automatically refund the order.

### 3.1 Service vulnerability and exception handling

BRFN depends on the Payment Service for the payment result. A confirmed decline allows a new attempt against the same order, up to the configured retry limit (three payment attempts by default; invalid test card checks do not themselves create payment attempts). An unknown outcome is different: the system waits and queries the original attempt ID instead of creating a new charge. If the provider explicitly reports that the attempt is absent, the same original ID can be resubmitted. The normal payment timer defaults to 30 seconds; the isolated integration tests use one second. IT-04 records one successful simulated charge after recovery. If the outcome cannot be resolved, the order remains awaiting payment; cancellation as an unpaid order is not permitted while payment is unknown. This protects financial consistency but can delay the customer and requires monitoring and a manual escalation policy.

An uncertain payment-process start can raise `PAYMENT_HANDOFF_UNCERTAIN`. Producer messages are retried individually; IT-05 shows recovery for `farm-b` without repeating payment or inventory deduction. A permanent notification failure still requires intervention.

### 3.2 Dependencies outside Use Case 2

| Dependency | Wider business scope |
| --- | --- |
| Product listings, Label food information, Accurate product information | Product listing (Use Case 1) |
| Notify about food safety issues, Safe and traceable food | Food safety and traceability (Use Case 3) |
| Food miles information, Surplus discounts, Recipes and farm stories | Sustainability and community features |
| Reach more customers, Reliable supply, Simple to use, Easy Product Search, Order prepared and handed over | Wider marketplace goals and physical fulfilment |

These requirements are retained in the strategic analysis but are not treated as completed Task 1 functionality.

## 4. Legal, ethical, social and professional evaluation

### Legal

| Consideration | Design decision and evidence | Remaining risk and action |
| --- | --- | --- |
| UK GDPR / Data Protection Act 2018 (ICO, n.d.) | T12: checkout uses basket/fulfilment data and demo identifiers; payment uses sandbox tokens. Payment Form outputs are restricted and producer messages contain their own items, arrangement and allocation. | Data minimisation reduces exposure but does not establish compliance. Real accounts, addresses and order records require lawful processing, access control, retention rules, secure transport and storage, and an assessment of producer access. The local inbox is not an authenticated production service. |
| Consumer information and cancellation (Great Britain, 2013; GOV.UK, n.d.) | T3, T5, T6: review Form shows items, prices, total and producer arrangements; customers can change or cancel before payment. | A production consumer checkout requires applicable trader information, all charges, cancellation terms and a durable confirmation. The exception to the ordinary cancellation right for rapidly deteriorating goods does not remove other consumer rights. Paid-order refunds and disputes need a separate policy. Business customers may have different contractual rights. |
| Food allergen information (Food Standards Agency, 2026) | The wider Label food information and Safe and traceable food dependencies: product listing and accurate food information are relevant to safe purchasing. | Required allergen information for distance sales must be available before purchase and at delivery. Current checkout does not demonstrate this. Task 2 must obtain reliable producer-supplied data, present it before purchase and provide it at handover. |
| Payment account data (PCI SSC, n.d.) | T6–T8: sandbox tokens, validation before payment, persistent attempt IDs and simulated services; no real card data is requested by the payment Form. | PCI DSS is a payment security standard, not proof of legal compliance. Production payment should use an appropriate provider and assess applicable PCI DSS scope, security and authentication; the local simulation must not be used to process real cards. |

### Ethical

| Consideration | Design decision and evidence | Evaluation and action |
| --- | --- | --- |
| Fair and transparent producer payments | T9: 5% commission and producer allocations calculated using integer monetary units; IT-01 confirms £0.80 commission for a £16.00 order. | Correct calculation supports fairness but does not guarantee fair settlement. Actual payouts, statements, refunds and dispute resolution need auditable reconciliation and agreed business rules. |
| Avoid financial harm | T7–T8: persistent attempt IDs and querying the original payment attempt protect against repeat charges; IT-02 and IT-04 support this. | Avoiding duplicate charges takes priority over rapid checkout completion when payment is unknown. Provide clear status and escalation to customers rather than falsely reporting failure or success. |
| Fair allocation of stock | T2, T11: final stock recheck and idempotent post-payment deduction. | No reservation avoids holding stock indefinitely but leaves a race between checkout and payment. Paid-stock shortage requires manual resolution; agree responsibilities and refund policy before production. |

### Social

| Consideration | Design decision and evidence | Evaluation and action |
| --- | --- | --- |
| Accessibility and digital inclusion (W3C, 2024) | T5: structured Forms, producer-specific choices, validation messages and explicit cancellation options reduce complexity. | Extra steps can burden customers with limited digital confidence. Review keyboard navigation, visible focus, labels, error identification and screen-reader behaviour against WCAG 2.2; include customer and producer usability tests. No WCAG conformance is claimed. |
| Small producer participation | T1, T10: one customer checkout splits orders by producer and sends each producer relevant information. | This may reduce administration and support access to a wider market, but has not been measured with real users. Provide accessible producer interfaces and reliable notification alternatives rather than assuming all producers use digital tools comfortably. |

### Professional

| Consideration | Design decision and evidence | Evaluation and action |
| --- | --- | --- |
| Reliability and accountability (BCS, n.d.) | Persistent orders, attempts, audit events and notification IDs support investigation; IT-04 and IT-05 exercise recovery. | Assign ownership for incidents, unresolved payments and failed notifications. Set escalation thresholds, monitoring, access-controlled logs and recovery procedures. |
| Competence and integrity | Issue #55 records 189 passing automated tests, 11 integration scenarios, evidence and DEF-01. | Passing tests do not establish absence of all defects. The customer-side `cardValid` remains false after a successful retry in the observed scenario, while the marketplace value is true; clarify intended semantics, correct if necessary and regression-test. Record remaining coverage gaps. |
| Responsible development and maintainability | Shared component interfaces, separate simulation service, version control and model traceability support reuse. | Coordinate changes with implementation owners, preserve test evidence, acknowledge AI and other external assistance, and distinguish verified behaviour from intended behaviour. |

## 5. Task 2 integration and reuse

The Task 1 prototype provides reusable process orchestration and business logic, rather than a production-ready application. The following is a proposed integration approach; final architecture and requirements need team agreement.

| Reusable Task 1 component | Reuse in Task 2 | Conditions / gaps |
| --- | --- | --- |
| Checkout and payment BPMNs | Retain workflow orchestration and alternative paths | Deploy compatible versions and adapt application interfaces; preserve message correlation and state transitions. |
| Checkout Forms and validation | Reuse interaction requirements, errors and decision rules; adapt Forms to the final UI where necessary | Authenticate customers, use trusted catalogue data, collect required fulfilment information, perform accessibility and usability tests. |
| `stock-validation.js`, `stock-source.js`, fulfilment workers | Reuse availability and 48-hour business rules | Connect to live catalogue and inventory; review concurrency, timing and policy for stock shortages. |
| `order-creation.js`, `order-store.js`, `workflow-store.js` | Reuse order splitting, identifiers, persistence contracts and state rules | Decide shared database ownership, schema migration, transactions, authentication and recovery. Preserve idempotency. |
| `payment-integration.js`, `payment-audit.js` | Reuse payment orchestration, attempt IDs, reconciliation and audit concepts | Retain the sandbox for Task 2 unless its brief permits another approach. Any later production provider integration requires secure configuration, authenticated callbacks, provider-specific idempotency and an agreed refund policy. |
| `calculate-commission.mjs`, `payment-follow-up.js` | Reuse financial calculation and post-payment follow-up logic | Validate rounding and business rules, add actual settlement and financial reporting where required. |
| `producer-notifications.js` | Reuse producer-specific message structure and deduplication | Add authenticated producer interfaces, reliable delivery, retry and escalation mechanisms. |
| `sandbox-service.js` | Reuse for development, integration tests and demonstrations | Keep isolated from production payment and notification services. |
| Automated and Camunda integration test scripts | Use as regression tests for retained behaviour | Extend tests to real application interfaces, accessibility, authorisation, concurrency, permanent failures and any newly integrated use cases. |

### Shared data and integration prerequisites

- Checkout hands off saved `orderId`, trusted `amountInPence` and producer orders. Customer and marketplace payment processes use the same order identity.
- Customer payment/cancellation/confirmation messages correlate by `orderId`; card validation by `cardCheckId`; provider payment and status results by `paymentAttemptId`.
- Canonical order states are `awaiting_payment`, `confirmed` and `cancelled`. Unknown payment is not a confirmed decline.
- Producer notification results are collected per producer order. Repeated requests must not create duplicate orders, charges, inventory deductions or messages.
- Task 2 needs a consistent interface contract, authenticated customer/producer identities, authoritative product and stock data, secure service configuration, deployment instructions and agreed responsibility for reconciliation.

The final Task 2 architecture should be assessed against its own brief before committing to these integration choices. Reuse is conditional on matching requirements and retaining the tested business rules.

## 6. Outstanding review and acceptance criteria

| Issue #56 acceptance criterion | Evidence / current status |
| --- | --- |
| Models match final executable paths including applicable exceptions | **Partially verified.** Section 3 records the strategic edits shown, operational paths reviewed and outstanding SD/SR and customer-cancellation questions. |
| Traceability links stakeholder and assessment requirements to models and implementation | **Documented for review.** Sections 1–2 connect stakeholder requirements, models, job types, Forms and recorded test evidence. |
| LESP specific to design choices and limitations | **Documented for review.** Section 4 links design decisions to risks, evidence and actions. |
| Reusable Task 1 components and Task 2 prerequisites documented | **Documented for review.** Section 5 proposes reuse subject to the Task 2 brief and group agreement. |
| Updated models open/render and are included in the repository | **Pending final verification.** Both operational BPMNs are present in the reviewed archive; their hashes correspond to the integration evidence after line-ending conversion. The revised strategic diagram was inspected visually, but its saved source and PNG have not yet been checked together. The SD source and image are present in the archive; the SR editable source is missing. |

### Actions before closure

- Efe: check the saved strategic BPMN and matching PNG in Camunda Modeler, confirm the retry loop and agree how to represent the Customer cancellation outcome.
- Efe / SD owner: confirm whether the minor actor naming correction is made; if changed, export both SD source and image.
- SR owner, coordinated by Efe: provide the editable SR source, check the outstanding dependency directions and agree whether to represent the 48-hour and inventory-update responsibilities explicitly. Record the outcome, including any agreed deferral.
- Payment implementation owner, coordinated under Issue #55: clarify DEF-01 and record the fix/retest or agreed follow-up. No resolution is claimed here.
- Efe: review the document and references, verify the final changed files, record teammate agreement and commit the reviewed artefacts. Do not claim closure of #56 until the acceptance criteria are satisfied or remaining differences are explicitly agreed.

No new operational test run is claimed for this documentation update. The test results are those recorded in Issue #55 on 5 December 2026. If executable files change, assess the affected tests and rerun them before relying on the earlier results.

## References

BCS (n.d.) *BCS Code of Conduct*. Available from: https://www.bcs.org/membership-and-registrations/become-a-member/bcs-code-of-conduct/ [Accessed 9 December 2026].

Food Standards Agency (2026) *Allergen guidance for food businesses*. Updated 17 July 2026. Available from: https://www.gov.uk/government/publications/allergen-guidance-for-food-businesses/allergen-guidance-for-food-businesses [Accessed 9 December 2026].

Great Britain (2013) *The Consumer Contracts (Information, Cancellation and Additional Charges) Regulations 2013*, SI 2013/3134. Available from: https://www.legislation.gov.uk/uksi/2013/3134/part/2/chapter/1/made [Accessed 9 December 2026].

GOV.UK (n.d.) *Online and distance selling*. Available from: https://www.gov.uk/online-and-distance-selling-for-businesses [Accessed 9 December 2026]. See also *Accepting returns and giving refunds: the law*: https://www.gov.uk/accepting-returns-and-giving-refunds.

Information Commissioner's Office (ICO) (n.d.) *A guide to the data protection principles*. Available from: https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/data-protection-principles/a-guide-to-the-data-protection-principles/ [Accessed 9 December 2026].

PCI Security Standards Council (PCI SSC) (n.d.) *PCI Data Security Standard (PCI DSS)*. Available from: https://www.pcisecuritystandards.org/standards/pci-dss/ [Accessed 9 December 2026].

World Wide Web Consortium (W3C) (2024) *Web Content Accessibility Guidelines (WCAG) 2.2*. Available from: https://www.w3.org/TR/2024/REC-WCAG22-20241212/ [Accessed 9 December 2026].

## Contribution and assistance record

ChatGPT helped me structure and write some parts of this md document.
