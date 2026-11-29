import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createCamundaClient, processStockJob } from '../src/camunda-stock-worker.js';
import { processPrepareFulfilmentJob } from '../src/camunda-fulfilment-worker.js';
import { processValidateFulfilmentJob } from '../src/camunda-validate-fulfilment-worker.js';
import { processOrderJob } from '../src/camunda-order-worker.js';
import { createStockSource } from '../src/stock-source.js';
import { createWorkflowStore, initialiseInventory, INVENTORY_KEY } from '../src/workflow-store.js';
import { processFollowUpJob } from '../src/camunda-follow-up-worker.js';
import { createProducerNotifier } from '../src/producer-notifications.js';
import { simulatePayment } from '../src/simulate-payment.mjs';

// Uses a namespaced copy of the real checkout and a scoped follow-up test process.
// It does not stand in for the team's complete payment/integration demonstration.
const base = (process.env.CAMUNDA_REST_URL || 'http://localhost:8080/v2').replace(/\/+$/, '');
const headers = { 'Content-Type': 'application/json', ...(process.env.CAMUNDA_TOKEN ? { Authorization: `Bearer ${process.env.CAMUNDA_TOKEN}` } : {}) };
const client = createCamundaClient({ url: base, token: process.env.CAMUNDA_TOKEN, timeoutMs: 15000 });
async function api(method, path, body) {
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const raw = await response.text();
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${raw}`);
  return raw ? JSON.parse(raw) : null;
}
async function poll(action, label) {
  const until = Date.now() + 25000;
  while (Date.now() < until) { const value = await action(); if (value) return value; await delay(150); }
  throw new Error(`Timed out waiting for ${label}.`);
}
const suffix = `${Date.now()}-${process.pid}`;
const typePrefix = `brfn-s3-check-${suffix}-`;
const checkoutId = `brfn_s3_checkout_${suffix.replaceAll('-', '_')}`;
const followUpId = `brfn_s3_follow_up_${suffix.replaceAll('-', '_')}`;
const directory = await mkdtemp(join(tmpdir(), 'brfn-s3-camunda-'));
const instances = [];
const stores = [];
const results = [];
const basket = { items: [ { producerId: 'farm-a', productId: 'apples', quantity: 2 }, { producerId: 'farm-b', productId: 'bread', quantity: 1 } ] };
const products = JSON.parse(await readFile(new URL('../examples/stock-catalogue.json', import.meta.url), 'utf8'));
const modelPath = new URL('../Diagrams/Customer checkout and order preparation.bpmn', import.meta.url);
const originalXml = await readFile(modelPath, 'utf8');
const options = JSON.parse(await readFile(new URL('../examples/producer-fulfilment-options.json', import.meta.url), 'utf8'));

async function deploy() {
  const xml = originalXml.replaceAll('Process_1pnlr6v', checkoutId)
    .replace(/(<zeebe:taskDefinition[^>]*\btype=")([^"]+)"/g, (_, before, type) => `${before}${typePrefix}${type}"`);
  const fixture = `<?xml version="1.0" encoding="UTF-8"?>
  <bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" targetNamespace="urn:brfn:sprint3:checks">
   <bpmn:process id="${followUpId}" name="Payment follow-up verification only" isExecutable="true">
    <bpmn:startEvent id="start"/>
    ${['b-confirm', 'b-inventory', 'b-producer'].map((type, i) => `<bpmn:serviceTask id="follow${i}" name="${type}"><bpmn:extensionElements><zeebe:taskDefinition type="${typePrefix}${type}" retries="3"/></bpmn:extensionElements></bpmn:serviceTask>`).join('')}
    <bpmn:endEvent id="end"/>
    <bpmn:sequenceFlow id="f0" sourceRef="start" targetRef="follow0"/>
    <bpmn:sequenceFlow id="f1" sourceRef="follow0" targetRef="follow1"/>
    <bpmn:sequenceFlow id="f2" sourceRef="follow1" targetRef="follow2"/>
    <bpmn:sequenceFlow id="f3" sourceRef="follow2" targetRef="end"/>
   </bpmn:process>
  </bpmn:definitions>`;
  const paymentXml = await readFile(new URL('../Diagrams/S2-04_Payment_and_Order_Confirmation_Operational.bpmn', import.meta.url), 'utf8');
  for (const type of ['b-confirm', 'b-inventory', 'b-producer']) assert.ok(paymentXml.includes(`type="${type}"`));
  const form = new FormData();
  form.append('resources', new Blob([xml]), 'checkout-verification.bpmn');
  form.append('resources', new Blob([fixture]), 'follow-up-verification.bpmn');
  for (const name of ['amend', 'fulfilment', 'review', 'stock-recovery']) {
    form.append('resources', new Blob([await readFile(new URL(`../forms/brfn-checkout-${name}.form`, import.meta.url))]), `brfn-checkout-${name}.form`);
  }
  const response = await fetch(base + '/deployments', { method: 'POST',
    headers: process.env.CAMUNDA_TOKEN ? { Authorization: `Bearer ${process.env.CAMUNDA_TOKEN}` } : {}, body: form, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Deployment failed: ${await response.text()}`);
}
async function start(processDefinitionId, variables) {
  const instance = await api('POST', '/process-instances', { processDefinitionId, variables });
  instances.push(instance.processInstanceKey);
  return instance.processInstanceKey;
}
async function activate(type, instanceKey) {
  return poll(async () => {
    const response = await api('POST', '/jobs/activation', { type: typePrefix + type, worker: 'brfn-sprint3-verification', timeout: 300000, requestTimeout: 200, maxJobsToActivate: 1 });
    if (!response.jobs.length) return false;
    assert.equal(response.jobs[0].processInstanceKey, instanceKey, 'Do not handle an unrelated process instance.');
    return { ...response.jobs[0], type };
  }, type);
}
const task = (key, elementId) => poll(async () => {
  const response = await api('POST', '/user-tasks/search', { filter: { processInstanceKey: key, state: 'CREATED' } });
  return response.items.find((item) => item.elementId === elementId);
}, elementId);
const completeTask = (userTask, variables) => api('POST', `/user-tasks/${userTask.userTaskKey}/completion`, { variables });
const completed = (key) => poll(async () => {
  const response = await api('POST', '/process-instances/search', { filter: { processInstanceKey: key } });
  return response.items.find((item) => item.state === 'COMPLETED');
}, 'completed instance');
function context(name) {
  const database = join(directory, name + '.sqlite');
  const store = createWorkflowStore({ database });
  stores.push(store);
  initialiseInventory(store, products);
  return { store, database, loadProducts: createStockSource({ database }), name };
}
async function stock(ctx, key, type = 'validate-stock') {
  return processStockJob(await activate(type, key), { client, loadProducts: ctx.loadProducts });
}
async function chooseAndReview(ctx, key) {
  await processPrepareFulfilmentJob(await activate('prepare-fulfilment', key), { client,
    loadProducts: ctx.loadProducts, loadOptions: async () => options });
  const form = await task(key, 'Activity_11xwvm2');
  const choices = [...new Set((await activateVariables(key)).basket.items.map((item) => item.producerId))]
    .map((producerId) => ({ producerId, fulfilmentMethod: 'collection', scheduledFor: new Date(Date.now() + 72 * 3600000).toISOString() }));
  await completeTask(form, { fulfilmentSelections: choices });
  const result = await processValidateFulfilmentJob(await activate('validate-fulfilment', key), { client });
  assert.equal(result.status, 'valid');
  return task(key, 'Activity_188jmld');
}
async function activateVariables(key) {
  const response = await api('POST', '/variables/search', { filter: { processInstanceKey: key }, page: { limit: 100 } });
  return Object.fromEntries(response.items.map((item) => [item.name, typeof item.value === 'string' ? JSON.parse(item.value) : item.value]));
}
async function startAtReview(ctx, inputBasket = basket) {
  const key = await start(checkoutId, { checkoutId: `${ctx.name}-${suffix}`, customerId: 'DEMO-CUSTOMER', basket: inputBasket });
  assert.equal(await stock(ctx, key), 'allowed');
  return { key, review: await chooseAndReview(ctx, key) };
}
async function createOrders(ctx, key) {
  const main = await processOrderJob(await activate('create-marketplace-order', key), { client, store: ctx.store, loadProducts: ctx.loadProducts });
  assert.equal(main.status, 'completed');
  const order = ctx.store.get(`checkout:${ctx.name}-${suffix}`);
  for (let i = 0; i < Object.keys(order.producerParts).length; i++) {
    const result = await processOrderJob(await activate('create-producer-order', key), { client, store: ctx.store, loadProducts: ctx.loadProducts });
    assert.equal(result.status, 'completed');
  }
  const handoff = await activate('handoff-payment', key);
  assert.equal(handoff.variables.orderId, order.orderId);
  assert.equal(handoff.variables.producerOrders.length, Object.keys(order.producerParts).length);
  assert.equal(ctx.store.list('inventory-deduction:').length, 0);
  return { orderId: order.orderId, amountInPence: order.amountInPence,
    paymentAttemptId: `ATTEMPT-${ctx.name}-${suffix}`, ...simulatePayment({ orderId: order.orderId,
      amountInPence: order.amountInPence, paymentAttemptId: `ATTEMPT-${ctx.name}-${suffix}` }) };
}
async function follow(ctx, input, notify, { failOnce = false } = {}) {
  const key = await start(followUpId, input);
  for (const type of ['b-confirm', 'b-inventory']) {
    assert.equal((await processFollowUpJob(await activate(type, key), { client, store: ctx.store, notify })).status, 'completed');
  }
  const first = await processFollowUpJob(await activate('b-producer', key), { client, store: ctx.store, notify });
  if (failOnce) {
    assert.equal(first.errorCode, 'PRODUCER_NOTIFICATION_FAILED');
    assert.equal(first.retries, 2);
    assert.equal((await processFollowUpJob(await activate('b-producer', key), { client, store: ctx.store, notify })).status, 'completed');
  } else assert.equal(first.status, 'completed');
  await completed(key);
  return key;
}

try {
  await api('GET', '/topology');
  await deploy();
  const ctx = context('amend-and-success');
  const initial = { items: [{ ...basket.items[0], quantity: 5 }, basket.items[1]] };
  const key = await start(checkoutId, { checkoutId: `${ctx.name}-${suffix}`, customerId: 'DEMO-CUSTOMER', basket: initial });
  assert.equal(await stock(ctx, key), 'amend');
  await completeTask(await task(key, 'Activity_0h2fwdj'), { basket });
  assert.equal(await stock(ctx, key), 'allowed');
  await completeTask(await chooseAndReview(ctx, key), { checkoutDecision: 'confirm' });
  assert.equal(await stock(ctx, key, 'revalidate-stock'), 'allowed');
  const paid = await createOrders(ctx, key);
  results.push({ scenario: 'Unavailable stock amended and revalidated through the real checkout to payment handoff', passed: true });
  const followKey = await follow(ctx, paid, createProducerNotifier({ store: ctx.store }));
  assert.deepEqual(ctx.store.get(INVENTORY_KEY).map((p) => p.availableQuantity), [1, 3]);
  assert.equal(ctx.store.list('producer-inbox:').length, 2);
  await follow(ctx, paid, () => assert.fail('Duplicate callbacks must skip delivered notifications.'));
  assert.deepEqual(ctx.store.get(INVENTORY_KEY).map((p) => p.availableQuantity), [1, 3]);
  results.push({ scenario: 'Multi-producer payment follow-up and repeated success signal', passed: true,
    processInstanceKey: followKey, stockRemaining: [1, 3], uniqueNotifications: 2 });

  const changed = context('stock-changed');
  const changeRun = await startAtReview(changed);
  changed.store.put(INVENTORY_KEY, products.map((p) => p.producerId === 'farm-a' ? { ...p, availableQuantity: 1 } : p));
  await completeTask(changeRun.review, { checkoutDecision: 'confirm' });
  assert.equal(await stock(changed, changeRun.key, 'revalidate-stock'), 'amend');
  assert.equal(changed.store.list('checkout:').length, 0);
  await completeTask(await task(changeRun.key, 'Activity_0h2fwdj'), { basket: { items: [basket.items[1]] } });
  assert.equal(await stock(changed, changeRun.key), 'allowed');
  await completeTask(await chooseAndReview(changed, changeRun.key), { checkoutDecision: 'confirm' });
  assert.equal(await stock(changed, changeRun.key, 'revalidate-stock'), 'allowed');
  await createOrders(changed, changeRun.key);
  assert.equal(changed.store.list('producer-order:').length, 1);
  results.push({ scenario: 'Stock changes after review; no order created until unavailable producer is removed and all checks repeat', passed: true });

  const failedNotification = context('notification-failure');
  const notificationRun = await startAtReview(failedNotification);
  await completeTask(notificationRun.review, { checkoutDecision: 'confirm' });
  assert.equal(await stock(failedNotification, notificationRun.key, 'revalidate-stock'), 'allowed');
  const notificationPaid = await createOrders(failedNotification, notificationRun.key);
  let fail = true;
  const local = createProducerNotifier({ store: failedNotification.store });
  await follow(failedNotification, notificationPaid, async (payload) => {
    if (fail && payload.producerId === 'farm-b') { fail = false; throw new Error('Simulated producer service outage.'); }
    return local(payload);
  }, { failOnce: true });
  assert.equal(failedNotification.store.list('inventory-deduction:').length, 1);
  assert.equal(failedNotification.store.list('producer-inbox:').length, 2);
  const attempts = failedNotification.store.list('notification:').map(({ value }) => ({ producerId: value.producerId, attempts: value.attempts }));
  assert.deepEqual(attempts, [{ producerId: 'farm-a', attempts: 1 }, { producerId: 'farm-b', attempts: 2 }]);
  results.push({ scenario: 'Notification outage follows actual Camunda retry without repeating inventory deduction', passed: true });

  const broken = context('broken-recheck');
  const brokenRun = await startAtReview(broken);
  broken.store.put(INVENTORY_KEY, [{ producerId: 'invalid' }]);
  await completeTask(brokenRun.review, { checkoutDecision: 'confirm' });
  assert.equal(await stock(broken, brokenRun.key, 'revalidate-stock'), 'recovery');
  await completeTask(await task(brokenRun.key, 'Activity_0zlu9c3'), { stockRetry: false });
  await completed(brokenRun.key);
  assert.equal(broken.store.list('checkout:').length, 0);
  results.push({ scenario: 'Broken trusted stock at recheck reaches recovery/cancel; no order or payment', passed: true });

  const declined = context('declined');
  const declinedKey = await start(followUpId, { ...paid, paymentStatus: 'declined' });
  const rejected = await processFollowUpJob(await activate('b-confirm', declinedKey), { client, store: declined.store });
  assert.equal(rejected.retries, 0);
  assert.equal(rejected.errorCode, 'PAYMENT_NOT_CONFIRMED');
  assert.deepEqual(declined.store.get(INVENTORY_KEY), products);
  results.push({ scenario: 'Declined outcome cannot enter successful-payment follow-up', passed: true });

  const sourceFiles = {};
  for (const name of ['src/workflow-store.js', 'src/payment-follow-up.js', 'src/camunda-follow-up-worker.js',
    'src/producer-notifications.js', 'src/camunda-stock-worker.js', 'src/stock-source.js', 'scripts/check-sprint3-camunda.js']) {
    sourceFiles[name] = createHash('sha256').update(await readFile(new URL('../' + name, import.meta.url))).digest('hex');
  }
  const report = { date: new Date().toISOString(), camundaUrl: base, results, sourceFiles,
    checkoutSha256: createHash('sha256').update(originalXml).digest('hex'),
    scope: 'Real checkout routing through payment handoff; scoped Camunda follow-up fixture with controlled simulated payment results. Complete team payment integration is a separate check.' };
  const outputIndex = process.argv.indexOf('--evidence');
  if (outputIndex >= 0) {
    if (!process.argv[outputIndex + 1]) throw new Error('Provide a path after --evidence.');
    await writeFile(resolve(process.argv[outputIndex + 1]), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  for (const key of instances) {
    try { await api('POST', `/process-instances/${key}/cancellation`, {}); }
    catch (error) { if (!error.message.includes('HTTP 404')) console.error(`Cleanup: ${error.message}`); }
  }
  for (const store of stores) store.close();
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  await rm(directory, { recursive: true, force: true });
}
