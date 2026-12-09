import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createWorkflowStore, initialiseInventory, INVENTORY_KEY } from '../src/workflow-store.js';
import { createSandboxServer } from '../src/sandbox-service.js';
import { createCamundaClient } from '../src/camunda-stock-worker.js';
import { createStockSource } from '../src/stock-source.js';
import { createProducerOptionsSource } from '../src/camunda-fulfilment-worker.js';
import { createProducerNotifier } from '../src/producer-notifications.js';
import { createIntegrationHandlers } from '../src/payment-integration.js';
import { readPaymentAudit } from '../src/payment-audit.js';
import { runMarketplaceWorker } from '../src/camunda-marketplace-worker.js';

const base = (process.env.CAMUNDA_REST_URL || 'http://localhost:8080/v2').replace(/\/+$/, '');
const headers = { 'Content-Type': 'application/json', ...(process.env.CAMUNDA_TOKEN ? { Authorization: `Bearer ${process.env.CAMUNDA_TOKEN}` } : {}) };
async function api(method, path, body) {
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
async function poll(fn, name, timeout = 35000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await fn(); if (result) return result; await delay(100); }
  throw new Error(`Timed out: ${name}. Recent worker activity: ${activity.slice(-12).join('; ')}`);
}
const suffix = `${Date.now()}_${process.pid}`;
const checkoutPid = `integrated_checkout_${suffix}`;
const customerPid = `integrated_customer_${suffix}`;
const marketplacePid = `integrated_marketplace_${suffix}`;
const prefix = `brfn-full-${suffix}-`;
const directory = await mkdtemp(join(tmpdir(), 'brfn-full-integration-'));
const root = new URL('../', import.meta.url);
const products = JSON.parse(await readFile(new URL('examples/stock-catalogue.json', root), 'utf8'));
const basket = { items: [{ producerId: 'farm-a', productId: 'apples', quantity: 2 }, { producerId: 'farm-b', productId: 'bread', quantity: 1 }] };
const instances = new Set();
const completedTasks = new Set();
const activity = [];
const results = [];
const client = createCamundaClient({ url: base, token: process.env.CAMUNDA_TOKEN, timeoutMs: 15000 });
const resources = ['Diagrams/Customer checkout and order preparation.bpmn',
  'Diagrams/S2-04_Payment_and_Order_Confirmation_Operational.bpmn',
  ...['amend', 'fulfilment', 'review', 'stock-recovery'].map((name) => `forms/brfn-checkout-${name}.form`),
  'forms/form_1.form', 'forms/form_2.form', 'forms/form_3.form'];

async function deploy(ids) {
  const form = new FormData();
  for (const name of resources) {
    let content = await readFile(new URL(name, root), 'utf8');
    if (name.endsWith('.bpmn')) {
      for (const [from, to] of [['Process_1pnlr6v', ids.checkoutPid], ['Process_1hsv8ih', ids.customerPid], ['Process_1esmub3', ids.marketplacePid]]) content = content.replaceAll(from, to);
      content = content.replace(/(<zeebe:taskDefinition[^>]*\btype=")([^"]+)"/g, (_, first, type) => `${first}${ids.prefix}${type}"`)
        .replace(/(<bpmn:message\s[^>]*\bname=")([^"]+)"/g, (_, first, name) => `${first}${ids.prefix}${name}"`);
    }
    form.append('resources', new Blob([content]), name.split('/').at(-1));
  }
  const response = await fetch(base + '/deployments', { method: 'POST', headers: process.env.CAMUNDA_TOKEN ? { Authorization: `Bearer ${process.env.CAMUNDA_TOKEN}` } : {}, body: form, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Deploy actual models: ${await response.text()}`);
}
const task = (key, id) => poll(async () => {
  const response = await api('POST', '/user-tasks/search', { filter: { processInstanceKey: key, state: 'CREATED' } });
  return response.items.find((item) => item.elementId === id && !completedTasks.has(item.userTaskKey));
}, `user task ${id}`);
const complete = async (t, variables = {}) => {
  await api('POST', `/user-tasks/${t.userTaskKey}/completion`, { variables });
  completedTasks.add(t.userTaskKey);
};
const completed = (key) => poll(async () => {
  const response = await api('POST', '/process-instances/search', { filter: { processInstanceKey: key } });
  return response.items.find((item) => item.state === 'COMPLETED');
}, `completed process ${key}`);
async function variables(key) {
  const response = await api('POST', '/variables/search', { filter: { processInstanceKey: key, scopeKey: key }, page: { limit: 100 } });
  return Object.fromEntries(response.items.map((item) => [item.name, JSON.parse(item.value)]));
}

async function context(name, notificationFailures = {}) {
  const caseId = name.replaceAll('-', '_');
  const ids = { checkoutPid: checkoutPid + '_' + caseId, customerPid: customerPid + '_' + caseId,
    marketplacePid: marketplacePid + '_' + caseId, prefix: prefix + name + '-' };
  await deploy(ids);
  const database = join(directory, name + '.sqlite');
  const providerStore = createWorkflowStore({ database: join(directory, name + '-provider.sqlite') });
  const server = createSandboxServer({ store: providerStore, notificationFailures });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const sandboxUrl = `http://127.0.0.1:${server.address().port}`;
  let store = createWorkflowStore({ database });
  initialiseInventory(store, products);
  let controller, running, handlers;
  const startWorker = () => {
    controller = new AbortController();
    handlers = createIntegrationHandlers({ client, store, sandboxUrl, customerProcessId: ids.customerPid,
      marketplaceProcessId: ids.marketplacePid, messagePrefix: ids.prefix, paymentWaitDuration: 'PT1S' });
    running = runMarketplaceWorker({ client, store, handlers, jobTypePrefix: ids.prefix, signal: controller.signal,
      loadProducts: createStockSource({ database }),
      loadOptions: createProducerOptionsSource({ file: fileURLToPath(new URL('examples/producer-fulfilment-options.json', root)) }),
      notify: createProducerNotifier({ store, url: sandboxUrl + '/notifications' }),
      log: (message) => { activity.push(message); if (message.includes('failed')) console.error(message); } });
  };
  startWorker();
  const ctx = { name, database, providerStore, server, sandboxUrl, ...ids,
    get store() { return store; }, get handlers() { return handlers; },
    checkoutId: `${suffix}-${name}`,
    async restartWorker() { controller.abort(); await running; store.close(); store = createWorkflowStore({ database }); startWorker(); },
    async close() {
      controller.abort(); await running;
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      store.close(); providerStore.close();
    } };
  return ctx;
}
async function review(ctx, { amend = false, invalidTime = false } = {}) {
  const unavailableItem = { producerId: 'farm-b', productId: 'seasonal-box', quantity: 1 };
  const result = await api('POST', '/process-instances', { processDefinitionId: ctx.checkoutPid,
    variables: { checkoutId: ctx.checkoutId, customerId: 'DEMO-CUSTOMER', basket: amend
      ? { items: [{ ...basket.items[0], quantity: 5 }, basket.items[1], unavailableItem] } : basket } });
  ctx.checkoutKey = result.processInstanceKey; instances.add(ctx.checkoutKey);
  if (amend) {
    await complete(await task(ctx.checkoutKey, 'Activity_0h2fwdj'), {
      basket: { items: [...basket.items, { ...unavailableItem, quantity: 0 }] }, cancelCheckout: false,
    });
  }
  const choices = (hours) => basket.items.map(({ producerId }) => ({ producerId, fulfilmentMethod: 'collection', scheduledFor: new Date(Date.now() + hours * 3600000).toISOString() }));
  if (invalidTime) {
    await complete(await task(ctx.checkoutKey, 'Activity_11xwvm2'), { fulfilmentSelections: choices(24) });
    const returned = await task(ctx.checkoutKey, 'Activity_11xwvm2');
    const data = await variables(ctx.checkoutKey);
    assert.equal(data.fulfilmentValidation.isValid, false);
    await complete(returned, { fulfilmentSelections: choices(72) });
  } else await complete(await task(ctx.checkoutKey, 'Activity_11xwvm2'), { fulfilmentSelections: choices(72) });
  return task(ctx.checkoutKey, 'Activity_188jmld');
}
async function checkout(ctx, options) {
  await complete(await review(ctx, options), { checkoutDecision: 'confirm' });
  const order = await poll(() => ctx.store.get(`checkout:${ctx.checkoutId}`), 'saved order');
  ctx.orderId = order.orderId;
  for (const [property, processDefinitionId] of [['customerKey', ctx.customerPid], ['marketplaceKey', ctx.marketplacePid]]) {
    const record = await poll(() => {
      const saved = ctx.store.get(`payment-handoff:${JSON.stringify([order.orderId, processDefinitionId])}`);
      return saved?.state === 'accepted' ? saved : false;
    }, 'payment process handoff');
    ctx[property] = record.processInstanceKey; instances.add(ctx[property]);
  }
  await completed(ctx.checkoutKey);
  return task(ctx.customerKey, 'Activity_14zjjul');
}
const submitPayment = (t, scenario = 'approve', token = 'test-card-valid') => complete(t,
  { paymentMethod: 'sandbox', testCardToken: token, testScenario: scenario,
    orderId: 'FORM-MUST-NOT-CHANGE-ORDER', amountInPence: 1, canRetry: true });

async function success(ctx) {
  await complete(await task(ctx.customerKey, 'Activity_0kuhmxi'), { orderStatus: 'cancelled', customerConfirmationRead: true });
  await completed(ctx.marketplaceKey); await completed(ctx.customerKey);
  const order = ctx.store.get(`checkout:${ctx.checkoutId}`);
  assert.equal(order.orderStatus, 'confirmed');
  assert.equal(ctx.store.list('checkout:').length, 1);
  const parts = ctx.store.list('producer-order:').map(({ value }) => value);
  assert.equal(parts.length, 2); assert.ok(parts.every((part) => part.producerOrderStatus === 'confirmed'));
  assert.deepEqual(parts.sort((a, b) => a.producerId.localeCompare(b.producerId)).map((part) => part.producerPayoutInPence), [1140, 380]);
  assert.deepEqual(ctx.store.get(INVENTORY_KEY).map((product) => product.availableQuantity), [1, 3]);
  assert.equal(ctx.store.list('inventory-deduction:').length, 1);
  const notifications = ctx.providerStore.list('sandbox-notification:').map(({ value }) => value);
  assert.equal(notifications.length, 2);
  assert.ok(notifications.every((value) => value.producerId === value.producerOrder.producerId && value.producerOrder.items.length === 1 && value.producerOrders === undefined));
  const payments = ctx.providerStore.list('sandbox-payment:').map(({ value }) => value);
  assert.equal(payments.reduce((sum, payment) => sum + payment.simulatedChargeCount, 0), 1);
  const main = await variables(ctx.marketplaceKey);
  const customer = await variables(ctx.customerKey);
  assert.equal(main.followUpStatus, 'completed'); assert.equal(main.producerNotificationResults.length, 2);
  assert.equal(main.commissionTotalInPence, 80); assert.equal(customer.orderId, order.orderId);
  assert.equal(customer.orderStatus, 'confirmed'); assert.equal(customer.amountInPence, 1600);
  assert.equal(main.cardValid, true);
  assert.equal(customer.cardValid, true);
  await ctx.handlers['handoff-payment']({ jobKey: 'repeat-handoff', variables: { orderId: order.orderId } });
  assert.equal(ctx.store.list('payment-handoff:').length, 2);
  let paymentAudit;
  if (ctx.name === 'outage-and-worker-restart') {
    const attemptIds = ctx.store.get(`order-attempts:${order.orderId}`);
    assert.equal(attemptIds.length, 1);
    const history = readPaymentAudit(ctx.store, attemptIds[0]);
    assert.ok(history.some(event => event.paymentStatus === 'unknown' && event.error));
    assert.ok(history.some(event => event.action === 'provider_result_recorded' && event.paymentStatus === 'succeeded'));
    assert.ok(history.every(event => event.paymentAttemptId === attemptIds[0]));
    paymentAudit = { paymentAttemptId: attemptIds[0], history };
  }
  return { orderId: order.orderId, checkoutInstance: ctx.checkoutKey, customerInstance: ctx.customerKey,
    marketplaceInstance: ctx.marketplaceKey, amountInPence: 1600, commissionInPence: 80,
    attempts: payments.length, simulatedCharges: 1, producerNotifications: 2, stockRemaining: [1, 3],
    ...(paymentAudit ? { paymentAudit } : {}) };
}

try {
  await api('GET', '/topology');
  for (const name of ['success-with-amendment', 'decline-then-retry', 'decline-then-cancel', 'outage-and-worker-restart', 'notification-recovery', 'invalid-card-then-retry', 'checkout-cancel', 'retry-limit', 'amendment-cancel', 'arrangement-cancel', 'remove-entire-basket', 'changed-stock-before-order']) {
    const ctx = await context(name, name === 'notification-recovery' ? { 'farm-b': 1 } : {});
    try {
      let detail;
      if (['amendment-cancel', 'arrangement-cancel', 'remove-entire-basket', 'changed-stock-before-order'].includes(name)) {
        if (name === 'changed-stock-before-order') {
          const reviewTask = await review(ctx);
          const changed = ctx.store.get(INVENTORY_KEY).map((product) => product.productId === 'apples'
            ? { ...product, availableQuantity: 1 } : product);
          ctx.store.put(INVENTORY_KEY, changed);
          await complete(reviewTask, { checkoutDecision: 'confirm' });
          await task(ctx.checkoutKey, 'Activity_0h2fwdj');
          assert.equal(ctx.store.list('checkout:').length, 0);
          assert.equal(ctx.store.list('payment-handoff:').length, 0);
          await complete(await task(ctx.checkoutKey, 'Activity_0h2fwdj'), { cancelCheckout: true });
        } else {
          const started = await api('POST', '/process-instances', { processDefinitionId: ctx.checkoutPid,
            variables: { checkoutId: ctx.checkoutId, customerId: 'DEMO-CUSTOMER', basket: name === 'arrangement-cancel'
              ? basket : { items: [{ ...basket.items[0], quantity: 5 }, basket.items[1]] } } });
          ctx.checkoutKey = started.processInstanceKey; instances.add(ctx.checkoutKey);
          const element = name === 'arrangement-cancel' ? 'Activity_11xwvm2' : 'Activity_0h2fwdj';
          const edits = name === 'remove-entire-basket'
            ? { basket: { items: basket.items.map(item => ({ ...item, quantity: 0 })) }, cancelCheckout: false }
            : { cancelCheckout: true };
          await complete(await task(ctx.checkoutKey, element), edits);
        }
        await completed(ctx.checkoutKey);
        assert.equal(ctx.store.list('checkout:').length, 0);
        assert.equal(ctx.store.list('payment-handoff:').length, 0);
        assert.equal(ctx.store.list('inventory-deduction:').length, 0);
        assert.equal(ctx.providerStore.list('sandbox-payment:').length, 0);
        detail = { orders: 0, paymentProcesses: 0, inventoryDeductions: 0,
          ...(name === 'changed-stock-before-order' ? { stockRecheckedBeforeOrder: true } : {}) };
      } else if (name === 'checkout-cancel') {
        await complete(await review(ctx), { checkoutDecision: 'cancel' }); await completed(ctx.checkoutKey);
        assert.equal(ctx.store.list('checkout:').length, 0); assert.equal(ctx.store.list('payment-handoff:').length, 0);
        detail = { orders: 0, paymentProcesses: 0 };
      } else {
        const payment = await checkout(ctx, { amend: name === 'success-with-amendment', invalidTime: name === 'success-with-amendment' });
        if (name === 'decline-then-retry' || name === 'decline-then-cancel' || name === 'retry-limit') {
          await submitPayment(payment, 'decline');
          const retries = name === 'retry-limit' ? 3 : 1;
          for (let attempt = 1; attempt <= retries; attempt++) {
            const retry = await task(ctx.customerKey, 'Activity_1ebiuin');
            assert.equal((await variables(ctx.customerKey)).cardValid, true);
            assert.equal(ctx.store.get(`checkout:${ctx.checkoutId}`).orderStatus, 'awaiting_payment');
            assert.equal(ctx.store.list('inventory-deduction:').length, 0);
            const willRetry = name !== 'decline-then-cancel';
            await complete(retry, { retryPayment: willRetry, canRetry: true });
            if (name === 'retry-limit' && attempt < 3) await submitPayment(await task(ctx.customerKey, 'Activity_14zjjul'), 'decline');
          }
          if (name === 'decline-then-retry') {
            await submitPayment(await task(ctx.customerKey, 'Activity_14zjjul'));
            detail = await success(ctx); assert.equal(detail.attempts, 2);
          } else {
            await completed(ctx.marketplaceKey); await completed(ctx.customerKey);
            assert.equal(ctx.store.get(`checkout:${ctx.checkoutId}`).orderStatus, 'cancelled');
            assert.ok(ctx.store.list('producer-order:').every(({ value }) => value.producerOrderStatus === 'cancelled'));
            assert.deepEqual(ctx.store.get(INVENTORY_KEY), products);
            assert.equal(ctx.providerStore.list('sandbox-notification:').length, 0);
            assert.equal(ctx.providerStore.list('sandbox-payment:').reduce((sum, { value }) => sum + value.simulatedChargeCount, 0), 0);
            detail = { orderStatus: 'cancelled', paymentAttempts: retries, simulatedCharges: 0, stockUnchanged: true };
          }
        } else {
          if (name === 'invalid-card-then-retry') {
            await submitPayment(payment, 'approve', 'test-card-invalid');
            const retry = await task(ctx.customerKey, 'Activity_1ebiuin');
            assert.equal((await variables(ctx.customerKey)).cardValid, false);
            await complete(retry, { retryPayment: true });
            assert.equal(ctx.providerStore.list('sandbox-payment:').length, 0);
            await submitPayment(await task(ctx.customerKey, 'Activity_14zjjul'));
          } else await submitPayment(payment, name === 'outage-and-worker-restart' ? 'outage' : 'approve');
          if (name === 'outage-and-worker-restart') {
            await poll(() => ctx.store.list('integration-attempt:').some(({ value }) => value.paymentStatus === 'unknown'), 'unknown payment result');
            assert.equal(ctx.store.get(`checkout:${ctx.checkoutId}`).orderStatus, 'awaiting_payment');
            assert.equal(ctx.store.list('inventory-deduction:').length, 0);
            await ctx.restartWorker();
          }
          if (name === 'notification-recovery') {
            await poll(() => ctx.store.list('notification:').some(({ value }) => value.status === 'failed'), 'recorded failed notification');
            assert.equal(ctx.store.list('inventory-deduction:').length, 1);
          }
          detail = await success(ctx);
        }
      }
      results.push({ scenario: name, passed: true, ...detail });
      console.log(`PASS ${name}`);
    } finally { await ctx.close(); }
  }
  const sourceFiles = {};
  for (const name of [...resources, 'src/payment-integration.js', 'src/camunda-marketplace-worker.js', 'src/sandbox-service.js',
    'src/payment-follow-up.js', 'src/camunda-follow-up-worker.js', 'src/payment-audit.js', 'scripts/check-integrated-camunda.js']) {
    sourceFiles[name] = createHash('sha256').update(await readFile(new URL(name, root))).digest('hex');
  }
  const report = { date: new Date().toISOString(), scope: 'Both actual operational models, seven deployed Forms, real worker polling and an HTTP simulated external service. No service tasks manually completed.',
    timerSetting: 'PT1S for isolated integration checks; normal default PT30S', results, sourceFiles };
  const index = process.argv.indexOf('--evidence');
  if (index >= 0) await writeFile(resolve(process.argv[index + 1]), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  for (const key of instances) {
    try { await api('POST', `/process-instances/${key}/cancellation`, {}); }
    catch (error) { if (!error.message.includes('HTTP 404')) console.error(error.message); }
  }
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  await rm(directory, { recursive: true, force: true });
}
