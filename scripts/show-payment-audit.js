import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { createWorkflowStore } from '../src/workflow-store.js';
import { readPaymentAudit } from '../src/payment-audit.js';

const orderId = process.argv[2];
if (!process.env.BRFN_STATE_DB?.trim() || !orderId?.trim()) {
  console.error('Set BRFN_STATE_DB and run: node scripts/show-payment-audit.js ORDER_ID');
  process.exitCode = 1;
} else if (!existsSync(resolve(process.env.BRFN_STATE_DB))) {
  console.error('The database does not exist. Use the same BRFN_STATE_DB as the marketplace worker.');
  process.exitCode = 1;
} else {
  const store = createWorkflowStore({ database: resolve(process.env.BRFN_STATE_DB) });
  try {
    const checkoutId = store.get(`order:${orderId}`);
    if (!checkoutId) throw new Error('No saved order has this orderId.');
    const attempts = (store.get(`order-attempts:${orderId}`) ?? []).map((paymentAttemptId) => ({
      current: store.get(`integration-attempt:${paymentAttemptId}`),
      history: readPaymentAudit(store, paymentAttemptId),
    }));
    console.log(JSON.stringify({ order: store.get(`checkout:${checkoutId}`), attempts }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { store.close(); }
}
