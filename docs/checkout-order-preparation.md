# Customer checkout and order preparation

Issue: [#29 / S2-03](https://github.com/sungurz/bristol-food-marketplace/issues/29).

- [Editable Camunda model](../Diagrams/Customer%20checkout%20and%20order%20preparation.bpmn)
- [Diagram image](../Diagrams/Customer%20checkout%20and%20order%20preparation.png)

Kaan reports that the group approved the earlier diagram on 8 November 2026. The local Sprint 3 revision adds the stock rule approved by Kaan on 29 November: a fresh check after confirmation and before order creation. It has been deployed and tested through payment handoff; the complete operational payment flow is now connected and tested locally; see the [integrated guide](integrated-marketplace.md). See the [current implementation and verification guide](sprint3-stock-and-follow-up.md).

## Naming update - 18 November 2026

The diagram filename, process name and main-pool label now consistently identify customer checkout and order preparation. The process ID and execution settings are unchanged.

## Reading the diagram

Customer actions are in the left lane and marketplace computer tasks in the right lane.

1. Check products and requested quantities against current stock. On the amendment form, customers can change a quantity or enter zero to remove an item. Removing every item ends checkout. Any remaining items go through stock validation again.
2. Identify each producer and the supported delivery or collection choices.
3. Let the customer choose arrangements for each producer. The amendment and arrangement forms also allow cancellation before an order is created; their cancel gateways bypass further validation.
4. Validate those arrangements and the minimum 48-hour preparation time. Rejected arrangements return to the customer's choices.
5. Present the order for explicit confirmation. Changing the basket returns through stock validation; cancelling ends checkout before creating orders. Confirmation now triggers `revalidate-stock`: changed stock returns to amendment, and invalid/unavailable stock data offers recovery/cancel. Order creation requires this fresh check to pass.
6. Create the overall order, then one linked order part per producer. The three vertical bars mean parallel repetition over the `producers` list. Wait for all parts before continuing. All orders are awaiting payment.
7. Send the prepared orders to the separate payment process. The final circle ends checkout preparation, rather than confirming successful payment.

The initial stock task's interrupting boundary catches `STOCK_CHECK_UNAVAILABLE`; the final recheck catches `STOCK_RECHECK_UNAVAILABLE`. Both offer recovery or cancellation. Ordinary insufficient stock uses the normal amendment route. Other worker failures use retries and visible incidents; they must not be treated as successful work.

The empty payment pool deliberately leaves the other process's internal work to [#30](https://github.com/sungurz/bristol-food-marketplace/issues/30). That process owns payment outcomes, commission, inventory updates and producer notifications. No stock is reserved or deducted by this checkout validation step.

## Connection settings

| Task | Job type |
|---|---|
| Check items and stock amounts | `validate-stock` |
| Recheck after confirmation, before order creation | `revalidate-stock` |
| Find producers and delivery/collection choices | `prepare-fulfilment` |
| Check arrangements and preparation time | `validate-fulfilment` |
| Create overall order | `create-marketplace-order` |
| Create each producer order | `create-producer-order` |
| Send orders to payment | `handoff-payment` |

These settings must match the registered workers. The stock, preparation, fulfilment-validation and order workers are present in `src/`. The stock worker handles both check types. The integrated worker now supplies `handoff-payment` and starts the saved-order payment processes.

The four linked Form IDs are `brfn-checkout-stock-recovery`, `brfn-checkout-amend`, `brfn-checkout-fulfilment` and `brfn-checkout-review`. Their files are present in `forms/` and must be deployed together with the BPMN. Restricted output mappings keep customer responses separate from authoritative stock, prices and order identifiers.

The producer-order task repeats over `producers` using local `producer`, receives the parent `orderId` and collects local `producerOrder` results into `producerOrders`. The preparation worker must supply a nonempty list of unique producers. Creation and handoff retries must not create duplicate orders or publications.

Current shared order-state work is under [#50](https://github.com/sungurz/bristol-food-marketplace/issues/50), payment recovery under [#51](https://github.com/sungurz/bristol-food-marketplace/issues/51), and complete integration/testing under [#54](https://github.com/sungurz/bristol-food-marketplace/issues/54)/[#55](https://github.com/sungurz/bristol-food-marketplace/issues/55). The recheck policy is implemented locally. No stock reservation is made; a later paid-stock shortage pauses for reconciliation rather than overselling.

## Validation

The saved model passed BPMN 2.0 XML schema, unique-ID/reference, incoming/outgoing link and sequence-flow scope checks. All outer process steps are reachable, and stock approval, valid arrangements and explicit confirmation are required before order creation. The payment endpoint requires completed order preparation and handoff. Job types, numeric retry settings, gateway conditions/defaults and producer repetition mappings were checked.

The earlier revision was opened in Camunda Modeler 5.52.0 with 0 errors and 0 warnings. The 29 November revision imports without warnings in bpmn-js and was deployed to Camunda 8.10.9 with its real forms. Engine checks demonstrated amendment, post-confirmation stock change, producer removal, recovery/cancellation and order creation/payment handoff. Those initial checks stopped at the handoff. The later complete integration run now covers checkout through final payment outcomes and notifications; see the integrated guide for its recorded scope.

## Contribution record

Kaan drew the diagram's layout in Camunda.
