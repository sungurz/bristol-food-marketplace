# Sprint 3 - Stock checks and successful-payment follow-up

Kaan's issues: [#48](https://github.com/sungurz/bristol-food-marketplace/issues/48) and [#53](https://github.com/sungurz/bristol-food-marketplace/issues/53). Updated 29 November 2026.

Status: implemented and tested locally on `sprint-3/stock-and-payment-follow-up`, based on main `cc29c7a`. These changes have not been pushed or submitted. The full operational models are now connected and tested locally; use the [current integrated setup guide](integrated-marketplace.md). Team review and publication remain.

## What changed

The [checkout diagram](../Diagrams/Customer%20checkout%20and%20order%20preparation.bpmn) keeps the existing layout and adds a fresh stock check after the customer confirms, before any order is created. The [image](../Diagrams/Customer%20checkout%20and%20order%20preparation.png) matches it.

Kaan approved this stock rule on 29 November: if stock changed while the customer was choosing arrangements or reviewing the order, return to basket amendment. Recheck the amended basket, rebuild its producer choices and quote, and ask for confirmation again. Broken stock data takes the existing recovery/cancel route. No order is created while the recheck fails.

After confirmed successful payment, the follow-up worker confirms the saved main and producer orders, deducts every purchased quantity once, and notifies each producer about its own order. Failed notifications are recorded and retried without repeating stock deductions. A repeated successful-payment signal reuses the saved records.

## Files and connections

| File/task | Job or responsibility |
|---|---|
| `src/camunda-stock-worker.js` | `validate-stock` and the new `revalidate-stock`; both reload trusted inventory |
| `src/workflow-store.js` | Shared SQLite transactions for orders, inventory, payment receipts and notification records |
| `src/payment-follow-up.js` | Confirmation, inventory deduction and producer notification logic |
| `src/camunda-follow-up-worker.js` | Existing payment-diagram job names: `b-confirm`, `b-inventory`, `b-producer` |
| `src/producer-notifications.js` | Local demonstration inbox or a configured HTTP receiver |
| `scripts/brfn-state.js` | Initialise, inspect and change trusted demonstration stock |
| `scripts/check-sprint3-camunda.js` | Repeatable checks in a running Camunda engine |
| `tests/payment-follow-up.test.js` | Success, rejection, duplicates, restarts, competing orders and notification recovery |

The stock, fulfilment-preparation and order workers can all use `BRFN_STATE_DB`. Without it, the older file/HTTP stock and file-order modes remain available for Sprint 2 component demonstrations. The Sprint 3 follow-up requires the shared database; mixing separate stock sources would make checks disagree with deductions.

## Running the local components

Use Node.js **22.13 or later**; verified here with **24.22.3**. SQLite comes from Node's built-in `node:sqlite` module. No npm package installation is needed. See [Node's SQLite documentation](https://nodejs.org/api/sqlite.html).

Run commands from the repository root. Start Camunda 8 Run and confirm `http://localhost:8080/v2/topology` responds. The tested engine was 8.10.9.

In PowerShell, choose a runtime database outside the repository and initialise it:

```powershell
$env:BRFN_STATE_DB = Join-Path $env:LOCALAPPDATA 'BRFN/workflow.sqlite'
node scripts/brfn-state.js init
node --test
```

Initialisation reads `examples/stock-catalogue.json`, or `STOCK_FILE` if configured. Running `init` again preserves existing inventory; it does not restore sold stock. Existing Sprint 2 file-based orders are not imported automatically. Start a fresh demonstration checkout with every worker using the same database.

In **each** worker terminal, first set that same `BRFN_STATE_DB` line, then run the relevant command:

```powershell
node src/camunda-stock-worker.js
node src/camunda-fulfilment-worker.js
node src/camunda-validate-fulfilment-worker.js
node src/camunda-order-worker.js
node src/camunda-follow-up-worker.js
```

Each command needs its own terminal. `CAMUNDA_REST_URL` defaults to `http://localhost:8080/v2`; use `CAMUNDA_TOKEN` where the engine requires authentication. `.env.example` lists optional settings. Do not set `STOCK_URL` together with `BRFN_STATE_DB`.

Deploy the checkout BPMN **together with all four** `forms/brfn-checkout-*.form` files because those forms use deployment binding. The process ID remains `Process_1pnlr6v`. Give every new checkout a unique `checkoutId`, a `customerId` and its basket. For the complete journey, use `camunda-marketplace-worker.js` and the separate simulated HTTP service as documented in the current integrated guide. The five commands above remain available for individual component demonstrations.

Inspect persistent outcomes with:

```powershell
node scripts/brfn-state.js show
```

## Handoff to Ahmet and Gokdeniz

Keep the existing three tasks in the payment diagram and run the follow-up worker for their job types. The success branch must provide these trusted variables:

```json
{
  "orderId": "the existing saved order ID",
  "amountInPence": 1600,
  "paymentStatus": "succeeded",
  "paymentAttemptId": "the successful attempt ID",
  "paymentReference": "the provider's successful payment reference",
  "paymentProvider": "simulated"
}
```

`sandbox` is also accepted as a provider. These are worker/provider outputs, not editable Form fields. The amount must equal the saved order. Reusing a successful payment identity for another order, or reporting a different successful payment for an already-paid order, stops for reconciliation.

1. `b-confirm` loads the saved order and its producer orders, records the correlated successful payment and persists confirmed statuses. It uses the existing commission function to retain matching producer allocations.
2. `b-inventory` checks the saved purchased quantities against current inventory. It commits all deductions, one order-level receipt and the outgoing producer messages in one transaction. A repeat sees the receipt and skips deduction.
3. `b-producer` delivers pending messages. A message contains `orderId`, `producerId`, `notificationId` and **only that producer's** `producerOrder`, including its items, arrangement and allocation. It contains no other producer's order or payment/card details.

`orderStatus` remains the agreed overall-state name. The worker also returns `inventoryUpdated`, `inventoryDeduction`, `producerNotificationResults`, `followUpStatus` and `followUpError`. Do not add output mappings that discard the values the next task needs.

Ahmet should use `createWorkflowStore({ database })` for the shared order store when connecting his integration worker. It has the same `get`/`setIfAbsent` interface used by order creation, plus transactions for follow-up. The existing order worker selects it automatically when `BRFN_STATE_DB` is set. Agree any broader order-state changes under #50 before changing these names.

The integrated worker now supplies `handoff-payment`, `b-record`, `b-commission`, `b-customer`, payment request/query/retry and cancellation handlers, while reusing the original component functions. Both operational models passed the full integration checks described in the current guide.

## Notifications and recovery

With no `PRODUCER_NOTIFICATION_URL`, the receiving component is a **local demonstration inbox**, persisted in the database and visible with `brfn-state.js show`. This demonstrates delivery to another component; it does not send email or contact real producers.

For HTTP delivery, configure a trusted receiver URL and optionally `PRODUCER_NOTIFICATION_TOKEN`. Each request uses the stable `notificationId` as its `Idempotency-Key` header. The receiver must save/deduplicate that ID and acknowledge it with:

```json
{ "notificationId": "the exact incoming notificationId", "status": "accepted" }
```

The receiver must return the same acknowledgement when a request is repeated. An acknowledgement can be lost after delivery; the same ID prevents a second delivery on retry. Sender records alone cannot guarantee this for an arbitrary external service that ignores the key.

A failed delivery is saved as `failed`, with its attempt count. Other producers' deliveries are still attempted. The worker fails the Camunda job with its retry count reduced by one and a two-second backoff. Already-delivered messages are skipped. When retries reach zero, the incident requires attention: restore the receiver, then retry the existing job in Operate. Do not start a new payment or clear the deduction/message records.

There is no stock reservation during checkout. The approved recheck reduces the interval before payment, but another purchase can still consume stock afterwards. If an already-paid order cannot be deducted, `PAID_STOCK_REVIEW_REQUIRED` pauses it for manual reconciliation. No quantity becomes negative, no partial deduction or producer notification is committed, and payment is not retried or silently undone. Resolving that paid-order exception is a team operational decision, not an automatic refund policy.

## Repeatable checks and actual results

```powershell
node --test
node scripts/check-sprint3-camunda.js
```

The engine check uses temporary stock/order databases and unique job/process names so it does not consume the team's active jobs. It deploys a copy of the actual checkout with its real forms. It also deploys a small **test-only** process for the three follow-up tasks, using controlled simulated successful/declined payment results. It cancels its remaining instances and removes temporary databases afterwards. No test diagram is added to the submitted diagram folders.

Earlier component verification on 29 November 2026. [Recorded local results and source hashes](evidence/sprint3-stock-follow-up-results-2026-11-29.json):

| Check | Result |
|---|---|
| Existing and new automated tests | 160 passed; no failures |
| Five apples requested; basket corrected to two apples and one bread | Revalidated and reached order creation/payment handoff |
| Stock reduced while the customer reviewed | Returned to amendment; no order was created before correction |
| Unavailable producer removed from the basket | Producer choices rebuilt; only the remaining producer order was created |
| Basket Form tested through its interface | Quantity edits and item removal saved correctly; errors displayed |
| Invalid trusted inventory at final recheck | Recovery/cancel reached; no order/payment created |
| Successful two-producer follow-up, then duplicate success | One deduction, two isolated producer inbox entries; remaining quantities 1 and 3 |
| Producer notification outage | Camunda job failed with retries, then completed without another stock deduction |
| Declined result sent to follow-up | Rejected; no inventory or notification effects |
| Two operating-system processes buying competing stock | One deduction succeeded; the other paused for paid-stock review; no overselling |
| HTTP receiver accepted a message but its reply was lost | Stable ID reused; receiver retained one delivery per producer |

This older check script covers the component version. The [current complete integration check](integrated-marketplace.md) now demonstrates both operational models, including payment retry, outage reconciliation and customer confirmation. Its separate evidence record contains 175 passing automated tests and eight end-to-end runs; teammate review and GitHub issue closure are separate.

Source requirements were checked directly in `Task 1 - Use Cases.pdf` (Use Case 2), `Case Study - v2.pdf` and the Task 1 assessment brief in the project's Source Documents folder.
