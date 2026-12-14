import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_PAGES, PAGE, sumFolderBytes } from '../lib/folder-bytes.mjs';

/** A stub storage listing over a fixed set of objects. */
function stubList(objects, { failOn = -1 } = {}) {
  const calls = [];
  const list = async (prefix, { limit, offset }) => {
    calls.push({ prefix, limit, offset });
    if (calls.length - 1 === failOn) return { data: null, error: { message: 'listing failed' } };
    return { data: objects.slice(offset, offset + limit), error: null };
  };
  return { list, calls };
}

const obj = (size) => ({ name: `f-${size}`, metadata: { size } });

test('sums a folder that fits in one page', async () => {
  const { list, calls } = stubList([obj(1000), obj(2500), obj(500)]);
  const usage = await sumFolderBytes(list, 'ws/bids/BID-1');

  assert.deepEqual(usage, { bytes: 4000, complete: true, failed: false });
  assert.equal(calls.length, 1, 'a short page ends the walk');
  assert.equal(calls[0].prefix, 'ws/bids/BID-1');
});

test('walks every page when the folder spans several', async () => {
  const objects = Array.from({ length: PAGE * 2 + 7 }, () => obj(1000));
  const { list, calls } = stubList(objects);
  const usage = await sumFolderBytes(list, 'ws/bids/BID-1');

  assert.equal(usage.bytes, objects.length * 1000);
  assert.equal(usage.complete, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((c) => c.offset), [0, PAGE, PAGE * 2]);
});

test('an exactly-full last page is not mistaken for more to come', async () => {
  // The boundary that decides whether the walk stops: rows.length < PAGE.
  const objects = Array.from({ length: PAGE }, () => obj(10));
  const { list, calls } = stubList(objects);
  const usage = await sumFolderBytes(list, 'ws/bids/BID-1');

  assert.equal(usage.bytes, PAGE * 10);
  assert.equal(usage.complete, true, 'the empty page after a full one ends the walk');
  assert.equal(calls.length, 2);
});

test('a folder too large to walk reports an incomplete total, never a false all-clear', async () => {
  // Every page comes back full, so the walk runs out of pages. The sum is a
  // LOWER BOUND — reporting complete here is how a cap silently stops holding.
  const objects = Array.from({ length: PAGE * (MAX_PAGES + 5) }, () => obj(1000));
  const { list, calls } = stubList(objects);
  const usage = await sumFolderBytes(list, 'ws/bids/BID-1');

  assert.equal(usage.complete, false);
  assert.equal(usage.failed, false);
  assert.equal(calls.length, MAX_PAGES, 'the walk is bounded');
  assert.equal(usage.bytes, PAGE * MAX_PAGES * 1000);
});

test('folder placeholders and missing sizes count as zero, never NaN', async () => {
  // Supabase returns a placeholder row for a folder, with no metadata at all.
  const { list } = stubList([
    obj(1000),
    { name: '.emptyFolderPlaceholder', metadata: null },
    { name: 'nested', metadata: {} },
    { name: 'weird', metadata: { size: 'not-a-number' } },
    obj(2000),
  ]);
  const usage = await sumFolderBytes(list, 'ws/bids/BID-1');

  assert.equal(usage.bytes, 3000);
  assert.ok(Number.isFinite(usage.bytes), 'one bad row must not poison the sum');
  assert.equal(usage.complete, true);
});

test('a listing error is reported as failure, not as an empty folder', async () => {
  // Returning 0 bytes here would read as "plenty of room" and wave everything
  // through; the caller has to be able to tell the two apart.
  const { list } = stubList([obj(1000)], { failOn: 0 });
  const usage = await sumFolderBytes(list, 'ws/bids/BID-1');

  assert.deepEqual(usage, { bytes: 0, complete: false, failed: true });
});

test('a failure partway through discards the partial total', async () => {
  const objects = Array.from({ length: PAGE * 3 }, () => obj(1000));
  const { list } = stubList(objects, { failOn: 1 });
  const usage = await sumFolderBytes(list, 'ws/bids/BID-1');

  assert.equal(usage.failed, true);
  assert.equal(usage.bytes, 0, 'a partial sum must not be presented as a measurement');
});

test('a non-array payload is survivable', async () => {
  const list = async () => ({ data: null, error: null });
  assert.deepEqual(await sumFolderBytes(list, 'ws/bids/BID-1'), {
    bytes: 0,
    complete: true,
    failed: false,
  });
});
