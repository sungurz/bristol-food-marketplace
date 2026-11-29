import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createCamundaClient, CamundaApiError } from './camunda-stock-worker.js';
import { createWorkflowStore } from './workflow-store.js';
import { confirmPaidOrder, updatePaidInventory, notifyPaidProducers, FollowUpError } from './payment-follow-up.js';
import { createProducerNotifier } from './producer-notifications.js';

export const FOLLOW_UP_JOB_TYPES = ['b-confirm', 'b-inventory', 'b-producer'];
const VARIABLES = ['orderId', 'paymentStatus', 'paymentAttemptId', 'paymentReference', 'paymentProvider', 'amountInPence', 'producerOrder'];

export async function processFollowUpJob(job, { client, store, notify, now, jobType = job.type }) {
  const path = `/jobs/${encodeURIComponent(job.jobKey)}`;
  let variables;
  try {
    const options = { store, notify, producerId: job.variables?.producerOrder?.producerId, ...(now ? { now } : {}) };
    if (jobType === 'b-confirm') variables = confirmPaidOrder(job.variables, options);
    else if (jobType === 'b-inventory') variables = updatePaidInventory(job.variables, options);
    else if (jobType === 'b-producer') variables = await notifyPaidProducers(job.variables, options);
    else throw new FollowUpError('UNKNOWN_JOB_TYPE', 'Unsupported payment follow-up task.');
  } catch (error) {
    const retryable = !(error instanceof FollowUpError) || error.retryable;
    const retries = retryable ? Math.max(0, (Number.isInteger(job.retries) ? job.retries : 1) - 1) : 0;
    const errorCode = error instanceof FollowUpError ? error.code : 'FOLLOW_UP_UNAVAILABLE';
    const followUpStatus = errorCode === 'PRODUCER_NOTIFICATION_FAILED' ? 'notification_retry_required' : 'review_required';
    const producerNotificationResults = store.list('notification:').map(({ value }) => value)
      .filter((value) => value.orderId === job.variables?.orderId)
      .map(({ producerId, status, attempts }) => ({ producerId, status, attempts }));
    if (job.processInstanceKey) await client.put(`/element-instances/${encodeURIComponent(job.processInstanceKey)}/variables`, {
      variables: { followUpStatus, followUpError: errorCode, producerNotificationResults }, local: true,
    });
    await client.post(`${path}/failure`, { retries,
      errorMessage: error instanceof FollowUpError ? `${errorCode}: ${error.message}` : 'The follow-up store or notification service is unavailable.',
      ...(retries ? { retryBackOff: 2000 } : {}) });
    return { status: 'failed', retries, errorCode };
  }
  if (jobType === 'b-producer' && job.processInstanceKey) {
    const messages = store.list('notification:').map(({ value }) => value).filter((value) => value.orderId === job.variables?.orderId);
    if (messages.length && messages.every((message) => message.status === 'sent')) {
      await client.put(`/element-instances/${encodeURIComponent(job.processInstanceKey)}/variables`, {
        variables: { followUpStatus: 'completed' }, local: true,
      });
    }
  }
  await client.post(`${path}/completion`, { variables: { ...variables, followUpError: null } });
  return { status: 'completed', variables };
}

export async function runFollowUpWorker({ client, store, notify, signal, log = console.log,
  jobTimeoutMs = 300000, activationTimeoutMs = 1000, pollMs = 500 }) {
  let backoff = pollMs;
  log(`Waiting for ${FOLLOW_UP_JOB_TYPES.join(', ')} jobs.`);
  while (!signal?.aborted) {
    try {
      for (const type of FOLLOW_UP_JOB_TYPES) {
        if (signal?.aborted) break;
        const response = await client.post('/jobs/activation', { type, worker: 'brfn-follow-up-worker',
          timeout: jobTimeoutMs, requestTimeout: activationTimeoutMs, maxJobsToActivate: 1, fetchVariable: VARIABLES }, signal);
        if (!Array.isArray(response?.jobs)) throw new Error('Camunda activation response has no jobs list.');
        for (const job of response.jobs) {
          const result = await processFollowUpJob(job, { client, store, notify, jobType: type });
          log(`Follow-up job ${job.jobKey} (${type}): ${result.status}.`);
        }
      }
      backoff = pollMs;
    } catch (error) {
      if (signal?.aborted) break;
      log(error instanceof CamundaApiError && [404, 409].includes(error.status)
        ? 'Follow-up job is no longer active; its saved effects remain safe to retry.'
        : 'Follow-up request failed; retrying after a delay.');
      backoff = Math.min(backoff * 2, 10000);
    }
    try { await delay(backoff, undefined, { signal }); } catch (error) { if (!signal?.aborted) throw error; }
  }
}

export function readFollowUpConfig(env = process.env) {
  if (!env.BRFN_STATE_DB?.trim()) throw new Error('Set BRFN_STATE_DB to the same database used by checkout and stock workers.');
  const integer = (name, fallback) => {
    const value = env[name] === undefined ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number.`);
    return value;
  };
  const timeoutMs = integer('CAMUNDA_REQUEST_TIMEOUT_MS', 10000);
  const activationTimeoutMs = integer('CAMUNDA_ACTIVATION_TIMEOUT_MS', 1000);
  const notificationTimeoutMs = integer('NOTIFICATION_TIMEOUT_MS', 5000);
  const jobTimeoutMs = integer('FOLLOW_UP_JOB_TIMEOUT_MS', 300000);
  if (activationTimeoutMs >= timeoutMs || notificationTimeoutMs + 2 * timeoutMs >= jobTimeoutMs) {
    throw new Error('HTTP and notification timeouts must fit inside the follow-up job lease.');
  }
  return { database: resolve(env.BRFN_STATE_DB),
    client: { url: env.CAMUNDA_REST_URL || 'http://localhost:8080/v2', token: env.CAMUNDA_TOKEN, timeoutMs },
    notification: { url: env.PRODUCER_NOTIFICATION_URL, token: env.PRODUCER_NOTIFICATION_TOKEN, timeoutMs: notificationTimeoutMs },
    activationTimeoutMs, jobTimeoutMs, pollMs: integer('FOLLOW_UP_POLL_MS', 500) };
}

async function main() {
  const config = readFollowUpConfig();
  const store = createWorkflowStore({ database: config.database });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await runFollowUpWorker({ ...config, store, client: createCamundaClient(config.client),
      notify: createProducerNotifier({ store, ...config.notification }), signal: controller.signal });
  } finally {
    store.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`Follow-up worker could not start: ${error.message}`); process.exitCode = 1; });
}
