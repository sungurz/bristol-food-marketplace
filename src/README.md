# Source Code

## Connected worker

[camunda-marketplace-worker.js](camunda-marketplace-worker.js) registers both operational models and reuses their components. [payment-integration.js](payment-integration.js) implements the connections; [sandbox-service.js](sandbox-service.js) runs the separate HTTP simulation. See the [integrated guide](../docs/integrated-marketplace.md).

For the local Sprint 3 implementation, see [stock checks and payment follow-up](../docs/sprint3-stock-and-follow-up.md). `camunda-follow-up-worker.js` handles `b-confirm`, `b-inventory` and `b-producer`; `workflow-store.js` supplies the shared persistent transaction store. Set the same `BRFN_STATE_DB` for checkout and follow-up workers.

- [stock-validation.js](stock-validation.js): checks basket stock and returns the result as a process variable for issue #32.
- [validate-stock-cli.js](validate-stock-cli.js): run validation against a JSON file locally.
- [stock-source.js](stock-source.js): reload and validate a trusted server-side catalogue file or HTTP endpoint on every check.
- [camunda-stock-worker.js](camunda-stock-worker.js): run the `validate-stock` worker and route stock-source failures to recovery.

See the [stock-worker guide](../docs/stock-worker.md) for configuration, the current checkout contract and remaining team integration. Issue #31 records the final shared agreement.
