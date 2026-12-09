import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { calculateCommission } from './calculate-commission.mjs';
import { appendPaymentAudit } from './payment-audit.js';

export const INTEGRATION_JOB_TYPES = ['handoff-payment', 'c-submit', 'c-cancel', 'b-request-card-validation',
  'b-notify-card-check-failed', 'b-attempt', 'b-request', 'b-query', 'b-record', 'b-commission',
  'b-decline', 'b-close', 'b-ack', 'b-customer'];
export class IntegrationError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new IntegrationError(code, message); };
const isId = (value) => typeof value === 'string' && value.trim().length > 0;
export function savedOrder(store, orderId) {
  if (!isId(orderId)) fail('ORDER_ID_MISSING', 'A saved orderId is required.');
  const checkoutId = store.get(`order:${orderId}`);
  const order = checkoutId && store.get(`checkout:${checkoutId}`);
  if (!order || order.orderId !== orderId) fail('ORDER_NOT_FOUND', 'No saved order matches this orderId.');
  return order;
}
export function savedProducerOrders(store, order) {
  return Object.keys(order.producerParts).map((producerId) => {
    const part = store.get(`producer-order:${JSON.stringify([order.orderId, producerId])}`);
    if (!part) fail('PRODUCER_ORDER_MISSING', 'Save every producer order before payment.');
    return part;
  });
}
const outcome = (record) => Object.fromEntries(['orderId', 'paymentAttemptId', 'amountInPence',
  'paymentStatus', 'paymentReference', 'paymentProvider'].map((name) => [name, record[name]]));

export async function startPaymentProcess({ order, variables, processDefinitionId }, { client, store }) {
  const key = `payment-handoff:${JSON.stringify([order.orderId, processDefinitionId])}`;
  const nonce = randomUUID();
  const record = store.transaction((tx) => {
    const previous = tx.get(key);
    return !previous || previous.state === 'rejected' ? tx.put(key, { state: 'starting', nonce }) : previous;
  });
  if (record.state === 'accepted') return record.processInstanceKey;
  if (record.nonce === nonce) {
    try {
      const created = await client.post('/process-instances', { processDefinitionId, businessId: order.orderId, variables });
      if (!isId(created?.processInstanceKey)) throw new Error('Process creation returned no instance key.');
      store.put(key, { state: 'accepted', processInstanceKey: created.processInstanceKey });
      return created.processInstanceKey;
    } catch (error) {
      // A rejected request is safe to correct and resubmit; a lost reply needs reconciliation.
      if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status)) {
        store.put(key, { state: 'rejected' });
        fail('PAYMENT_DEPLOYMENT_MISSING', 'Payment process creation was rejected. Deploy the documented processes and inspect the handoff record.');
      }
    }
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    const found = await client.post('/process-instances/search', { filter: { processDefinitionId, businessId: order.orderId }, page: { limit: 10 } });
    if (found.items?.length === 1) {
      const processInstanceKey = found.items[0].processInstanceKey;
      store.put(key, { state: 'accepted', processInstanceKey });
      return processInstanceKey;
    }
    if (found.items?.length > 1) fail('DUPLICATE_PAYMENT_PROCESS', 'More than one payment process exists for this order. Reconcile before continuing.');
    await delay(250);
  }
  fail('PAYMENT_HANDOFF_UNCERTAIN', 'The payment process start is uncertain. Inspect the business ID and handoff record before retrying creation.');
}

function createAttempt(variables, { store, maxAttempts, now }) {
  const { orderId, paymentSubmissionId } = variables;
  if (!isId(paymentSubmissionId)) fail('PAYMENT_SUBMISSION_MISSING', 'Payment details need a stable submission ID.');
  return store.transaction((tx) => {
    const order = savedOrder(tx, orderId);
    const submission = tx.get(`payment-submission:${paymentSubmissionId}`);
    if (!submission || submission.orderId !== orderId) fail('PAYMENT_SUBMISSION_MISSING', 'Payment details were not recorded for this order.');
    const paymentAttemptId = `ATT-${createHash('sha256').update(JSON.stringify([orderId, paymentSubmissionId])).digest('hex').slice(0, 32)}`;
    const previous = tx.get(`integration-attempt:${paymentAttemptId}`);
    const counter = tx.get(`order-attempts:${orderId}`) ?? [];
    if (previous) return { paymentAttemptId, paymentAttemptsRemaining: Math.max(0, maxAttempts - counter.length), paymentStatus: previous.paymentStatus };
    if (order.orderStatus !== 'awaiting_payment') fail('ORDER_NOT_PAYABLE', 'This order is no longer awaiting payment.');
    if (counter.some((key) => tx.get(`integration-attempt:${key}`)?.paymentStatus !== 'declined')) {
      fail('PAYMENT_ALREADY_ACTIVE', 'Resolve the existing payment attempt before creating another.');
    }
    if (counter.length >= maxAttempts) fail('PAYMENT_ATTEMPTS_EXHAUSTED', 'The payment retry limit was reached.');
    const value = { orderId, paymentAttemptId, amountInPence: order.amountInPence,
      testScenario: submission.testScenario, paymentStatus: 'pending', paymentReference: null, paymentProvider: 'simulated' };
    tx.put(`integration-attempt:${paymentAttemptId}`, value);
    tx.put(`order-attempts:${orderId}`, [...counter, paymentAttemptId]);
    appendPaymentAudit(tx, value, { action: 'attempt_created', requestId: paymentSubmissionId, now });
    return { paymentAttemptId, paymentStatus: 'pending', paymentReference: null,
      paymentAttemptsRemaining: maxAttempts - counter.length - 1 };
  });
}

export function createIntegrationHandlers({ client, store, sandboxUrl = 'http://127.0.0.1:8091',
  customerProcessId = 'Process_1hsv8ih', marketplaceProcessId = 'Process_1esmub3',
  maxAttempts = 3, paymentWaitDuration = 'PT30S', messagePrefix = '', timeoutMs = 5000,
  now = () => new Date() }) {
  const endpoint = new URL(sandboxUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('Use an HTTP(S) sandbox base URL without credentials.');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('maxAttempts must be positive.');
  const publish = (name, correlationKey, identity, variables) => client.post('/messages/publication', {
    name: messagePrefix + name, correlationKey, messageId: `${messagePrefix}${name}:${identity}`, timeToLive: 300000, variables,
  });
  const request = async (path, body) => {
    const response = await fetch(sandboxUrl.replace(/\/+$/, '') + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(body?.paymentAttemptId ? { 'Idempotency-Key': body.paymentAttemptId } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if ([400, 401, 403, 409].includes(response.status)) fail('SANDBOX_REQUEST_REJECTED', `Sandbox request rejected (HTTP ${response.status}).`);
    return { status: response.status, body: response.ok ? await response.json() : null };
  };
  const attemptFor = (v) => {
    const record = store.get(`integration-attempt:${v.paymentAttemptId}`);
    if (!record || record.orderId !== v.orderId) fail('PAYMENT_ATTEMPT_MISSING', 'No saved payment attempt matches this order.');
    return record;
  };
  const resolvePayment = async (v, query, requestId) => {
    const record = attemptFor(v);
    const operation = query ? 'query' : 'submit';
    const audit = (value, action, extra = {}) => store.transaction((tx) => appendPaymentAudit(tx, value,
      { action, requestId, operation, now, ...extra }));
    if (['succeeded', 'declined'].includes(record.paymentStatus)) {
      audit(record, 'saved_result_reused');
      return outcome(record);
    }
    audit(record, 'provider_call_started');
    const input = { orderId: record.orderId, paymentAttemptId: record.paymentAttemptId,
      amountInPence: record.amountInPence, testScenario: record.testScenario };
    let response, requestError;
    try {
      response = await request(query ? `/payments/${encodeURIComponent(record.paymentAttemptId)}` : '/payments', query ? undefined : input);
      if (query && response.status === 404) {
        audit(record, 'missing_attempt_resubmitted', { httpStatus: 404 });
        response = await request('/payments', input);
      }
    } catch (error) {
      if (error instanceof IntegrationError) {
        audit(record, 'provider_call_rejected', { error: { code: error.code, message: error.message } });
        throw error;
      }
      requestError = { code: 'SANDBOX_CONNECTION_ERROR', message: error.message || 'Sandbox connection failed.',
        name: error.name || 'Error', ...(typeof error.cause?.code === 'string' ? { causeCode: error.cause.code } : {}) };
      // A transport failure has no HTTP response/status to report.
      response = {};
    }
    if (response.status !== 200 && !requestError) {
      requestError = { code: `SANDBOX_HTTP_${response.status}`, message: `Sandbox returned HTTP ${response.status}.` };
    }
    let value = { ...record, paymentStatus: 'unknown', paymentReference: null };
    if (response.status === 200) {
      const result = response.body;
      if (!result || result.orderId !== record.orderId || result.paymentAttemptId !== record.paymentAttemptId
          || result.amountInPence !== record.amountInPence || result.paymentProvider !== 'simulated'
          || !['succeeded', 'declined', 'unknown'].includes(result.paymentStatus)
          || (result.paymentStatus === 'succeeded' && !isId(result.paymentReference))) {
        const message = 'The sandbox result does not match the saved order and attempt.';
        audit(record, 'provider_result_rejected', { httpStatus: response.status,
          error: { code: 'PAYMENT_RESULT_MISMATCH', message } });
        fail('PAYMENT_RESULT_MISMATCH', message);
      }
      value = { ...record, ...result };
    }
    const resolved = store.transaction((tx) => {
      const current = tx.get(`integration-attempt:${record.paymentAttemptId}`);
      if (['succeeded', 'declined'].includes(current.paymentStatus)) {
        if (value.paymentStatus !== 'unknown' && value.paymentStatus !== current.paymentStatus) {
          appendPaymentAudit(tx, current, { action: 'provider_result_conflict', requestId, operation, now,
            error: { code: 'PAYMENT_RESULT_CONFLICT', message: 'A final payment result cannot change to a different outcome.' } });
          return { conflict: true };
        }
        appendPaymentAudit(tx, current, { action: 'late_result_ignored', requestId, operation, now,
          fromStatus: value.paymentStatus, ...(requestError ? { error: requestError } : {}), httpStatus: response.status });
        return { result: outcome(current) };
      }
      tx.put(`integration-attempt:${record.paymentAttemptId}`, value);
      appendPaymentAudit(tx, value, { action: 'provider_result_recorded', requestId, operation, now,
        fromStatus: current.paymentStatus, httpStatus: response.status, ...(requestError ? { error: requestError } : {}) });
      return { result: outcome(value) };
    });
    if (resolved.conflict) fail('PAYMENT_RESULT_CONFLICT', 'A final payment result cannot change to a different outcome.');
    return resolved.result;
  };
  const customerNotice = async (name, job, variables) => {
    await publish(name, job.variables.orderId, `${job.variables.orderId}:${job.jobKey}`, variables);
    return {};
  };

  return {
    async 'handoff-payment'(job) {
      const order = savedOrder(store, job.variables.orderId);
      const producerOrders = savedProducerOrders(store, order);
      const variables = { orderId: order.orderId, checkoutId: order.checkoutId, customerId: order.customerId,
        orderStatus: order.orderStatus, amountInPence: order.amountInPence, currency: 'GBP', producerOrders,
        paymentStatus: 'pending', canRetry: true, paymentAttemptsRemaining: maxAttempts, paymentWaitDuration };
      const marketplacePaymentInstanceKey = await startPaymentProcess({ order, variables, processDefinitionId: marketplaceProcessId }, { client, store });
      const customerPaymentInstanceKey = await startPaymentProcess({ order, variables, processDefinitionId: customerProcessId }, { client, store });
      return { paymentHandoffStatus: 'accepted', marketplacePaymentInstanceKey, customerPaymentInstanceKey };
    },
    async 'c-submit'(job) {
      const v = job.variables;
      savedOrder(store, v.orderId);
      if (!['approve', 'decline', 'outage'].includes(v.testScenario)) fail('INVALID_PAYMENT_SCENARIO', 'Select a supported payment scenario.');
      const paymentSubmissionId = `SUB-${job.jobKey}`;
      const data = { orderId: v.orderId, paymentSubmissionId, paymentMethod: 'sandbox',
        testCardToken: v.testCardToken === 'test-card-valid' ? v.testCardToken : 'test-card-invalid', testScenario: v.testScenario };
      const saved = store.setIfAbsent(`payment-submission:${paymentSubmissionId}`, data);
      if (JSON.stringify(saved) !== JSON.stringify(data)) fail('PAYMENT_SUBMISSION_CONFLICT', 'Repeated submission has different payment details.');
      await publish('PaymentDetails', v.orderId, paymentSubmissionId, data);
      return { paymentSubmissionId };
    },
    async 'c-cancel'(job) { return customerNotice('Cancellation', job, { orderId: job.variables.orderId }); },
    async 'b-request-card-validation'(job) {
      const cardCheckId = `CHECK-${job.jobKey}`;
      const response = await request('/card-checks', { cardCheckId, testCardToken: job.variables.testCardToken });
      if (response.status !== 200) throw new Error('Card service unavailable.');
      if (response.body.cardCheckId !== cardCheckId || typeof response.body.cardValid !== 'boolean') fail('CARD_RESULT_MISMATCH', 'Invalid card-check acknowledgement.');
      await publish('CardValidationResult', cardCheckId, cardCheckId, { cardValid: response.body.cardValid });
      return { cardCheckId };
    },
    async 'b-notify-card-check-failed'(job) { return customerNotice('CardCheckFailed', job, { cardValid: false, canRetry: true, retryPayment: false }); },
    async 'b-attempt'(job) { return createAttempt(job.variables, { store, maxAttempts, now }); },
    async 'b-request'(job) {
      const result = await resolvePayment(job.variables, false, String(job.jobKey ?? ''));
      await publish('ProviderResult', result.paymentAttemptId, result.paymentAttemptId, result);
      return {};
    },
    async 'b-query'(job) {
      const result = await resolvePayment(job.variables, true, String(job.jobKey ?? ''));
      await publish('StatusResult', result.paymentAttemptId, job.jobKey, result);
      return {};
    },
    async 'b-record'(job) {
      const record = attemptFor(job.variables);
      if (record.paymentStatus !== 'succeeded' || record.paymentReference !== job.variables.paymentReference) fail('PAYMENT_NOT_CONFIRMED', 'Record only a matching confirmed sandbox payment.');
      const saved = store.setIfAbsent(`payment-record:${record.orderId}`, outcome(record));
      if (JSON.stringify(saved) !== JSON.stringify(outcome(record))) fail('PAYMENT_CONFLICT', 'This order already has a different recorded payment.');
      return outcome(record);
    },
    async 'b-commission'(job) {
      const order = savedOrder(store, job.variables.orderId);
      return calculateCommission(savedProducerOrders(store, order));
    },
    async 'b-decline'(job) {
      const record = attemptFor(job.variables);
      if (record.paymentStatus !== 'declined') fail('PAYMENT_NOT_DECLINED', 'Notify a decline only for a declined attempt.');
      const remaining = Math.max(0, maxAttempts - store.get(`order-attempts:${record.orderId}`).length);
      return customerNotice('Decline', job, { cardValid: job.variables.cardValid, paymentStatus: 'declined',
        canRetry: remaining > 0, paymentAttemptsRemaining: remaining, retryPayment: false });
    },
    async 'b-close'(job) {
      return store.transaction((tx) => {
        const order = savedOrder(tx, job.variables.orderId);
        const attempts = tx.get(`order-attempts:${order.orderId}`) ?? [];
        if (order.orderStatus === 'confirmed' || attempts.some((key) => tx.get(`integration-attempt:${key}`)?.paymentStatus !== 'declined')) {
          fail('PAYMENT_OUTCOME_UNRESOLVED', 'A paid or unresolved order cannot be cancelled as an unpaid order.');
        }
        tx.put(`checkout:${order.checkoutId}`, { ...order, orderStatus: 'cancelled' });
        for (const part of savedProducerOrders(tx, order)) tx.put(`producer-order:${JSON.stringify([order.orderId, part.producerId])}`, { ...part, producerOrderStatus: 'cancelled' });
        return { orderStatus: 'cancelled' };
      });
    },
    async 'b-ack'(job) {
      if (savedOrder(store, job.variables.orderId).orderStatus !== 'cancelled') fail('ORDER_NOT_CANCELLED', 'Record cancellation before acknowledging it.');
      return customerNotice('Cancelled', job, { orderStatus: 'cancelled' });
    },
    async 'b-customer'(job) {
      const order = savedOrder(store, job.variables.orderId);
      if (order.orderStatus !== 'confirmed' || !store.get(`inventory-deduction:${order.orderId}`)) fail('ORDER_NOT_READY', 'Confirm the paid order and inventory before customer confirmation.');
      return customerNotice('ConfirmationConfirmed', job, { orderId: order.orderId, orderStatus: 'confirmed',
        cardValid: job.variables.cardValid,
        amountInPence: order.amountInPence, amountInPounds: order.amountInPence / 100,
        producerOrders: savedProducerOrders(store, order), paymentReference: order.paymentReference });
    },
  };
}

export async function processIntegrationJob(job, { client, handlers, jobType = job.type }) {
  let variables;
  try { variables = await handlers[jobType](job); }
  catch (error) {
    const retries = error instanceof IntegrationError ? 0 : Math.max(0, (Number.isInteger(job.retries) ? job.retries : 1) - 1);
    await client.post(`/jobs/${job.jobKey}/failure`, { retries, errorMessage: error instanceof IntegrationError
      ? `${error.code}: ${error.message}` : 'The integration service is unavailable. Check worker/service configuration.',
    ...(retries ? { retryBackOff: 2000 } : {}) });
    return { status: 'failed', errorCode: error.code, retries };
  }
  await client.post(`/jobs/${job.jobKey}/completion`, { variables });
  return { status: 'completed', variables };
}
