import { readFile } from 'node:fs/promises';

const url = (process.env.CAMUNDA_REST_URL || 'http://localhost:8080/v2').replace(/\/+$/, '');
const resources = ['Diagrams/Customer checkout and order preparation.bpmn',
  'Diagrams/S2-04_Payment_and_Order_Confirmation_Operational.bpmn',
  ...['amend', 'fulfilment', 'review', 'stock-recovery'].map((name) => `forms/brfn-checkout-${name}.form`),
  'forms/form_1.form', 'forms/form_2.form', 'forms/form_3.form'];
const form = new FormData();
for (const name of resources) form.append('resources', new Blob([await readFile(new URL('../' + name, import.meta.url))]), name.split('/').at(-1));
const response = await fetch(url + '/deployments', { method: 'POST', body: form, signal: AbortSignal.timeout(30000),
  headers: process.env.CAMUNDA_TOKEN ? { Authorization: `Bearer ${process.env.CAMUNDA_TOKEN}` } : {} });
if (!response.ok) throw new Error(`Deployment failed (HTTP ${response.status}): ${await response.text()}`);
console.log('Deployed both operational diagrams and all seven Forms together.');
