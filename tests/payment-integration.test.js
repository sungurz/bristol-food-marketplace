import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createWorkflowStore, initialiseInventory } from '../src/workflow-store.js';
import { createMarketplaceOrder, createProducerOrder } from '../src/order-creation.js';
import { prepareFulfilmentVariables } from '../src/camunda-fulfilment-worker.js';
import { createSandboxServer, requestSandboxPayment, querySandboxPayment } from '../src/sandbox-service.js';
import { createIntegrationHandlers, startPaymentProcess, processIntegrationJob } from '../src/payment-integration.js';
import { readMarketplaceConfig } from '../src/camunda-marketplace-worker.js';

const products = JSON.parse(await readFile(new URL('../examples/stock-catalogue.json', import.meta.url), 'utf8'));
const producerOptions = JSON.parse(await readFile(new URL('../examples/producer-fulfilment-options.json', import.meta.url), 'utf8'));
const basket = { items: [{ producerId: 'farm-a', productId: 'apples', quantity: 2 }, { producerId: 'farm-b', productId: 'bread', quantity: 1 }] };
const now = () => new Date('2026-11-29T10:00:00Z');

async function setup(t, { customServer, maxAttempts = 3 } = {}) {
  const store = createWorkflowStore({ database: ':memory:' });
  const provider = createWorkflowStore({ database: ':memory:' });
  initialiseInventory(store, products);
  const prepared = prepareFulfilmentVariables({ basket, products, producerOptions, stockValidation: { canCheckout: true } });
  const order = await createMarketplaceOrder({ ...prepared, basket, products, checkoutId: 'unit-checkout', customerId: 'UNIT-CUSTOMER',
    checkoutDecision: 'confirm', stockValidation: { canCheckout: true }, fulfilmentValidation: { isValid: true },
    fulfilmentSelections: prepared.producers.map(({ producerId }) => ({ producerId, fulfilmentMethod: 'collection', scheduledFor: '2026-12-03T10:00:00Z' })) }, { store, now });
  for (const producer of prepared.producers) await createProducerOrder({ orderId: order.orderId, producer }, { store });
  const server = customServer ? customServer(store) : createSandboxServer({ store: provider });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    store.close(); provider.close();
  });
  const calls = [];
  const client = { async post(path, body) { calls.push({ path, body }); return {}; } };
  const sandboxUrl = `http://127.0.0.1:${server.address().port}`;
  const handlers = createIntegrationHandlers({ client, store, sandboxUrl, maxAttempts });
  return { store, provider, server, sandboxUrl, client, calls, handlers, order };
}
async function attempt(ctx, scenario = 'approve', key = 'submission-1') {
  const variables = { orderId: ctx.order.orderId, testScenario: scenario, testCardToken: 'test-card-valid' };
  Object.assign(variables, await ctx.handlers['c-submit']({ jobKey: key, variables }));
  Object.assign(variables, await ctx.handlers['b-attempt']({ jobKey: 'attempt-' + key, variables }));
  return variables;
}

test('payment request and duplicate request charge the saved amount only once', async (t) => {
  const ctx = await setup(t);
  const variables = await attempt(ctx);
  variables.amountInPence = 1;
  const job = { jobKey: 'pay', variables };
  await ctx.handlers['b-request'](job);
  await ctx.handlers['b-request'](job);
  const payments = ctx.provider.list('sandbox-payment:').map(({ value }) => value);
  assert.equal(payments.length, 1);
  assert.equal(payments[0].amountInPence, 1600);
  assert.equal(payments[0].simulatedChargeCount, 1);
  const result = ctx.store.get(`integration-attempt:${variables.paymentAttemptId}`);
  assert.equal(result.paymentStatus, 'succeeded');
  assert.equal(ctx.calls.at(-1).body.variables.amountInPence, 1600);
});

test('one payment submission creates one stable attempt across repeated jobs', async (t) => {
  const ctx = await setup(t);
  const variables = await attempt(ctx);
  const repeated = await ctx.handlers['b-attempt']({ jobKey: 'reactivated', variables });
  assert.equal(repeated.paymentAttemptId, variables.paymentAttemptId);
  assert.equal(ctx.store.get(`order-attempts:${ctx.order.orderId}`).length, 1);
  await assert.rejects(ctx.handlers['c-submit']({ jobKey: 'submission-1', variables: { ...variables, testScenario: 'decline' } }), { code: 'PAYMENT_SUBMISSION_CONFLICT' });
});

test('outage reconciliation keeps the attempt and cannot cancel an unresolved payment', async (t) => {
  const ctx = await setup(t);
  const variables = await attempt(ctx, 'outage');
  await ctx.handlers['b-request']({ jobKey: 'pay', variables });
  assert.equal(ctx.store.get(`integration-attempt:${variables.paymentAttemptId}`).paymentStatus, 'unknown');
  await assert.rejects(ctx.handlers['b-close']({ variables }), { code: 'PAYMENT_OUTCOME_UNRESOLVED' });
  await ctx.handlers['b-query']({ jobKey: 'query-1', variables });
  assert.equal(ctx.calls.at(-1).body.variables.paymentStatus, 'unknown');
  await ctx.handlers['b-query']({ jobKey: 'query-2', variables });
  assert.equal(ctx.calls.at(-1).body.variables.paymentStatus, 'succeeded');
  assert.equal(ctx.provider.list('sandbox-payment:').length, 1);
  assert.equal(ctx.provider.list('sandbox-payment:')[0].value.simulatedChargeCount, 1);
});

test('a different submission cannot start another charge while the first attempt is active', async (t) => {
  const ctx = await setup(t);
  await attempt(ctx, 'outage');
  await assert.rejects(attempt(ctx, 'approve', 'submission-2'), { code: 'PAYMENT_ALREADY_ACTIVE' });
  assert.equal(ctx.store.list('integration-attempt:').length, 1);
});

test('decline permits a new attempt; retry limit is recorded and cancellation updates every order', async (t) => {
  const ctx = await setup(t);
  for (let i = 1; i <= 3; i++) {
    const variables = await attempt(ctx, 'decline', `submission-${i}`);
    await ctx.handlers['b-request']({ jobKey: `pay-${i}`, variables });
    await ctx.handlers['b-decline']({ jobKey: `decline-${i}`, variables });
    assert.equal(ctx.calls.at(-1).body.variables.canRetry, i < 3);
  }
  await assert.rejects(attempt(ctx, 'approve', 'submission-4'), { code: 'PAYMENT_ATTEMPTS_EXHAUSTED' });
  await ctx.handlers['b-close']({ variables: { orderId: ctx.order.orderId } });
  assert.equal(ctx.store.get('checkout:unit-checkout').orderStatus, 'cancelled');
  assert.ok(ctx.store.list('producer-order:').every(({ value }) => value.producerOrderStatus === 'cancelled'));
  assert.ok(ctx.provider.list('sandbox-payment:').every(({ value }) => value.simulatedChargeCount === 0));
});

test('card validation calls the external component and correlates its invalid result', async (t) => {
  const ctx = await setup(t);
  const result = await ctx.handlers['b-request-card-validation']({ jobKey: 'card-job', variables: { testCardToken: 'test-card-invalid' } });
  assert.equal(result.cardCheckId, 'CHECK-card-job');
  assert.equal(ctx.calls.at(-1).body.name, 'CardValidationResult');
  assert.equal(ctx.calls.at(-1).body.correlationKey, result.cardCheckId);
  assert.equal(ctx.calls.at(-1).body.variables.cardValid, false);
  assert.equal(ctx.provider.list('sandbox-payment:').length, 0);
});

test('provider rejects changed amounts and a second approved attempt for an already-paid order', (t) => {
  const store = createWorkflowStore({ database: ':memory:' });
  t.after(() => store.close());
  const input = { orderId: 'order', paymentAttemptId: 'attempt', amountInPence: 1600, testScenario: 'approve' };
  requestSandboxPayment(input, { store });
  assert.throws(() => requestSandboxPayment({ ...input, amountInPence: 1 }, { store }), { status: 409 });
  assert.throws(() => requestSandboxPayment({ ...input, paymentAttemptId: 'another' }, { store }), { status: 409 });
  assert.equal(querySandboxPayment('attempt', { store }).simulatedChargeCount, 1);
});

test('a temporary HTTP connection failure stays unknown and later reuses the same attempt', async (t) => {
  const ctx = await setup(t);
  const variables = await attempt(ctx);
  const address = ctx.server.address();
  await new Promise((resolve) => { ctx.server.close(resolve); ctx.server.closeAllConnections(); });
  await ctx.handlers['b-request']({ jobKey: 'disconnected', variables });
  assert.equal(ctx.store.get(`integration-attempt:${variables.paymentAttemptId}`).paymentStatus, 'unknown');
  assert.equal(ctx.store.get('checkout:unit-checkout').orderStatus, 'awaiting_payment');
  await new Promise((resolve) => ctx.server.listen(address.port, '127.0.0.1', resolve));
  await ctx.handlers['b-query']({ jobKey: 'restored', variables });
  assert.equal(ctx.store.get(`integration-attempt:${variables.paymentAttemptId}`).paymentStatus, 'succeeded');
  assert.equal(ctx.provider.list('sandbox-payment:').length, 1);
});

test('an older unknown reply cannot overwrite a final success returned by a concurrent query', async (t) => {
  let requests = 0;
  const ctx = await setup(t, { customServer: (store) => createServer((request, response) => {
    const record = store.list('integration-attempt:')[0].value;
    const result = { ...record, paymentStatus: 'succeeded', paymentReference: 'SIM-CONCURRENT' };
    if (++requests === 1) setTimeout(() => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...result, paymentStatus: 'unknown', paymentReference: null })), 30);
    else response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  }) });
  const variables = await attempt(ctx);
  await Promise.all([ctx.handlers['b-query']({ jobKey: 'older', variables }), ctx.handlers['b-query']({ jobKey: 'newer', variables })]);
  assert.equal(ctx.store.get(`integration-attempt:${variables.paymentAttemptId}`).paymentStatus, 'succeeded');
  assert.ok(ctx.calls.filter((call) => call.body.name === 'StatusResult').every((call) => call.body.variables.paymentStatus === 'succeeded'));
});

test('mismatched provider results fail instead of confirming the wrong order', async (t) => {
  const ctx = await setup(t, { customServer: () => createServer((request, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ orderId: 'wrong-order', paymentStatus: 'succeeded' }))) });
  const variables = await attempt(ctx);
  await assert.rejects(ctx.handlers['b-request']({ jobKey: 'bad-reply', variables }), { code: 'PAYMENT_RESULT_MISMATCH' });
  assert.equal(ctx.store.get('checkout:unit-checkout').orderStatus, 'awaiting_payment');
});

test('handoff starts a process once and reuses its saved instance key', async (t) => {
  const store = createWorkflowStore({ database: ':memory:' }); t.after(() => store.close());
  let creates = 0;
  const client = { async post(path, body) { assert.equal(path, '/process-instances'); assert.equal(body.businessId, 'order'); creates++; return { processInstanceKey: 'instance' }; } };
  const input = { order: { orderId: 'order' }, variables: {}, processDefinitionId: 'payment' };
  assert.equal(await startPaymentProcess(input, { client, store }), 'instance');
  assert.equal(await startPaymentProcess(input, { client, store }), 'instance');
  assert.equal(creates, 1);
});

test('handoff recovers a lost creation reply by finding the business ID instead of creating again', async (t) => {
  const store = createWorkflowStore({ database: ':memory:' }); t.after(() => store.close());
  let creates = 0;
  const client = { async post(path) {
    if (path === '/process-instances') { creates++; throw new Error('Connection lost after acceptance.'); }
    return { items: [{ processInstanceKey: 'accepted-instance' }] };
  } };
  assert.equal(await startPaymentProcess({ order: { orderId: 'order' }, variables: {}, processDefinitionId: 'payment' }, { client, store }), 'accepted-instance');
  assert.equal(creates, 1);
});

test('an explicitly rejected start can be corrected and retried', async (t) => {
  const store = createWorkflowStore({ database: ':memory:' }); t.after(() => store.close());
  let creates = 0;
  const client = { async post() { if (++creates === 1) { const error = new Error('Not deployed.'); error.status = 404; throw error; } return { processInstanceKey: 'deployed' }; } };
  const input = { order: { orderId: 'order' }, variables: {}, processDefinitionId: 'payment' };
  await assert.rejects(startPaymentProcess(input, { client, store }), { code: 'PAYMENT_DEPLOYMENT_MISSING' });
  assert.equal(await startPaymentProcess(input, { client, store }), 'deployed');
});

test('permanent integration errors create a visible incident rather than silently continuing', async (t) => {
  const ctx = await setup(t);
  const result = await processIntegrationJob({ jobKey: 'missing', type: 'b-attempt', retries: 3, variables: { orderId: ctx.order.orderId } }, ctx);
  assert.equal(result.status, 'failed'); assert.equal(result.retries, 0);
  assert.equal(ctx.calls.at(-1).path, '/jobs/missing/failure');
});

test('integrated worker configuration requires shared storage and validates payment timing', () => {
  assert.throws(() => readMarketplaceConfig({}), /BRFN_STATE_DB/);
  assert.throws(() => readMarketplaceConfig({ BRFN_STATE_DB: 'state.sqlite', PAYMENT_WAIT_DURATION: 'zero' }), /PAYMENT_WAIT_DURATION/);
  const config = readMarketplaceConfig({ BRFN_STATE_DB: 'state.sqlite' });
  assert.equal(config.integration.paymentWaitDuration, 'PT30S');
  assert.equal(config.integration.maxAttempts, 3);
});
