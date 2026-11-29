import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createCamundaClient } from '../src/camunda-stock-worker.js';

const input = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : {
  basket: { items: [{ producerId: 'farm-a', productId: 'apples', quantity: 2 }, { producerId: 'farm-b', productId: 'bread', quantity: 1 }] },
};
if (!input.basket) throw new Error('The input file must contain a basket.');
const checkoutId = `CHK-${randomUUID()}`;
const client = createCamundaClient({ url: process.env.CAMUNDA_REST_URL || 'http://localhost:8080/v2', token: process.env.CAMUNDA_TOKEN });
const started = await client.post('/process-instances', { processDefinitionId: process.env.CHECKOUT_PROCESS_ID || 'Process_1pnlr6v',
  businessId: checkoutId, variables: { checkoutId, customerId: process.env.CUSTOMER_ID || 'DEMO-CUSTOMER', basket: input.basket } });
console.log(JSON.stringify({ checkoutId, processInstanceKey: started.processInstanceKey,
  next: 'Open local Tasklist and complete the delivery/collection and order review forms.' }, null, 2));
