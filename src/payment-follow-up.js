import { calculateCommission } from './calculate-commission.mjs';
import { validateBasket } from './stock-validation.js';
import { INVENTORY_KEY } from './workflow-store.js';

const isId = (value) => typeof value === 'string' && value.trim().length > 0;
const producerKey = (orderId, producerId) => `producer-order:${JSON.stringify([orderId, producerId])}`;
export const notificationKey = (orderId, producerId) => `notification:${JSON.stringify([orderId, producerId])}`;

export class FollowUpError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.name = 'FollowUpError';
    this.code = code;
    this.retryable = retryable;
  }
}
const fail = (code, message, options) => { throw new FollowUpError(code, message, options); };

function readPaidOrder(tx, input) {
  if (!isId(input?.orderId) || input.paymentStatus !== 'succeeded'
      || !isId(input.paymentAttemptId) || !isId(input.paymentReference)
      || !['simulated', 'sandbox'].includes(input.paymentProvider)) {
    fail('PAYMENT_NOT_CONFIRMED', 'A correlated successful sandbox payment is required before follow-up.');
  }
  const checkoutId = tx.get(`order:${input.orderId}`);
  const order = checkoutId && tx.get(`checkout:${checkoutId}`);
  if (!order || order.orderId !== input.orderId) fail('ORDER_NOT_FOUND', 'The payment does not identify a saved order.');
  if (!Number.isSafeInteger(input.amountInPence) || input.amountInPence !== order.amountInPence) {
    fail('PAYMENT_AMOUNT_MISMATCH', 'The paid amount must match the saved, confirmed order amount.');
  }
  if (!['awaiting_payment', 'confirmed'].includes(order.orderStatus)) {
    fail('ORDER_NOT_PAYABLE', 'This order cannot accept successful-payment follow-up in its current state.');
  }
  const producerOrders = Object.keys(order.producerParts ?? {}).map((producerId) => {
    const part = tx.get(producerKey(order.orderId, producerId));
    if (!part || part.orderId !== order.orderId || part.producerId !== producerId) {
      fail('PRODUCER_ORDER_MISSING', 'Every producer order must be saved before payment follow-up.');
    }
    return part;
  });
  if (!producerOrders.length) fail('PRODUCER_ORDER_MISSING', 'The saved order has no producer orders.');
  const receipt = {
    orderId: order.orderId, paymentAttemptId: input.paymentAttemptId,
    paymentReference: input.paymentReference, paymentProvider: input.paymentProvider,
    amountInPence: input.amountInPence,
  };
  const saved = tx.get(`paid-order:${order.orderId}`);
  if (saved && JSON.stringify(saved) !== JSON.stringify(receipt)) {
    fail('PAYMENT_CONFLICT', 'This order already has a different successful payment. Reconcile it before continuing.');
  }
  for (const key of [`payment-reference:${JSON.stringify([receipt.paymentProvider, receipt.paymentReference])}`,
    `payment-attempt:${receipt.paymentAttemptId}`]) {
    const owner = tx.get(key);
    if (owner && owner !== order.orderId) fail('PAYMENT_CONFLICT', 'The payment reference or attempt belongs to another order.');
  }
  return { order, producerOrders, receipt };
}

export function confirmPaidOrder(input, { store, now = () => new Date() }) {
  return store.transaction((tx) => {
    const { order, producerOrders, receipt } = readPaidOrder(tx, input);
    const allocations = calculateCommission(producerOrders);
    if (producerOrders.reduce((sum, part) => sum + part.producerSubtotalInPence, 0) !== order.amountInPence) {
      fail('ORDER_AMOUNT_MISMATCH', 'Producer totals do not match the saved order.');
    }
    if (tx.get(`paid-order:${order.orderId}`)) {
      // Later producer fulfilment must not be rolled back by a repeated payment signal.
      return { orderStatus: order.orderStatus, producerOrders,
        commissionTotalInPence: allocations.commissionTotalInPence, followUpStatus: 'confirmed' };
    }
    const confirmedAt = order.confirmedAt ?? now().toISOString();
    tx.put(`paid-order:${order.orderId}`, receipt);
    tx.put(`payment-reference:${JSON.stringify([receipt.paymentProvider, receipt.paymentReference])}`, order.orderId);
    tx.put(`payment-attempt:${receipt.paymentAttemptId}`, order.orderId);
    tx.put(`checkout:${order.checkoutId}`, { ...order, orderStatus: 'confirmed', confirmedAt, ...receipt });
    const confirmed = allocations.producerOrders.map((part) => {
      const value = { ...part, producerOrderStatus: 'confirmed', confirmedAt };
      tx.put(producerKey(order.orderId, part.producerId), value);
      return value;
    });
    return { orderStatus: 'confirmed', producerOrders: confirmed,
      commissionTotalInPence: allocations.commissionTotalInPence, followUpStatus: 'confirmed' };
  });
}

export function updatePaidInventory(input, { store, now = () => new Date() }) {
  return store.transaction((tx) => {
    const { order, producerOrders } = readPaidOrder(tx, input);
    if (!tx.get(`paid-order:${order.orderId}`) || order.orderStatus !== 'confirmed') {
      fail('ORDER_NOT_CONFIRMED', 'Confirm the paid order before updating inventory.');
    }
    const key = `inventory-deduction:${order.orderId}`;
    const previous = tx.get(key);
    if (previous) return { inventoryUpdated: true, inventoryDeduction: previous, followUpStatus: 'inventory_updated' };
    const products = tx.get(INVENTORY_KEY);
    const items = producerOrders.flatMap((part) => part.items.map((item) => ({
      producerId: part.producerId, productId: item.productId, quantity: item.quantity,
    })));
    const validation = validateBasket({ items }, products);
    if (!validation.canCheckout) {
      fail('PAID_STOCK_REVIEW_REQUIRED', 'Payment succeeded but current inventory cannot fulfil the order. Pause for stock reconciliation; do not charge again.');
    }
    const quantities = new Map();
    for (const item of items) {
      const product = JSON.stringify([item.producerId, item.productId]);
      quantities.set(product, (quantities.get(product) ?? 0) + item.quantity);
    }
    const updated = products.map((product) => {
      const quantity = quantities.get(JSON.stringify([product.producerId, product.productId]));
      if (quantity === undefined) return product;
      const availableQuantity = product.availableQuantity - quantity;
      return { ...product, availableQuantity, isAvailable: product.isAvailable && availableQuantity > 0 };
    });
    const deduction = { orderId: order.orderId, items, updatedAt: now().toISOString() };
    tx.put(INVENTORY_KEY, updated);
    tx.put(key, deduction);
    // Save the messages in the same commit as the deduction, before sending anything.
    for (const part of producerOrders) {
      const notificationId = notificationKey(order.orderId, part.producerId);
      tx.setIfAbsent(notificationId, {
        notificationId, orderId: order.orderId, producerId: part.producerId,
        status: 'pending', attempts: 0,
        payload: { notificationId, orderId: order.orderId, producerId: part.producerId,
          producerOrder: part },
      });
    }
    return { inventoryUpdated: true, inventoryDeduction: deduction, followUpStatus: 'inventory_updated' };
  });
}

export async function notifyPaidProducers(input, { store, notify, producerId, now = () => new Date() }) {
  const messages = store.transaction((tx) => {
    const { order, producerOrders } = readPaidOrder(tx, input);
    if (!tx.get(`inventory-deduction:${order.orderId}`)) fail('INVENTORY_NOT_UPDATED', 'Update inventory before notifying producers.');
    if (producerId !== undefined && !producerOrders.some((part) => part.producerId === producerId)) {
      fail('PRODUCER_NOT_IN_ORDER', 'The notification task does not identify a producer in this order.');
    }
    return producerOrders.filter((part) => producerId === undefined || part.producerId === producerId).map((part) => {
      const record = tx.get(notificationKey(order.orderId, part.producerId));
      if (!record) fail('NOTIFICATION_MISSING', 'The saved producer notification is missing.');
      return record;
    });
  });
  for (const message of messages) {
    if (message.status === 'sent') continue;
    store.transaction((tx) => {
      const current = tx.get(message.notificationId);
      tx.put(message.notificationId, { ...current, attempts: current.attempts + 1 });
    });
    try {
      await notify(message.payload);
      store.transaction((tx) => {
        const current = tx.get(message.notificationId);
        tx.put(message.notificationId, { ...current, status: 'sent', sentAt: current.sentAt ?? now().toISOString(), lastError: null });
      });
    } catch {
      store.transaction((tx) => {
        const current = tx.get(message.notificationId);
        if (current.status !== 'sent') tx.put(message.notificationId, {
          ...current, status: 'failed', lastError: 'The producer notification was not acknowledged.',
        });
      });
    }
  }
  const results = messages.map((message) => {
    const { producerId, status, attempts, lastError } = store.get(message.notificationId);
    return { producerId, status, attempts, ...(lastError ? { lastError } : {}) };
  });
  if (results.some((result) => result.status !== 'sent')) {
    fail('PRODUCER_NOTIFICATION_FAILED', 'Some producer notifications need retry. Payment and inventory remain recorded.', { retryable: true });
  }
  return { producerNotificationResults: results, ...(producerId !== undefined ? { producerNotificationResult: results[0] } : {}), followUpStatus: 'completed' };
}
