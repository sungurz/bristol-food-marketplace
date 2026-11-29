import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createWorkflowStore } from './workflow-store.js';

const id = (value) => typeof value === 'string' && value.trim().length > 0;
const money = (value) => Number.isSafeInteger(value) && value > 0;
const scenarios = new Set(['approve', 'decline', 'outage']);
export class SandboxError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const reject = (status, message) => { throw new SandboxError(status, message); };

export function requestSandboxPayment(input, { store, outageQueries = 1 }) {
  if (!id(input?.orderId) || !id(input.paymentAttemptId) || !money(input.amountInPence) || !scenarios.has(input.testScenario)) {
    reject(400, 'Provide orderId, paymentAttemptId, a positive amountInPence and a supported testScenario.');
  }
  return store.transaction((tx) => {
    const key = `sandbox-payment:${input.paymentAttemptId}`;
    const previous = tx.get(key);
    if (previous) {
      if (JSON.stringify(previous.request) !== JSON.stringify(input)) reject(409, 'Payment attempt reused with different details.');
      return previous;
    }
    const approved = input.testScenario !== 'decline';
    const paidAttempt = tx.get(`sandbox-paid-order:${input.orderId}`);
    if (paidAttempt && paidAttempt !== input.paymentAttemptId) reject(409, 'This order already has a successful simulated payment.');
    const value = { request: input, orderId: input.orderId, paymentAttemptId: input.paymentAttemptId,
      amountInPence: input.amountInPence, paymentProvider: 'simulated',
      paymentStatus: approved ? 'succeeded' : 'declined',
      paymentReference: approved ? `SIM-${input.paymentAttemptId}` : null,
      simulatedChargeCount: approved ? 1 : 0,
      queriesRemaining: input.testScenario === 'outage' ? outageQueries : 0 };
    tx.put(key, value);
    if (approved) tx.put(`sandbox-paid-order:${input.orderId}`, input.paymentAttemptId);
    return value;
  });
}

export function querySandboxPayment(paymentAttemptId, { store }) {
  return store.transaction((tx) => {
    const key = `sandbox-payment:${paymentAttemptId}`;
    const value = tx.get(key);
    if (!value) reject(404, 'Payment attempt not found.');
    if (value.queriesRemaining > 0) {
      tx.put(key, { ...value, queriesRemaining: value.queriesRemaining - 1 });
      return { ...value, paymentStatus: 'unknown', paymentReference: null };
    }
    return value;
  });
}
const publicPayment = (value) => Object.fromEntries(['orderId', 'paymentAttemptId', 'amountInPence',
  'paymentStatus', 'paymentReference', 'paymentProvider'].map((name) => [name, value[name]]));

export function createSandboxServer({ store, outageQueries = 1, notificationFailures = {} }) {
  if (!Number.isSafeInteger(outageQueries) || outageQueries < 0) throw new Error('outageQueries must be a nonnegative integer.');
  const failures = new Map(Object.entries(notificationFailures));
  return createServer(async (request, response) => {
    const send = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/health') return send(200, { status: 'ready', mode: 'simulated' });
      if (request.method === 'GET' && url.pathname.startsWith('/payments/')) {
        return send(200, publicPayment(querySandboxPayment(decodeURIComponent(url.pathname.slice(10)), { store })));
      }
      if (request.method === 'GET' && url.pathname === '/producer-inbox') {
        const producerId = url.searchParams.get('producerId');
        if (!id(producerId)) reject(400, 'Specify one producerId.');
        return send(200, store.list('sandbox-notification:').map(({ value }) => value).filter((value) => value.producerId === producerId));
      }
      if (request.method !== 'POST') reject(404, 'Unknown sandbox endpoint.');
      let raw = '';
      for await (const chunk of request) {
        raw += chunk;
        if (raw.length > 100000) reject(413, 'Request is too large.');
      }
      let body;
      try { body = JSON.parse(raw); } catch { reject(400, 'Send a JSON request body.'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) reject(400, 'Send a JSON object.');
      if (url.pathname === '/card-checks') {
        if (!id(body.cardCheckId)) reject(400, 'cardCheckId is required.');
        return send(200, { cardCheckId: body.cardCheckId, cardValid: body.testCardToken === 'test-card-valid' });
      }
      if (url.pathname === '/payments') {
        const input = { orderId: body.orderId, paymentAttemptId: body.paymentAttemptId,
          amountInPence: body.amountInPence, testScenario: body.testScenario };
        if (request.headers['idempotency-key'] !== input.paymentAttemptId) reject(400, 'Idempotency-Key must match paymentAttemptId.');
        const value = requestSandboxPayment(input, { store, outageQueries });
        if (input.testScenario === 'outage') return send(503, { paymentStatus: 'unknown', message: 'Simulated lost payment reply. Reconcile this same attempt.' });
        return send(200, publicPayment(value));
      }
      if (url.pathname === '/notifications') {
        if (!id(body.notificationId) || !id(body.producerId) || !id(body.orderId)
            || body.producerOrder?.orderId !== body.orderId || body.producerOrder?.producerId !== body.producerId
            || request.headers['idempotency-key'] !== body.notificationId || body.producerOrders !== undefined) {
          reject(400, 'Supply one producer-specific message and a matching Idempotency-Key.');
        }
        const key = `sandbox-notification:${body.notificationId}`;
        const previous = store.get(key);
        if (previous && JSON.stringify(previous) !== JSON.stringify(body)) reject(409, 'Notification ID reused for different details.');
        if (!previous && (failures.get(body.producerId) ?? 0) > 0) {
          failures.set(body.producerId, failures.get(body.producerId) - 1);
          return send(503, { message: 'Simulated producer notification outage.' });
        }
        store.setIfAbsent(key, body);
        return send(200, { notificationId: body.notificationId, status: 'accepted' });
      }
      reject(404, 'Unknown sandbox endpoint.');
    } catch (error) {
      if (!response.headersSent) send(error instanceof SandboxError ? error.status : 500,
        { message: error instanceof SandboxError ? error.message : 'Sandbox service unavailable.' });
      else response.destroy();
    }
  });
}

async function main() {
  const database = process.env.SANDBOX_STATE_DB || (process.env.BRFN_STATE_DB ? `${process.env.BRFN_STATE_DB}.sandbox.sqlite` : undefined);
  const store = createWorkflowStore({ database });
  const port = Number(process.env.SANDBOX_PORT || 8091);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SANDBOX_PORT must be a valid port.');
  const server = createSandboxServer({ store, outageQueries: Number(process.env.SANDBOX_OUTAGE_QUERIES ?? 1) });
  server.once('error', (error) => { store.close(); console.error(error.message); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => console.log(`Simulated card, payment and producer service: http://127.0.0.1:${port}`));
  const stop = () => { server.close(() => store.close()); server.closeIdleConnections(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
