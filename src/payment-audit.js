import { createHash } from 'node:crypto';

const prefix = (attemptId) => `payment-audit:${attemptId}:`;

// Called inside the same SQLite transaction as the corresponding state update.
// Identical observations from a reactivated job are deduplicated. A different
// outcome/error for that same job must still be retained after recovery.
export function appendPaymentAudit(tx, record, { action, requestId, operation, fromStatus,
  error, httpStatus, now = () => new Date() }) {
  if (typeof requestId !== 'string' || !requestId.trim()) throw new Error('Payment audit needs a stable request ID.');
  const identity = createHash('sha256').update(JSON.stringify([requestId, action, operation,
    record.paymentStatus, record.paymentReference ?? null, httpStatus, error])).digest('hex');
  const key = prefix(record.paymentAttemptId) + identity;
  if (tx.get(key)) return tx.get(key);
  const sequenceKey = `payment-audit-sequence:${record.paymentAttemptId}`;
  const sequence = (tx.get(sequenceKey) ?? 0) + 1;
  const event = { sequence, occurredAt: now().toISOString(), action, requestId,
    orderId: record.orderId, paymentAttemptId: record.paymentAttemptId,
    amountInPence: record.amountInPence, paymentStatus: record.paymentStatus,
    paymentReference: record.paymentReference ?? null, paymentProvider: record.paymentProvider,
    ...(operation ? { operation } : {}), ...(fromStatus ? { fromStatus } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}), ...(error ? { error } : {}) };
  tx.setIfAbsent(key, event);
  tx.put(sequenceKey, sequence);
  return event;
}

export function readPaymentAudit(store, paymentAttemptId) {
  if (typeof paymentAttemptId !== 'string' || !paymentAttemptId.trim()) throw new Error('Provide a payment attempt ID.');
  return store.list(prefix(paymentAttemptId)).map(({ value }) => value).sort((a, b) => a.sequence - b.sequence);
}
