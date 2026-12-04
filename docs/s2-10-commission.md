# Commission calculation and verification

`calculateCommission(producerOrders)` calculates BRFN’s 5% commission after a
successful payment. For each producer, it takes the existing subtotal in whole
pence, divides by 20 and rounds to the nearest penny, with half a penny rounding
up. It subtracts that commission from the subtotal to get the producer payout.
It returns new producer order objects with the two calculated fields and adds
the individual commissions into `commissionTotalInPence`. The original order
details are preserved in the returned objects. [Shared process data](shared-process-data/shared-process-data.md)

## Run the tests

From the folder that contains `src` and `tests`, run the following with Node.js.

```sh
node --test tests/calculate-commission.test.mjs
```

| Test case | Producer subtotals | BRFN commission | Producer payouts |
| --- | --- | --- | --- |
| Single producer | farm-a 1200p | 60p | farm-a 1140p |
| Two producers | farm-a 1200p and farm-b 400p | 80p | farm-a 1140p and farm-b 380p |
| Rounding | Two producers at 1010p each | 102p | 959p each |

The two-producer example comes from the team’s sample data. The single-producer
example uses its farm-a order on its own. The two-producer result reconciles
because 1140p + 380p + 80p = 1600p. The rounding example produces 51p per
producer because 5% of 1010p is 50.5p. [Team’s sample order](shared-process-data/order-success-.json)

## Camunda integration

The [integrated marketplace worker](integrated-marketplace.md) handles
`b-commission` after a successful payment. It reads the saved producer orders
and calculates their allocations. The confirmation step checks that the
producer subtotals match the confirmed order amount before saving each
producer's commission and payout.

The automated tests cover single-producer, multi-producer and rounding cases.
For the £16.00 checkout, the Camunda verification checks the saved payouts
of £11.40 and £3.80 and the total commission of £0.80. Together these add up
to the full order amount. See the [Camunda verification report](evidence/issue-54/S3-07%20Full%20Camunda%20Verification.json)
and [issue #52](https://github.com/sungurz/bristol-food-marketplace/issues/52).
