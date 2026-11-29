# Running the connected checkout and payment processes

29 November 2026. Review branch: `sprint-3/stock-and-payment-follow-up`. See the branch/PR for GitHub publication status; formal assessment submission is separate.

See the [numbered demonstration screenshots](demo/sprint3/screenshots/) for saved views of the process.

Both operational diagrams now run together: checkout creates the saved order, starts the customer and marketplace payment processes, and passes the same order ID and trusted amount to both. The marketplace calls a separate HTTP simulation for card checks, payment and producer notifications. Existing stock, fulfilment, order creation, commission and follow-up components are reused.

## Quick start on Windows

Prerequisites: Node.js 22.13 or later and Camunda 8 Run 8.10. Tested with Node 24.22.3 and Camunda 8.10.9. No npm packages are required. Use local/simulated payment only.

Start Camunda from its extracted installation folder:

```powershell
.\c8run.exe start -disable-connectors -no-browser
```

Check `http://localhost:8080/v2/topology` responds. Run the remaining commands from this repository's root. The default local connection is `http://localhost:8080/v2`. Set `CAMUNDA_REST_URL` and `CAMUNDA_TOKEN` if your environment requires different connection details.

In terminal 1, initialise the shared inventory and start the simulated external service:

```powershell
$env:BRFN_STATE_DB = Join-Path $env:LOCALAPPDATA 'BRFN/marketplace-demo.sqlite'
node scripts/brfn-state.js init
node src/sandbox-service.js
```

In terminal 2, set the **same** database path and start the integrated worker:

```powershell
$env:BRFN_STATE_DB = Join-Path $env:LOCALAPPDATA 'BRFN/marketplace-demo.sqlite'
node src/camunda-marketplace-worker.js
```

This worker registers the jobs from both diagrams. Use it for the connected demonstration instead of simultaneously running the individual component workers.

In terminal 3, deploy both diagrams and all seven Forms together, then start a checkout:

```powershell
node scripts/deploy-marketplace.js
node scripts/start-checkout.js
```

The start command generates a new checkout ID and uses two apples from `farm-a` and one bread from `farm-b`. It prints the checkout ID and Camunda instance key. An optional JSON input file can supply a different `basket`; stock and prices still come from the trusted database.

Open [Tasklist](http://localhost:8080/tasklist). In the default local setup, sign in using the local demo account if prompted.

1. Choose delivery/collection and a time for each producer. Use **Collection** for both and a time at least 48 hours ahead; 72 hours ahead is convenient for the demonstration.
2. Review and confirm the order. Stock is checked again before orders are created.
3. Open the new payment task. Select **Valid test card** and **Approve**.
4. Read and complete the order confirmation task.
5. In [Operate](http://localhost:8080/operate), check that checkout and both payment processes completed. The saved main/producer orders should be confirmed, stock should be 1 apple and 3 breads, and there should be one producer-specific message for each producer.

The payment form and worker use test tokens, not real card details. The example total is GBP 16.00, commission GBP 0.80, and producer payouts GBP 11.40/3.80.

Inventory persists across runs. `init` never replenishes sold quantities. For another clean demonstration, choose a new database filename and use that same filename in both terminals; the simulation derives its separate persistent database from it.

## Inspecting results

In another terminal with the same `BRFN_STATE_DB`, run:

```powershell
node scripts/brfn-state.js show
```

Producer messages are received by the separate simulation service. Inspect one producer at a time:

- [Farm A inbox](http://127.0.0.1:8091/producer-inbox?producerId=farm-a)
- [Farm B inbox](http://127.0.0.1:8091/producer-inbox?producerId=farm-b)

Each message contains only that producer's items, arrangement and allocation. No email is sent. The local simulation is a development component, not a production authentication or notification service.

## Alternative and failure paths

| Scenario | How to demonstrate it | Expected result |
|---|---|---|
| Unavailable stock | Start with [the shortage basket](../examples/sprint3-stock-shortage.json), then change five apples to two or remove them | The changed basket is checked and its producer choices/quote are rebuilt |
| Invalid preparation time | Choose a time less than 48 hours ahead | Return to the arrangement form with an error; no order/payment |
| Payment declined | Choose **Decline**, then retry with **Approve** | Same order, new attempt, one successful simulated charge |
| Cancel after decline | Leave retry unchecked and complete the retry form | Overall and producer orders cancelled; no stock deduction/messages |
| Invalid test card | Choose **Invalid test card**, then retry with a valid token | No payment is attempted until the card check succeeds |
| Payment outage | Choose **Simulate outage** | Result stays unknown while the original attempt is queried, then the simulated lost reply is reconciled; no second charge |
| Retry limit | Decline three attempts | Retry becomes read-only and the unpaid order cancels when the form is completed |
| Producer notification failure | Run the integrated check below, which injects a temporary HTTP failure for `farm-b` | Record failure, retry that producer, and retain the successful payment and single inventory deduction |

To start the shortage example:

```powershell
node scripts/start-checkout.js examples/sprint3-stock-shortage.json
```

Normal payment wait timers default to 30 seconds. The automated isolated check explicitly uses one-second timers to keep its runs short.

## Automated verification

```powershell
node --test
node scripts/check-integrated-camunda.js
```

The full integration check deploys copies of the **actual two operational models and all seven Forms**, changing only process/job/message identifiers for isolation. It starts the real worker polling loop and calls the HTTP simulation. It completes customer tasks through the Camunda API, while every service task is executed by its implementation. It does not insert positive validation results or manually complete service jobs. Temporary runtime databases are removed afterwards; completed Camunda run records remain inspectable.

The latest local verification passed 176 automated tests and eleven complete engine scenarios: amendment/success (including an invalid preparation time), decline/retry, decline/cancel, outage with worker restart, notification recovery, invalid-card retry, cancellation before order creation, retry exhaustion, cancellation from amendment and arrangement forms, and a stock change between review and order creation. A further earlier successful purchase used the separate service/worker CLI entry points and ordinary process IDs. The payment forms were rendered independently to verify retry availability and the displayed order/amount.

See [recorded integration evidence](evidence/sprint3-full-integration-results-2026-11-29.json). The previous 160-test/six-scenario result describes the earlier component version; it remains a historical record.

## Component and shared-data contract

| Connection | Implementation |
|---|---|
| Checkout to payment | `handoff-payment` loads saved order data and starts `Process_1esmub3` and `Process_1hsv8ih` with the same business/order ID |
| Customer payment details | `c-submit` records a stable submission ID and publishes `PaymentDetails`, correlated by `orderId` |
| External card check | `b-request-card-validation` calls `/card-checks` and publishes `CardValidationResult`, correlated by `cardCheckId` |
| Payment attempt | `b-attempt` derives/stores one attempt per submission; retry after a decline uses a new submission |
| External payment/query | `b-request` calls `/payments`; `b-query` queries that same attempt, or safely resubmits the original ID if the service explicitly reports it absent |
| Payment outcome | `ProviderResult`/`StatusResult` carry matching `orderId`, `paymentAttemptId`, `amountInPence`, `paymentStatus`, `paymentReference` and `paymentProvider` |
| Successful follow-up | `b-record`, `b-commission`, `b-confirm`, `b-inventory`, `b-customer`, then the repeated `b-producer` task |
| Producer result collection | Each iteration returns its own `producerNotificationResult`; the model collects `producerNotificationResults` |
| Cancellation | `c-cancel`, `b-close`, `b-ack`; a paid/unknown payment cannot be closed as an unpaid cancellation |

Canonical order states remain `awaiting_payment`, `confirmed` and `cancelled`. An unknown payment leaves the order awaiting payment; its saved attempt records the uncertainty. Service workers use saved order data rather than accepting prices or stock figures from a Form. Payment user-task output mappings restrict what customer submissions can propagate.

Duplicate protection is persisted in SQLite: checkout/order identities, submission/attempt identities, provider charge records, inventory receipts and notification IDs. An older unknown result cannot overwrite a final payment result. The receiver deduplicates producer messages by their `Idempotency-Key`.

Process starts are saved per order and process ID. If a creation reply is lost, the worker searches the business ID instead of blindly creating another instance. If acceptance cannot be established, a visible `PAYMENT_HANDOFF_UNCERTAIN` incident requires reconciliation. A definitively rejected creation can be corrected and its existing job retried after deployment.

If stock disappears after successful payment, `PAID_STOCK_REVIEW_REQUIRED` still requires manual stock reconciliation. There is no automatic paid-order cancellation/refund policy. This preserves the approved no-reservation stock rule.

The connected code supports the team's #50/#51/#54/#55 work, but these local checks do not close those GitHub issues or replace teammate review, final model/LESP checks, rehearsal or contribution verification.

The integrated worker limits activation requests to four at a time, leaving capacity for Tasklist submissions and other workers on the local engine.

Efe's cancellation routes from main commit `3f3d6fa` are retained. Cancel checkout can now end the amendment or arrangement step without entering the hidden required details. Both forms render without warnings and accept cancellation without those details. The final stock recheck and orderStatus naming are also retained.
