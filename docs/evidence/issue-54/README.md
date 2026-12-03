## What the screenshots show

The `screenshots/` folder contains seven numbered captures from a local Camunda run for **S3-07 (issue #54)**. They follow a two-producer order from collection choices and basket review through a simulated payment decline, a successful retry, and the final **£10.00 order confirmation**.

The screenshots show that checkout and payment work together: after the decline, the customer could retry payment on the **same order** and receive confirmation. Screenshots **04** and **07** show the retry choice and final outcome most clearly.

The accompanying `S3-07 Full Camunda Verification.json` records all **11 passing integration scenarios**, including cancellation and outage recovery.
