import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCamundaClient, processStockJob, readStockWorkerConfig } from './camunda-stock-worker.js';
import { createStockSource } from './stock-source.js';
import { createWorkflowStore } from './workflow-store.js';
import { processPrepareFulfilmentJob, createProducerOptionsSource, readPrepareFulfilmentConfig } from './camunda-fulfilment-worker.js';
import { processValidateFulfilmentJob } from './camunda-validate-fulfilment-worker.js';
import { processOrderJob } from './camunda-order-worker.js';
import { processFollowUpJob, FOLLOW_UP_JOB_TYPES } from './camunda-follow-up-worker.js';
import { createProducerNotifier } from './producer-notifications.js';
import { createIntegrationHandlers, processIntegrationJob, INTEGRATION_JOB_TYPES } from './payment-integration.js';

export const MARKETPLACE_JOB_TYPES = ['validate-stock', 'revalidate-stock', 'prepare-fulfilment', 'validate-fulfilment',
  'create-marketplace-order', 'create-producer-order', ...INTEGRATION_JOB_TYPES, ...FOLLOW_UP_JOB_TYPES];

export async function runMarketplaceWorker({ client, store, loadProducts, loadOptions, notify, handlers,
  signal, log = console.log, jobTypePrefix = '', activationTimeoutMs = 200, pollMs = 100 }) {
  while (!signal?.aborted) {
    // Leave request capacity for Tasklist, Operate and other workers.
    for (let offset = 0; offset < MARKETPLACE_JOB_TYPES.length && !signal?.aborted; offset += 4) {
      await Promise.all(MARKETPLACE_JOB_TYPES.slice(offset, offset + 4).map(async (type) => {
        try {
          const response = await client.post('/jobs/activation', { type: jobTypePrefix + type,
            worker: 'brfn-marketplace-worker', timeout: 300000, requestTimeout: activationTimeoutMs, maxJobsToActivate: 1 }, signal);
          if (!Array.isArray(response?.jobs)) throw new Error('Activation response has no jobs list.');
          for (const original of response.jobs) {
            const job = { ...original, type };
            let result;
            const dependencies = { client, store, loadProducts, loadOptions, notify, handlers, jobType: type };
            if (['validate-stock', 'revalidate-stock'].includes(type)) result = await processStockJob(job, dependencies);
            else if (type === 'prepare-fulfilment') result = await processPrepareFulfilmentJob(job, dependencies);
            else if (type === 'validate-fulfilment') result = await processValidateFulfilmentJob(job, dependencies);
            else if (['create-marketplace-order', 'create-producer-order'].includes(type)) result = await processOrderJob(job, dependencies);
            else if (FOLLOW_UP_JOB_TYPES.includes(type)) result = await processFollowUpJob(job, dependencies);
            else result = await processIntegrationJob(job, dependencies);
            log(`${type}: ${typeof result === 'string' ? result : result.status}${result?.errorCode ? ` (${result.errorCode})` : ''}`);
          }
        } catch (error) {
          if (!signal?.aborted) log(`${type}: request interrupted; any saved effects remain available on retry.`);
        }
      }));
    }
    try { await delay(pollMs, undefined, { signal }); } catch (error) { if (!signal?.aborted) throw error; }
  }
}

export function readMarketplaceConfig(env = process.env) {
  if (!env.BRFN_STATE_DB?.trim()) throw new Error('Set BRFN_STATE_DB and initialise inventory before starting the integrated worker.');
  const stock = readStockWorkerConfig(env);
  const preparation = readPrepareFulfilmentConfig(env);
  const maxAttempts = Number(env.PAYMENT_MAX_ATTEMPTS || 3);
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('PAYMENT_MAX_ATTEMPTS must be positive.');
  const paymentWaitDuration = env.PAYMENT_WAIT_DURATION || 'PT30S';
  if (!/^PT[1-9]\d*S$/.test(paymentWaitDuration)) throw new Error('PAYMENT_WAIT_DURATION must be a positive whole number of seconds, such as PT30S.');
  const jobTypePrefix = env.CAMUNDA_JOB_TYPE_PREFIX || '';
  if (!/^[a-zA-Z0-9_.:-]*$/.test(jobTypePrefix)) throw new Error('Invalid CAMUNDA_JOB_TYPE_PREFIX.');
  const sandboxUrl = env.SANDBOX_BASE_URL || 'http://127.0.0.1:8091';
  return { database: resolve(env.BRFN_STATE_DB), client: stock.client, source: stock.source,
    producerOptionsFile: preparation.producerOptionsFile, jobTypePrefix,
    integration: { sandboxUrl, maxAttempts, paymentWaitDuration, messagePrefix: env.CAMUNDA_MESSAGE_PREFIX || '',
      customerProcessId: env.PAYMENT_CUSTOMER_PROCESS_ID || 'Process_1hsv8ih',
      marketplaceProcessId: env.PAYMENT_MARKETPLACE_PROCESS_ID || 'Process_1esmub3' },
    notification: { url: env.PRODUCER_NOTIFICATION_URL || `${sandboxUrl.replace(/\/+$/, '')}/notifications`,
      token: env.PRODUCER_NOTIFICATION_TOKEN, timeoutMs: Number(env.NOTIFICATION_TIMEOUT_MS || 5000) } };
}
async function main() {
  const config = readMarketplaceConfig();
  const store = createWorkflowStore({ database: config.database });
  const client = createCamundaClient(config.client);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await runMarketplaceWorker({ ...config, store, client, signal: controller.signal,
      loadProducts: createStockSource(config.source), loadOptions: createProducerOptionsSource({ file: config.producerOptionsFile }),
      notify: createProducerNotifier({ store, ...config.notification }),
      handlers: createIntegrationHandlers({ ...config.integration, client, store }) });
  } finally {
    store.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
