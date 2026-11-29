export function createProducerNotifier({ store, url, token, timeoutMs = 5000 }) {
  if (url) {
    const endpoint = new URL(url);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
      throw new Error('Use an HTTP(S) notification URL without embedded credentials.');
    }
  }
  return async (payload) => {
    if (!url) {
      // The local demonstration inbox is a durable receiving component, not an email service.
      const key = `producer-inbox:${payload.notificationId}`;
      const saved = store.setIfAbsent(key, payload);
      if (JSON.stringify(saved) !== JSON.stringify(payload)) throw new Error('Notification ID reused for different details.');
      return { notificationId: payload.notificationId, status: 'accepted' };
    }
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': payload.notificationId,
        ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error('Producer notification service did not accept the message.');
    const result = await response.json();
    if (result.notificationId !== payload.notificationId || result.status !== 'accepted') {
      throw new Error('Producer notification acknowledgement does not match the message.');
    }
    return result;
  };
}
