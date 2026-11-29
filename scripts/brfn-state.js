import { readFile } from 'node:fs/promises';
import { createWorkflowStore, initialiseInventory, INVENTORY_KEY } from '../src/workflow-store.js';

const store = createWorkflowStore({ database: process.env.BRFN_STATE_DB });
try {
  const [command, producerId, productId, quantity] = process.argv.slice(2);
  if (command === 'init') {
    const products = JSON.parse(await readFile(process.env.STOCK_FILE || 'examples/stock-catalogue.json', 'utf8'));
    initialiseInventory(store, products);
    console.log('Shared inventory is initialised. Existing quantities were preserved.');
  } else if (command === 'show') {
    console.log(JSON.stringify({ inventory: store.get(INVENTORY_KEY),
      orders: store.list('checkout:').map(({ value }) => value),
      notifications: store.list('notification:').map(({ value }) => value),
      producerInbox: store.list('producer-inbox:').map(({ value }) => value) }, null, 2));
  } else if (command === 'stock') {
    const amount = Number(quantity);
    if (!producerId || !productId || quantity === undefined || !Number.isSafeInteger(amount) || amount < 0) {
      throw new Error('Usage: node scripts/brfn-state.js stock PRODUCER PRODUCT NONNEGATIVE_QUANTITY');
    }
    store.transaction((tx) => {
      const products = tx.get(INVENTORY_KEY);
      if (!products?.some((p) => p.producerId === producerId && p.productId === productId)) throw new Error('Unknown inventory product.');
      tx.put(INVENTORY_KEY, products.map((p) => p.producerId === producerId && p.productId === productId
        ? { ...p, availableQuantity: amount, isAvailable: amount > 0 && p.isAvailable } : p));
    });
    console.log('Trusted inventory updated. The next stock check will read the new quantity.');
  } else throw new Error('Choose init, show, or stock.');
} finally { store.close(); }
