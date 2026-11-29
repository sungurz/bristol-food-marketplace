import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { runMarketplaceWorker, MARKETPLACE_JOB_TYPES } from '../src/camunda-marketplace-worker.js';

test('marketplace polling leaves capacity for task submissions and visits every job type', async () => {
  const controller = new AbortController();
  const visited = new Set();
  let active = 0, peak = 0;
  const client = { async post(path, request) {
    assert.equal(path, '/jobs/activation');
    active++; peak = Math.max(peak, active);
    visited.add(request.type);
    await delay(5);
    active--;
    if (visited.size === MARKETPLACE_JOB_TYPES.length && active === 0) controller.abort();
    return { jobs: [] };
  } };
  await runMarketplaceWorker({client, signal: controller.signal, log: () => {}, pollMs: 1});
  assert.deepEqual([...visited].sort(), [...MARKETPLACE_JOB_TYPES].sort());
  assert.ok(peak <= 4, `Expected at most four concurrent requests, got ${peak}`);
  assert.ok(peak > 1);
});
