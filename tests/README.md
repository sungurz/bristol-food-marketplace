# Stock-validation tests

## Complete integration checks

Run `node --test` for the component tests. With Camunda running, `node scripts/check-integrated-camunda.js` exercises the two operational diagrams, seven forms and the simulated external service. See the [setup guide](../docs/integrated-marketplace.md) and [recorded scenarios](../docs/evidence/issue-55/checkout-regression-2026-12-09.json).

Sprint 3 adds `payment-follow-up.test.js` for confirmed orders, inventory, duplicate signals, restarts, concurrent purchases, producer-specific delivery and failed notifications. Run `node scripts/check-sprint3-camunda.js` for actual checkout routing and the scoped follow-up engine checks. See [the guide](../docs/sprint3-stock-and-follow-up.md) for scope and remaining team integration.

Run `node --test` from the repository root. Tests cover single-producer and multi-producer baskets, exact stock boundaries, unavailable products, incorrect producer/product pairs, repeated lines, malformed quantities and stock data, amendment, unchanged stock, and the local JSON command.

`stock-worker.test.js` also tests the worker using local HTTP servers: completion/error requests, fresh trusted stock, invalid sources, authentication headers, timeouts, retry/backoff and shutdown. All 56 component/protocol checks passed on 15 November 2026.

With an isolated Camunda engine running, `node scripts/check-stock-camunda.js` checks 8 actual engine routes. This does not edit the assessed diagram or supply missing Forms/order/payment components. See the [validation record](../docs/stock-validation-verification.md).
