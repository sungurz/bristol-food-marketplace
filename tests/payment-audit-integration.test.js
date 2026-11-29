import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { createWorkflowStore, initialiseInventory } from '../src/workflow-store.js';
import { createMarketplaceOrder, createProducerOrder } from '../src/order-creation.js';
import { prepareFulfilmentVariables } from '../src/camunda-fulfilment-worker.js';
import { createSandboxServer } from '../src/sandbox-service.js';
import { createIntegrationHandlers, savedOrder, savedProducerOrders } from '../src/payment-integration.js';
import { confirmPaidOrder } from '../src/payment-follow-up.js';
import { readPaymentAudit } from '../src/payment-audit.js';

const products = JSON.parse(await readFile(new URL('../examples/stock-catalogue.json', import.meta.url), 'utf8'));
const producerOptions = JSON.parse(await readFile(new URL('../examples/producer-fulfilment-options.json', import.meta.url), 'utf8'));
const basket = { items: [{ producerId: 'farm-a', productId: 'apples', quantity: 2 }, { producerId: 'farm-b', productId: 'bread', quantity: 1 }] };
const now = () => new Date('2026-11-29T10:00:00Z');

async function setup(t, { persistent = false, customServer } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'brfn-audit-'));
  const database = persistent ? join(directory, 'workflow.sqlite') : ':memory:';
  let store = createWorkflowStore({ database });
  const provider = createWorkflowStore({ database: persistent ? join(directory, 'provider.sqlite') : ':memory:' });
  initialiseInventory(store, products);
  const prepared = prepareFulfilmentVariables({ basket, products, producerOptions, stockValidation: { canCheckout: true } });
  const order = await createMarketplaceOrder({ ...prepared, basket, products, checkoutId: 'audit-checkout', customerId: 'AUDIT-CUSTOMER',
    checkoutDecision: 'confirm', stockValidation: { canCheckout: true }, fulfilmentValidation: { isValid: true },
    fulfilmentSelections: prepared.producers.map(({ producerId }) => ({ producerId, fulfilmentMethod: 'collection', scheduledFor: '2026-12-03T10:00:00Z' })) }, { store, now });
  for (const producer of prepared.producers) await createProducerOrder({ orderId: order.orderId, producer }, { store });
  const server = customServer ? customServer(store) : createSandboxServer({ store: provider });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sandboxUrl = `http://127.0.0.1:${server.address().port}`;
  const publications = [];
  const client = { async post(path, body) { publications.push({ path, body }); return {}; } };
  const makeHandlers = () => createIntegrationHandlers({ store, client, sandboxUrl, now });
  let handlers = makeHandlers();
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    store.close(); provider.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { get store() { return store; }, get handlers() { return handlers; },
    restartWorkerStore() { assert.notEqual(database, ':memory:'); store.close(); store = createWorkflowStore({ database }); handlers = makeHandlers(); },
    provider, server, database, order, publications };
}
async function attempt(ctx, scenario = 'approve', jobKey = 'submission-1') {
  const variables = { orderId: ctx.order.orderId, testCardToken: 'test-card-valid', testScenario: scenario };
  Object.assign(variables, await ctx.handlers['c-submit']({ jobKey, variables }));
  Object.assign(variables, await ctx.handlers['b-attempt']({ jobKey: 'attempt-' + jobKey, variables }));
  return variables;
}
const current = (ctx, v) => ctx.store.get(`integration-attempt:${v.paymentAttemptId}`);
const history = (ctx, v) => readPaymentAudit(ctx.store, v.paymentAttemptId);
const receipt = (ctx) => ({ orderId: ctx.order.orderId, amountInPence: ctx.order.amountInPence,
  paymentStatus: 'succeeded', paymentAttemptId: 'component-race-attempt', paymentReference: 'SIM-COMPONENT-RACE', paymentProvider: 'simulated' });
function assertConsistent(ctx, expected) {
  const order = savedOrder(ctx.store, ctx.order.orderId);
  assert.equal(order.orderStatus, expected);
  const parts = savedProducerOrders(ctx.store, order);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((part) => part.producerOrderStatus === expected));
}

test('outage error and unknown outcome survive SQLite reopen and final recovery', async (t) => {
  const ctx = await setup(t, { persistent: true });
  const variables = await attempt(ctx, 'outage');
  await ctx.handlers['b-request']({ jobKey: 'request-1', variables });
  const originalHistory = history(ctx, variables);
  const error = originalHistory.find((event) => event.paymentStatus === 'unknown' && event.error);
  assert.equal(error.error.code, 'SANDBOX_HTTP_503');
  assert.equal(error.httpStatus, 503);
  assertConsistent(ctx, 'awaiting_payment');
  ctx.restartWorkerStore();
  assert.deepEqual(history(ctx, variables), originalHistory);
  await ctx.handlers['b-query']({ jobKey: 'query-1', variables });
  await ctx.handlers['b-query']({ jobKey: 'query-2', variables });
  assert.equal(current(ctx, variables).paymentStatus, 'succeeded');
  const recovered = history(ctx, variables);
  assert.deepEqual(recovered.find((event) => event.sequence === error.sequence), error);
  assert.ok(recovered.some((event) => event.action === 'provider_result_recorded' && event.paymentStatus === 'succeeded'));
  assert.deepEqual(recovered.map((event) => event.sequence), recovered.map((_, index) => index + 1));
  assert.ok(recovered.every((event) => event.paymentAttemptId === variables.paymentAttemptId && event.occurredAt === now().toISOString()));
  assert.equal(ctx.store.get(`order-attempts:${ctx.order.orderId}`).length, 1);
  assert.equal(ctx.provider.list('sandbox-payment:')[0].value.simulatedChargeCount, 1);
});

test('a connection error is retained after recovery using the same reactivated job', async (t) => {
  const ctx = await setup(t);
  const variables = await attempt(ctx);
  const address = ctx.server.address();
  await new Promise((resolve) => { ctx.server.close(resolve); ctx.server.closeAllConnections(); });
  const job = { jobKey: 'same-reactivated-query', variables };
  await ctx.handlers['b-query'](job);
  const failedObservation = history(ctx, variables).find((event) => event.error?.code === 'SANDBOX_CONNECTION_ERROR');
  assert.ok(failedObservation.error.message);
  assert.equal(failedObservation.paymentStatus, 'unknown');
  await new Promise((resolve) => ctx.server.listen(address.port, '127.0.0.1', resolve));
  await ctx.handlers['b-query'](job);
  const events = history(ctx, variables);
  assert.deepEqual(events.find((event) => event.sequence === failedObservation.sequence), failedObservation);
  assert.ok(events.some((event) => event.requestId === job.jobKey && event.action === 'provider_result_recorded' && event.paymentStatus === 'succeeded'));
  assert.ok(events.some((event) => event.action === 'missing_attempt_resubmitted' && event.httpStatus === 404));
  assert.equal(ctx.provider.list('sandbox-payment:').length, 1);
  assert.equal(ctx.provider.list('sandbox-payment:')[0].value.simulatedChargeCount, 1);
});

test('duplicate observations deduplicate audit entries and never submit another payment', async (t) => {
  const ctx = await setup(t);
  const variables = await attempt(ctx);
  const job = { jobKey: 'same-job', variables };
  await ctx.handlers['b-request'](job);
  await ctx.handlers['b-request'](job);
  const before = history(ctx, variables);
  await ctx.handlers['b-request'](job);
  assert.deepEqual(history(ctx, variables), before);
  assert.equal(before.filter((event) => event.action === 'attempt_created').length, 1);
  assert.equal(before.filter((event) => event.action === 'provider_result_recorded').length, 1);
  assert.equal(ctx.provider.list('sandbox-payment:')[0].value.simulatedChargeCount, 1);
});

test('decline and customer retry retain separate histories on the same saved order', async (t) => {
  const ctx = await setup(t);
  const declined = await attempt(ctx, 'decline');
  await ctx.handlers['b-request']({ jobKey: 'decline-request', variables: declined });
  const original = history(ctx, declined);
  assertConsistent(ctx, 'awaiting_payment');
  const approved = await attempt(ctx, 'approve', 'submission-2');
  await ctx.handlers['b-request']({ jobKey: 'approve-request', variables: approved });
  assert.notEqual(approved.paymentAttemptId, declined.paymentAttemptId);
  assert.equal(ctx.store.list('order:').length, 1);
  assert.deepEqual(history(ctx, declined), original);
  assert.equal(history(ctx, approved).at(-1).paymentStatus, 'succeeded');
  assert.equal(ctx.provider.list('sandbox-payment:').reduce((sum, { value }) => sum + value.simulatedChargeCount, 0), 1);
});

test('a mismatched provider result is audited without storing its untrusted body', async (t) => {
  const ctx = await setup(t, { customServer: () => createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      orderId: 'wrong-order', paymentStatus: 'succeeded', secret: 'UNTRUSTED-BODY-MARKER',
    }));
  }) });
  const variables = await attempt(ctx);
  await assert.rejects(ctx.handlers['b-request']({ jobKey: 'mismatch', variables }), { code: 'PAYMENT_RESULT_MISMATCH' });
  assert.equal(history(ctx, variables).at(-1).error.code, 'PAYMENT_RESULT_MISMATCH');
  assert.equal(current(ctx, variables).paymentStatus, 'pending');
  assertConsistent(ctx, 'awaiting_payment');
  const serialized = JSON.stringify(history(ctx, variables));
  assert.ok(!serialized.includes('UNTRUSTED-BODY-MARKER'));
  assert.ok(!serialized.includes('test-card-valid'));
});

test('a late unknown response is audited without overwriting the final success', async (t) => {
  let releaseFirst, firstReceived;
  const received = new Promise((resolve) => { firstReceived = resolve; });
  let requests = 0;
  const ctx = await setup(t, { customServer: (store) => createServer((request, response) => {
    const result = { ...store.list('integration-attempt:')[0].value, paymentStatus: 'succeeded', paymentReference: 'SIM-CONCURRENT' };
    if (++requests === 1) {
      releaseFirst = () => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...result, paymentStatus: 'unknown', paymentReference: null }));
      firstReceived();
    } else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  }) });
  const variables = await attempt(ctx);
  const older = ctx.handlers['b-query']({ jobKey: 'older', variables });
  await received;
  await ctx.handlers['b-query']({ jobKey: 'newer', variables });
  releaseFirst();
  await older;
  assert.equal(current(ctx, variables).paymentStatus, 'succeeded');
  const ignored = history(ctx, variables).find((event) => event.action === 'late_result_ignored');
  assert.equal(ignored.requestId, 'older');
  assert.equal(ignored.fromStatus, 'unknown');
  assert.equal(ignored.paymentStatus, 'succeeded');
});

test('confirmation winning first prevents a later cancellation from splitting saved order states', async (t) => {
  const ctx = await setup(t);
  confirmPaidOrder(receipt(ctx), { store: ctx.store, now });
  await assert.rejects(ctx.handlers['b-close']({ variables: { orderId: ctx.order.orderId } }), { code: 'PAYMENT_OUTCOME_UNRESOLVED' });
  assertConsistent(ctx, 'confirmed');
});

test('cancellation winning first prevents a later confirmation from splitting saved order states', async (t) => {
  const ctx = await setup(t);
  await ctx.handlers['b-close']({ variables: { orderId: ctx.order.orderId } });
  assert.throws(() => confirmPaidOrder(receipt(ctx), { store: ctx.store, now }), { code: 'ORDER_NOT_PAYABLE' });
  assertConsistent(ctx, 'cancelled');
});

test('simultaneous confirmation and cancellation serialize across two SQLite connections', { timeout: 20000 }, async (t) => {
  // Deliberately conflicting component callbacks: no pending/successful attempt
  // is seeded. A normal persisted successful attempt already blocks b-close.
  for (let round = 0; round < 6; round++) {
    const ctx = await setup(t, { persistent: true });
    const gate = new SharedArrayBuffer(4);
    const workerSource = `
      const { parentPort, workerData } = await import('node:worker_threads');
      const { createWorkflowStore } = await import(workerData.storeModule);
      const { confirmPaidOrder } = await import(workerData.followUpModule);
      const { createIntegrationHandlers } = await import(workerData.integrationModule);
      const store = createWorkflowStore({ database: workerData.database });
      parentPort.postMessage({ ready: true });
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      try {
        if (workerData.operation === 'confirm') confirmPaidOrder(workerData.receipt, { store });
        else await createIntegrationHandlers({ store, client: {} })['b-close']({ variables: { orderId: workerData.receipt.orderId } });
        parentPort.postMessage({ status: 'completed' });
      } catch (error) { parentPort.postMessage({ status: 'rejected', code: error.code, message: error.message }); }
      finally { store.close(); }
    `;
    const workers = ['confirm', 'cancel'].map((operation) => {
      const worker = new Worker(workerSource, { eval: true, workerData: { operation, gate, database: ctx.database,
        receipt: receipt(ctx), storeModule: new URL('../src/workflow-store.js', import.meta.url).href,
        followUpModule: new URL('../src/payment-follow-up.js', import.meta.url).href,
        integrationModule: new URL('../src/payment-integration.js', import.meta.url).href } });
      t.after(() => worker.terminate());
      let markReady, markDone, fail;
      const ready = new Promise((resolve) => { markReady = resolve; });
      const done = new Promise((resolve, reject) => { markDone = resolve; fail = reject; });
      worker.on('message', (message) => message.ready ? markReady() : markDone(message));
      worker.on('error', (error) => { markReady(); fail(error); });
      worker.on('exit', (code) => { if (code) { markReady(); fail(new Error('Worker exited with code ' + code)); } });
      return { worker, ready, done };
    });
    await Promise.all(workers.map(({ ready }) => ready));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0, 2);
    const results = await Promise.all(workers.map(({ done }) => done));
    assert.equal(results.filter((result) => result.status === 'completed').length, 1);
    assert.ok(['ORDER_NOT_PAYABLE', 'PAYMENT_OUTCOME_UNRESOLVED'].includes(results.find((result) => result.status === 'rejected').code));
    assertConsistent(ctx, savedOrder(ctx.store, ctx.order.orderId).orderStatus);
    assert.ok(['confirmed', 'cancelled'].includes(savedOrder(ctx.store, ctx.order.orderId).orderStatus));
    await Promise.all(workers.map(({ worker }) => worker.terminate()));
  }
});
