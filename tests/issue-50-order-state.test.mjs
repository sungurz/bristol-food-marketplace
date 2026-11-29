import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createWorkflowStore } from '../src/workflow-store.js';
import { createIntegrationHandlers } from '../src/payment-integration.js';
import { confirmPaidOrder } from '../src/payment-follow-up.js';

const orderId = 'ORD-50';
const checkoutId = 'CHK-50';
const producerIds = ['farm-a', 'farm-b'];
const success = {
  orderId, amountInPence: 1600, paymentAttemptId: 'ATT-50',
  paymentStatus: 'succeeded', paymentReference: 'SIM-50', paymentProvider: 'simulated',
};

function seed(store, attemptStatus) {
  store.put('order:' + orderId, checkoutId);
  store.put('checkout:' + checkoutId, {
    orderId, checkoutId, orderStatus: 'awaiting_payment', amountInPence: 1600,
    producerParts: { 'farm-a': {}, 'farm-b': {} },
  });
  for (const [i, producerId] of producerIds.entries()) {
    store.put('producer-order:' + JSON.stringify([orderId, producerId]), {
      orderId, producerId, producerOrderId: 'PO-' + producerId,
      producerOrderStatus: 'awaiting_payment', producerSubtotalInPence: [1200, 400][i],
    });
  }
  if (attemptStatus) {
    store.put('order-attempts:' + orderId, [success.paymentAttemptId]);
    store.put('integration-attempt:' + success.paymentAttemptId, { ...success, paymentStatus: attemptStatus,
      paymentReference: attemptStatus === 'succeeded' ? success.paymentReference : null });
  }
}

async function finish(action, store) {
  if (action === 'confirm') return confirmPaidOrder(success, { store });
  return createIntegrationHandlers({ store })['b-close']({ variables: { orderId } });
}

function checkSaved(store, state) {
  const parents = store.list('checkout:').map(row => row.value);
  assert.deepEqual(parents.map(row => [row.orderId, row.orderStatus]), [[orderId, state]]);
  const parts = store.list('producer-order:').map(row => row.value);
  assert.deepEqual(parts.map(row => [row.orderId, row.producerOrderId, row.producerOrderStatus]),
    producerIds.map(id => [orderId, 'PO-' + id, state]));
}

if (!isMainThread) {
  const store = createWorkflowStore({ database: workerData.database });
  try {
    const start = once(parentPort, 'message');
    parentPort.postMessage('ready');
    await start;
    try {
      await finish(workerData.action, store);
      parentPort.postMessage({ action: workerData.action, ok: true });
    } catch (error) {
      parentPort.postMessage({ action: workerData.action, ok: false, code: error.code });
    }
  } finally {
    store.close();
  }
} else {
  for (const attemptStatus of [undefined, 'succeeded']) {
    const label = attemptStatus ? 'with a recorded success' : 'at the order-handler boundary';
    test('concurrent confirmation and cancellation ' + label, { timeout: 15000 }, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'issue-50-'));
      const database = join(dir, 'state.sqlite');
      const workers = [];
      t.after(async () => {
        await Promise.all(workers.map(worker => worker.terminate()));
        await rm(dir, { recursive: true, force: true });
      });
      const initial = createWorkflowStore({ database });
      try { seed(initial, attemptStatus); } finally { initial.close(); }
      const ready = ['confirm', 'cancel'].map(action => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { database, action } });
        workers.push(worker);
        return once(worker, 'message');
      });
      await Promise.all(ready);
      const results = workers.map(worker => once(worker, 'message'));
      for (const worker of workers) worker.postMessage('start');
      const replies = (await Promise.all(results)).flat();
      assert.equal(replies.filter(reply => reply.ok).length, 1);
      const winner = replies.find(reply => reply.ok).action;
      if (attemptStatus === 'succeeded') assert.equal(winner, 'confirm');
      const confirmed = winner === 'confirm';
      assert.equal(replies.find(reply => !reply.ok).code,
        confirmed ? 'PAYMENT_OUTCOME_UNRESOLVED' : 'ORDER_NOT_PAYABLE');
      const reopened = createWorkflowStore({ database });
      try {
        checkSaved(reopened, confirmed ? 'confirmed' : 'cancelled');
        await finish(winner, reopened);
        checkSaved(reopened, confirmed ? 'confirmed' : 'cancelled');
      } finally { reopened.close(); }
    });
  }

  for (const paymentStatus of ['pending', 'unknown']) {
    test(paymentStatus + ' leaves the parent and both producers awaiting payment', async () => {
      const store = createWorkflowStore({ database: ':memory:' });
      try {
        seed(store, paymentStatus);
        assert.throws(() => confirmPaidOrder({ ...success, paymentStatus, paymentReference: null }, { store }),
          { code: 'PAYMENT_NOT_CONFIRMED' });
        await assert.rejects(finish('cancel', store), { code: 'PAYMENT_OUTCOME_UNRESOLVED' });
        checkSaved(store, 'awaiting_payment');
      } finally { store.close(); }
    });
  }
}
