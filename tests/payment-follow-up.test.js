import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { createWorkflowStore, initialiseInventory, INVENTORY_KEY } from '../src/workflow-store.js';
import { prepareFulfilmentVariables } from '../src/camunda-fulfilment-worker.js';
import { createMarketplaceOrder, createProducerOrder } from '../src/order-creation.js';
import { validateBasket } from '../src/stock-validation.js';
import { createStockSource } from '../src/stock-source.js';
import { processStockJob, RECHECK_ERROR_CODE } from '../src/camunda-stock-worker.js';
import { confirmPaidOrder, updatePaidInventory, notifyPaidProducers, notificationKey } from '../src/payment-follow-up.js';
import { createProducerNotifier } from '../src/producer-notifications.js';
import { processFollowUpJob, runFollowUpWorker, readFollowUpConfig, FOLLOW_UP_JOB_TYPES } from '../src/camunda-follow-up-worker.js';

const products = JSON.parse(await readFile(new URL('../examples/stock-catalogue.json', import.meta.url), 'utf8'));
const producerOptions = JSON.parse(await readFile(new URL('../examples/producer-fulfilment-options.json', import.meta.url), 'utf8'));
const NOW = new Date('2026-11-29T10:00:00Z');
const now = () => NOW;
const basket = { items: [
  { producerId: 'farm-a', productId: 'apples', quantity: 2 },
  { producerId: 'farm-b', productId: 'bread', quantity: 1 },
] };

async function addOrder(store, checkoutId = 'checkout-1', items = basket) {
  const stockValidation = validateBasket(items, store.get(INVENTORY_KEY));
  const prepared = prepareFulfilmentVariables({ basket: items, stockValidation, products, producerOptions });
  const fulfilmentSelections = prepared.producers.map(({ producerId }) => ({
    producerId, fulfilmentMethod: 'collection', scheduledFor: '2026-12-03T10:00:00Z',
  }));
  const order = await createMarketplaceOrder({ ...prepared, basket: items, products,
    stockValidation, fulfilmentSelections, fulfilmentValidation: { isValid: true },
    customerId: 'CUSTOMER-TEST', checkoutId, checkoutDecision: 'confirm' }, { store, now });
  for (const producer of prepared.producers) await createProducerOrder({ orderId: order.orderId, producer }, { store });
  return { ...order, paymentStatus: 'succeeded', paymentReference: `SIM-${checkoutId}`,
    paymentAttemptId: `ATTEMPT-${checkoutId}`, paymentProvider: 'simulated' };
}
async function setup(t, database = ':memory:') {
  const store = createWorkflowStore({ database });
  t.after(() => store.close());
  initialiseInventory(store, products);
  return { store, input: await addOrder(store) };
}
function fakeClient() {
  const calls = [];
  return { calls, async post(path, body) { calls.push({ path, body }); },
    async put(path, body) { calls.push({ path, body }); } };
}
async function temporaryDatabase(t) {
  const directory = await mkdtemp(join(tmpdir(), 'brfn-sprint3-'));
  t.after(async () => {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  return join(directory, 'workflow.sqlite');
}

test('multi-producer success confirms saved orders, deducts exact stock and delivers isolated messages', async (t) => {
  const { store, input } = await setup(t);
  const confirmation = confirmPaidOrder(input, { store, now });
  assert.equal(confirmation.commissionTotalInPence, 80);
  assert.equal(store.get('checkout:checkout-1').orderStatus, 'confirmed');
  assert.ok(confirmation.producerOrders.every((part) => part.producerOrderStatus === 'confirmed'));
  assert.deepEqual(confirmation.producerOrders.map((part) => part.producerPayoutInPence), [1140, 380]);
  updatePaidInventory(input, { store, now });
  assert.deepEqual(store.get(INVENTORY_KEY).map((product) => product.availableQuantity), [1, 3]);
  const result = await notifyPaidProducers(input, { store, notify: createProducerNotifier({ store }), now });
  assert.equal(result.followUpStatus, 'completed');
  const inbox = store.list('producer-inbox:');
  assert.equal(inbox.length, 2);
  for (const { value } of inbox) {
    assert.equal(value.producerId, value.producerOrder.producerId);
    assert.equal(value.producerOrder.items.length, 1);
    assert.equal(value.producerOrder.items[0].productId, value.producerId === 'farm-a' ? 'apples' : 'bread');
    assert.equal(value.producerOrders, undefined);
    assert.equal(value.customerId, undefined);
  }
});

test('selling the final units makes the product unavailable', async (t) => {
  const { store } = await setup(t);
  const input = await addOrder(store, 'last-units', { items: [{ ...basket.items[0], quantity: 3 }] });
  confirmPaidOrder(input, { store, now });
  updatePaidInventory(input, { store, now });
  assert.equal(store.get(INVENTORY_KEY)[0].availableQuantity, 0);
  assert.equal(store.get(INVENTORY_KEY)[0].isAvailable, false);
});

test('declined, cancelled, pending and missing outcomes never confirm or deduct', async (t) => {
  const { store, input } = await setup(t);
  for (const paymentStatus of ['declined', 'cancelled', 'pending', undefined]) {
    assert.throws(() => confirmPaidOrder({ ...input, paymentStatus }, { store, now }), { code: 'PAYMENT_NOT_CONFIRMED' });
    assert.throws(() => updatePaidInventory({ ...input, paymentStatus }, { store, now }), { code: 'PAYMENT_NOT_CONFIRMED' });
    await assert.rejects(notifyPaidProducers({ ...input, paymentStatus }, { store, notify: () => assert.fail() }), { code: 'PAYMENT_NOT_CONFIRMED' });
  }
  assert.equal(store.get('checkout:checkout-1').orderStatus, 'awaiting_payment');
  assert.deepEqual(store.get(INVENTORY_KEY), products);
  assert.equal(store.list('notification:').length, 0);
});

test('incorrect amounts, missing references and reused payment identities are rejected', async (t) => {
  const { store, input } = await setup(t);
  assert.throws(() => confirmPaidOrder({ ...input, amountInPence: 1 }, { store, now }), { code: 'PAYMENT_AMOUNT_MISMATCH' });
  assert.throws(() => confirmPaidOrder({ ...input, paymentReference: '' }, { store, now }), { code: 'PAYMENT_NOT_CONFIRMED' });
  confirmPaidOrder(input, { store, now });
  assert.throws(() => confirmPaidOrder({ ...input, paymentReference: 'SECOND-PAYMENT' }, { store, now }), { code: 'PAYMENT_CONFLICT' });
  const second = await addOrder(store, 'second');
  assert.throws(() => confirmPaidOrder({ ...second, paymentReference: input.paymentReference }, { store, now }), { code: 'PAYMENT_CONFLICT' });
  assert.throws(() => confirmPaidOrder({ ...second, paymentAttemptId: input.paymentAttemptId }, { store, now }), { code: 'PAYMENT_CONFLICT' });
  assert.equal(store.get('checkout:second').orderStatus, 'awaiting_payment');
});

test('out-of-order follow-up tasks cannot deduct or notify early', async (t) => {
  const { store, input } = await setup(t);
  assert.throws(() => updatePaidInventory(input, { store, now }), { code: 'ORDER_NOT_CONFIRMED' });
  await assert.rejects(notifyPaidProducers(input, { store, notify: () => assert.fail() }), { code: 'INVENTORY_NOT_UPDATED' });
});

test('inventory shortage after payment leaves every product unchanged and requires review', async (t) => {
  const { store, input } = await setup(t);
  confirmPaidOrder(input, { store, now });
  const changed = products.map((product) => product.producerId === 'farm-b' ? { ...product, availableQuantity: 0 } : product);
  store.put(INVENTORY_KEY, changed);
  assert.throws(() => updatePaidInventory(input, { store, now }), { code: 'PAID_STOCK_REVIEW_REQUIRED' });
  assert.deepEqual(store.get(INVENTORY_KEY), changed);
  assert.equal(store.list('inventory-deduction:').length, 0);
  assert.equal(store.list('notification:').length, 0);
  assert.equal(store.get('checkout:checkout-1').orderStatus, 'confirmed');
});

test('lost notification acknowledgement and restart reuse delivery IDs without repeating effects', async (t) => {
  const database = await temporaryDatabase(t);
  let store = createWorkflowStore({ database });
  initialiseInventory(store, products);
  const input = await addOrder(store);
  confirmPaidOrder(input, { store, now });
  updatePaidInventory(input, { store, now });
  const local = createProducerNotifier({ store });
  await assert.rejects(notifyPaidProducers(input, { store, now, notify: async (payload) => {
    await local(payload);
    if (payload.producerId === 'farm-a') throw new Error('Response lost after receiving the message.');
  } }), { code: 'PRODUCER_NOTIFICATION_FAILED' });
  store.close();
  store = createWorkflowStore({ database });
  try {
    initialiseInventory(store, products);
    confirmPaidOrder(input, { store, now });
    updatePaidInventory(input, { store, now });
    await notifyPaidProducers(input, { store, now, notify: createProducerNotifier({ store }) });
    await notifyPaidProducers(input, { store, now, notify: () => assert.fail('Already delivered messages must be skipped.') });
    assert.deepEqual(store.get(INVENTORY_KEY).map((product) => product.availableQuantity), [1, 3]);
    assert.equal(store.list('producer-inbox:').length, 2);
    assert.equal(store.get(notificationKey(input.orderId, 'farm-a')).attempts, 2);
    assert.equal(store.get(notificationKey(input.orderId, 'farm-b')).attempts, 1);
  } finally { store.close(); }
});

test('simultaneous processes cannot oversell the same inventory', async (t) => {
  const database = await temporaryDatabase(t);
  const store = createWorkflowStore({ database });
  initialiseInventory(store, products);
  const first = await addOrder(store, 'one');
  const second = await addOrder(store, 'two');
  confirmPaidOrder(first, { store, now });
  confirmPaidOrder(second, { store, now });
  const execute = promisify(execFile);
  const work = (input) => execute(process.execPath, ['--input-type=module', '-e', `
    import {createWorkflowStore} from ${JSON.stringify(new URL('../src/workflow-store.js', import.meta.url).href)};
    import {updatePaidInventory} from ${JSON.stringify(new URL('../src/payment-follow-up.js', import.meta.url).href)};
    const store=createWorkflowStore({database:${JSON.stringify(database)}});
    try { updatePaidInventory(${JSON.stringify(input)},{store}); console.log('updated'); }
    catch(error) { console.log(error.code); } finally { store.close(); }
  `]);
  try {
    const results = await Promise.all([work(first), work(second)]);
    assert.deepEqual(results.map((result) => result.stdout.trim()).sort(), ['PAID_STOCK_REVIEW_REQUIRED', 'updated']);
    assert.deepEqual(store.get(INVENTORY_KEY).map((product) => product.availableQuantity), [1, 3]);
    assert.equal(store.list('inventory-deduction:').length, 1);
  } finally { store.close(); }
});

test('recheck reads changed database inventory; bad trusted data takes recovery', async (t) => {
  const database = await temporaryDatabase(t);
  const store = createWorkflowStore({ database });
  initialiseInventory(store, products);
  try {
  const loadProducts = createStockSource({ database });
  const client = fakeClient();
  const job = { jobKey: 'stock', processInstanceKey: 'instance', type: 'revalidate-stock', variables: { basket } };
  assert.equal(await processStockJob(job, { client, loadProducts }), 'allowed');
  store.put(INVENTORY_KEY, products.map((p) => ({ ...p, availableQuantity: 0 })));
  assert.equal(await processStockJob(job, { client, loadProducts }), 'amend');
  assert.equal(client.calls.at(-1).body.variables.stockValidation.canCheckout, false);
  store.put(INVENTORY_KEY, [{ producerId: 'broken' }]);
  assert.equal(await processStockJob(job, { client, loadProducts }), 'recovery');
  assert.equal(client.calls.at(-1).body.errorCode, RECHECK_ERROR_CODE);
  assert.equal(client.calls.at(-2).body.variables.stockValidation.canCheckout, false);
  } finally { store.close(); }
});

test('database rollback preserves order and inventory together', (t) => {
  const store = createWorkflowStore({ database: ':memory:' });
  t.after(() => store.close());
  initialiseInventory(store, products);
  assert.throws(() => store.transaction((tx) => { tx.put(INVENTORY_KEY, []); tx.put('partial', true); throw new Error('stop'); }), /stop/);
  assert.deepEqual(store.get(INVENTORY_KEY), products);
  assert.equal(store.get('partial'), undefined);
});

test('Camunda notification failure records retry state; retry does not repeat delivered messages', async (t) => {
  const { store, input } = await setup(t);
  const client = fakeClient();
  confirmPaidOrder(input, { store, now });
  updatePaidInventory(input, { store, now });
  const notify = createProducerNotifier({ store });
  const job = { jobKey: 'n', processInstanceKey: 'instance', type: 'b-producer', retries: 3, variables: input };
  const first = await processFollowUpJob(job, { client, store, now, notify: async (payload) => {
    if (payload.producerId === 'farm-b') throw new Error('Service unavailable.');
    await notify(payload);
  } });
  assert.deepEqual(first, { status: 'failed', retries: 2, errorCode: 'PRODUCER_NOTIFICATION_FAILED' });
  assert.equal(client.calls.at(-2).body.variables.followUpStatus, 'notification_retry_required');
  assert.equal(client.calls.at(-1).body.retryBackOff, 2000);
  const retried = await processFollowUpJob({ ...job, retries: 2 }, { client, store, now, notify });
  assert.equal(retried.variables.followUpStatus, 'completed');
  assert.equal(store.get(notificationKey(input.orderId, 'farm-a')).attempts, 1);
  assert.equal(store.get(notificationKey(input.orderId, 'farm-b')).attempts, 2);
  assert.equal(store.list('producer-inbox:').length, 2);
});

test('a lost job completion can retry inventory without deducting twice', async (t) => {
  const { store, input } = await setup(t);
  confirmPaidOrder(input, { store, now });
  const job = { jobKey: 'i', type: 'b-inventory', retries: 3, variables: input };
  await assert.rejects(processFollowUpJob(job, { store, client: { post: async () => { throw new Error('HTTP response lost'); } } }), /HTTP response lost/);
  const result = await processFollowUpJob(job, { store, client: fakeClient() });
  assert.equal(result.status, 'completed');
  assert.deepEqual(store.get(INVENTORY_KEY).map((p) => p.availableQuantity), [1, 3]);
});

test('follow-up worker polls the existing payment job names and validates configuration', async (t) => {
  const { store } = await setup(t);
  const controller = new AbortController();
  const requested = [];
  const client = { async post(path, body) {
    requested.push(body.type);
    if (requested.length === FOLLOW_UP_JOB_TYPES.length) controller.abort();
    return { jobs: [] };
  } };
  await runFollowUpWorker({ client, store, signal: controller.signal, log: () => {}, pollMs: 1 });
  assert.deepEqual(requested, FOLLOW_UP_JOB_TYPES);
  assert.throws(() => readFollowUpConfig({}), /BRFN_STATE_DB/);
  assert.throws(() => createStockSource({ database: 'state.sqlite', url: 'https://example.test' }), /cannot be combined/);
  assert.throws(() => readFollowUpConfig({ BRFN_STATE_DB: 'state.sqlite', NOTIFICATION_TIMEOUT_MS: '0' }), /positive/);
});

test('HTTP notification retries keep the same idempotency key after a lost acknowledgement', async (t) => {
  const { store, input } = await setup(t);
  const accepted = new Map();
  let loseResponse = true;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    assert.equal(request.headers['idempotency-key'], payload.notificationId);
    assert.equal(payload.producerOrder.producerId, payload.producerId);
    const previous = accepted.get(payload.notificationId);
    if (previous) assert.deepEqual(previous, payload);
    else accepted.set(payload.notificationId, payload);
    if (loseResponse && payload.producerId === 'farm-a') {
      loseResponse = false;
      response.destroy();
    } else response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ notificationId: payload.notificationId, status: 'accepted' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const notify = createProducerNotifier({ store, url: `http://127.0.0.1:${server.address().port}/notifications` });
  confirmPaidOrder(input, { store, now });
  updatePaidInventory(input, { store, now });
  await assert.rejects(notifyPaidProducers(input, { store, notify }), { code: 'PRODUCER_NOTIFICATION_FAILED' });
  await notifyPaidProducers(input, { store, notify });
  assert.equal(accepted.size, 2);
  assert.equal(store.get(notificationKey(input.orderId, 'farm-a')).attempts, 2);
  assert.equal(store.get(notificationKey(input.orderId, 'farm-b')).attempts, 1);
});

test('a repeated payment does not roll back a producer that has already fulfilled its order', async (t) => {
  const { store, input } = await setup(t);
  const first = confirmPaidOrder(input, { store, now });
  const part = first.producerOrders[0];
  const key = `producer-order:${JSON.stringify([input.orderId, part.producerId])}`;
  store.put(key, { ...part, producerOrderStatus: 'fulfilled' });
  const repeated = confirmPaidOrder(input, { store, now });
  assert.equal(repeated.producerOrders[0].producerOrderStatus, 'fulfilled');
  assert.equal(store.get(key).producerOrderStatus, 'fulfilled');
});

test('exhausted notification retries leave a visible failure without undoing payment or stock', async (t) => {
  const { store, input } = await setup(t);
  confirmPaidOrder(input, { store, now });
  updatePaidInventory(input, { store, now });
  const client = fakeClient();
  const result = await processFollowUpJob({ jobKey: 'exhausted', type: 'b-producer', retries: 1,
    processInstanceKey: 'instance', variables: input }, { store, client, notify: async () => { throw new Error('Still down'); } });
  assert.equal(result.retries, 0);
  assert.equal(client.calls.at(-1).body.retries, 0);
  assert.equal(client.calls.at(-2).body.variables.followUpStatus, 'notification_retry_required');
  assert.ok(store.list('notification:').every(({ value }) => value.status === 'failed'));
  assert.equal(store.get('checkout:checkout-1').orderStatus, 'confirmed');
  assert.deepEqual(store.get(INVENTORY_KEY).map((p) => p.availableQuantity), [1, 3]);
});

test('a success signal for an already-cancelled order requires reconciliation', async (t) => {
  const { store, input } = await setup(t);
  store.put('checkout:checkout-1', { ...store.get('checkout:checkout-1'), orderStatus: 'cancelled' });
  assert.throws(() => confirmPaidOrder(input, { store, now }), { code: 'ORDER_NOT_PAYABLE' });
  assert.equal(store.get('checkout:checkout-1').orderStatus, 'cancelled');
  assert.deepEqual(store.get(INVENTORY_KEY), products);
  assert.equal(store.list('notification:').length, 0);
});
