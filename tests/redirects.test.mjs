import assert from 'node:assert/strict';
import test from 'node:test';

import { safeRedirect } from '../lib/redirects.mjs';

const FALLBACK = '/dashboard';

test('same-origin paths pass through intact', () => {
  assert.equal(safeRedirect('/dashboard'), '/dashboard');
  assert.equal(safeRedirect('/invite/abc123'), '/invite/abc123');
  assert.equal(safeRedirect('/bids?sort=due&dir=asc'), '/bids?sort=due&dir=asc');
  assert.equal(safeRedirect('/estimates/7#totals'), '/estimates/7#totals');
});

test('backslash forms cannot escape the origin', () => {
  // The reported bypass: passes a "starts with / but not //" check, but
  // new URL() reads the backslash as a separator and lands on evil.example.
  for (const hostile of [
    '/\\evil.example',
    '/\\\\evil.example',
    '/\\/evil.example',
    '/\\t\\evil.example',
    '\\\\evil.example',
  ]) {
    assert.equal(safeRedirect(hostile), FALLBACK, `expected rejection: ${hostile}`);
  }
});

test('protocol-relative and absolute URLs are rejected', () => {
  for (const hostile of [
    '//evil.example',
    '///evil.example',
    'https://evil.example',
    'http://evil.example/path',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.example/\\@app.example.com',
  ]) {
    assert.equal(safeRedirect(hostile), FALLBACK, `expected rejection: ${hostile}`);
  }
});

test('anything that is not a plain path falls back', () => {
  for (const value of ['', 'dashboard', '../etc/passwd', null, undefined, 42, {}, []]) {
    assert.equal(safeRedirect(value), FALLBACK);
  }
});

test('the callback never targets itself', () => {
  // Otherwise a confirmation link could be made to loop through the exchange.
  assert.equal(safeRedirect('/auth/callback'), FALLBACK);
  assert.equal(safeRedirect('/auth/callback?next=/dashboard'), FALLBACK);
});

test('every accepted value resolves back to the origin it was checked against', () => {
  // The property that actually matters: whatever comes out, feeding it to
  // new URL(value, origin) must not move the origin.
  const origin = 'https://app.example.com';
  const candidates = [
    '/dashboard', '/\\evil.example', '//evil.example', 'https://evil.example',
    '/invite/tok', '/\\/evil.example', '/bids?x=1', '\\/evil.example',
  ];
  for (const candidate of candidates) {
    const resolved = new URL(safeRedirect(candidate), origin);
    assert.equal(resolved.origin, origin, `escaped origin via: ${candidate}`);
  }
});
