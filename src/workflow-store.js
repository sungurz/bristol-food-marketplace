import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { validateStockData } from './stock-validation.js';

export const INVENTORY_KEY = 'inventory:products';

// Checkout, inventory and the notification outbox share one local transaction store.
export function createWorkflowStore({ database }) {
  if (typeof database !== 'string' || !database.trim()) throw new Error('Set BRFN_STATE_DB to a database file.');
  const filename = database === ':memory:' ? database : resolve(database);
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec('CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
  const read = db.prepare('SELECT value FROM records WHERE key = ?');
  const insert = db.prepare('INSERT OR IGNORE INTO records (key, value) VALUES (?, ?)');
  const write = db.prepare('INSERT INTO records (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const encode = (key, value) => {
    if (typeof key !== 'string' || !key.trim() || value === undefined) throw new TypeError('A record needs a key and JSON value.');
    return JSON.stringify(value);
  };
  const get = (key) => {
    const row = read.get(key);
    return row ? JSON.parse(row.value) : undefined;
  };
  const put = (key, value) => { write.run(key, encode(key, value)); return get(key); };
  const setIfAbsent = (key, value) => { insert.run(key, encode(key, value)); return get(key); };
  const list = (prefix = '') => db.prepare('SELECT key, value FROM records ORDER BY key').all()
    .filter((row) => row.key.startsWith(prefix)).map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
  const transaction = (action) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action({ get, put, setIfAbsent, list });
      if (result && typeof result.then === 'function') throw new Error('Do not perform asynchronous work inside a database transaction.');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return { get, put, setIfAbsent, list, transaction, close: () => db.close() };
}

export function initialiseInventory(store, products) {
  if (validateStockData(products).length) throw new Error('The initial inventory has invalid or duplicate product records.');
  // Starting a worker again must never replenish quantities already sold.
  return store.setIfAbsent(INVENTORY_KEY, products);
}
