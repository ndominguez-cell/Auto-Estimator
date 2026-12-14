const VERSION = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREFIX = 'ngu:durable-request:v1:';

export function isValidRequestId(value) {
  return typeof value === 'string' && UUID.test(value);
}

export function retryStorageKey(scope) {
  if (typeof scope !== 'string' || !scope.trim()) throw new TypeError('retry scope is required');
  return `${PREFIX}${scope}`;
}

export function createRetryRequest({ idempotencyKey, body, storagePaths }) {
  if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) {
    throw new TypeError('a valid idempotency key is required');
  }
  if (!Array.isArray(storagePaths) || storagePaths.some((path) => typeof path !== 'string')) {
    throw new TypeError('storagePaths must be an array of strings');
  }
  return Object.freeze({
    version: VERSION,
    idempotencyKey,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    storagePaths: Object.freeze([...storagePaths]),
  });
}

function parseRetryRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.version !== VERSION || typeof value.body !== 'string' || !UUID.test(value.idempotencyKey ?? '')) return null;
  if (!Array.isArray(value.storagePaths) || value.storagePaths.some((path) => typeof path !== 'string')) return null;
  try {
    JSON.parse(value.body);
  } catch {
    return null;
  }
  return createRetryRequest(value);
}

export function saveRetryRequest(storage, scope, request) {
  const valid = parseRetryRequest(request);
  if (!valid) throw new TypeError('invalid durable request');
  storage.setItem(retryStorageKey(scope), JSON.stringify(valid));
}

export function loadRetryRequest(storage, scope) {
  const key = retryStorageKey(scope);
  try {
    const value = parseRetryRequest(JSON.parse(storage.getItem(key) ?? 'null'));
    if (!value) storage.removeItem(key);
    return value;
  } catch {
    storage.removeItem(key);
    return null;
  }
}

export function clearRetryRequest(storage, scope) {
  storage.removeItem(retryStorageKey(scope));
}

export function shouldAbandonRequest(status) {
  // Called only after an acceptance attempt throws. A malformed 2xx response
  // is ambiguous because the server may already have accepted the paid job.
  return typeof status === 'number' && status >= 400 && status < 500;
}
