import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearRetryRequest,
  createRetryRequest,
  loadRetryRequest,
  retryStorageKey,
  saveRetryRequest,
  shouldAbandonRequest,
  isValidRequestId,
} from '../lib/durable-request.mjs';

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

test('durable request stores an immutable JSON body and paths across reload', () => {
  const storage = memoryStorage();
  const request = createRetryRequest({
    idempotencyKey: '11111111-1111-4111-8111-111111111111',
    body: { storage_paths: ['workspace/bids/unfiled/a.pdf'], file_names: ['a.pdf'] },
    storagePaths: ['workspace/bids/unfiled/a.pdf'],
  });
  saveRetryRequest(storage, 'paid-create:new', request);

  const restored = loadRetryRequest(storage, 'paid-create:new');
  assert.deepEqual(restored, request);
  assert.equal(restored.body, request.body, 'serialized request body must be reused byte-for-byte');
});

test('retry storage is scoped and malformed or mismatched entries fail closed', () => {
  const storage = memoryStorage();
  const a = createRetryRequest({ idempotencyKey: crypto.randomUUID(), body: { a: 1 }, storagePaths: [] });
  saveRetryRequest(storage, 'subscription:project-a', a);
  assert.equal(loadRetryRequest(storage, 'subscription:project-b'), null);

  storage.setItem(retryStorageKey('subscription:project-a'), '{bad json');
  assert.equal(loadRetryRequest(storage, 'subscription:project-a'), null);
});

test('retry identity clears only on definitive client rejection after a failed start', () => {
  // A 2xx with a malformed response is ambiguous: paid work may be running.
  assert.equal(shouldAbandonRequest(200), false);
  assert.equal(shouldAbandonRequest(202), false);
  assert.equal(shouldAbandonRequest(400), true);
  assert.equal(shouldAbandonRequest(409), true);
  assert.equal(shouldAbandonRequest(429), true);
  assert.equal(shouldAbandonRequest(500), false);
  assert.equal(shouldAbandonRequest(503), false);
  assert.equal(shouldAbandonRequest(null), false);

  const storage = memoryStorage();
  const request = createRetryRequest({ idempotencyKey: crypto.randomUUID(), body: {}, storagePaths: [] });
  saveRetryRequest(storage, 'paid-reanalyze:estimate-a', request);
  clearRetryRequest(storage, 'paid-reanalyze:estimate-a');
  assert.equal(loadRetryRequest(storage, 'paid-reanalyze:estimate-a'), null);
});

test('successful response ids must be valid UUIDs before retry identity is cleared', () => {
  assert.equal(isValidRequestId('11111111-1111-4111-8111-111111111111'), true);
  assert.equal(isValidRequestId(undefined), false);
  assert.equal(isValidRequestId('undefined'), false);
  assert.equal(isValidRequestId('not-a-uuid'), false);
});

test('intentional replacement gets a fresh immutable identity', () => {
  const first = createRetryRequest({ idempotencyKey: crypto.randomUUID(), body: { estimate: 'one' }, storagePaths: [] });
  const second = createRetryRequest({ idempotencyKey: crypto.randomUUID(), body: { estimate: 'two' }, storagePaths: [] });
  assert.notEqual(first.idempotencyKey, second.idempotencyKey);
  assert.notEqual(first.body, second.body);
});
