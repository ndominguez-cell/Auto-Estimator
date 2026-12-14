import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { describeAiHttpError } from '../lib/ai/ai-error-message.mjs';
import {
  googleCallbackUri,
  googleOAuthConfigError,
  googleTokenErrorMessage,
  requestPublicOrigin,
  resolveGoogleCallbackUri,
} from '../lib/google-oauth.mjs';
import {
  evaluateRateLimit,
  GMAIL_SCAN_RULES,
  rateLimitMessage,
} from '../lib/ratelimit-window.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-10-21T03:34:00.000Z');

async function source(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8');
}

test('a Gmail scan is a short debounce plus an hourly cap, not one try per day', () => {
  assert.deepEqual(GMAIL_SCAN_RULES, [
    { limit: 1, windowSec: 30 },
    { limit: 6, windowSec: 3600 },
  ]);

  // Production: accept at 10:20 PM CDT, 429s at 10:29 PM and 1:34 AM CDT.
  // The old 1-per-day rule blocked both. The replacement does not.
  const accepted = Date.parse('2026-10-21T03:20:00.000Z');
  const nineMinutesLater = Date.parse('2026-10-21T03:29:00.000Z');
  const threeHoursLater = Date.parse('2026-10-21T06:34:00.000Z');
  const onePerDay = [{ limit: 1, windowSec: 86_400 }];
  assert.equal(evaluateRateLimit([accepted], GMAIL_SCAN_RULES, nineMinutesLater), null);
  assert.equal(evaluateRateLimit([accepted], GMAIL_SCAN_RULES, threeHoursLater), null);
  assert.ok(evaluateRateLimit([accepted], onePerDay, nineMinutesLater));
  assert.ok(evaluateRateLimit([accepted], onePerDay, threeHoursLater));

  const justNow = NOW - 10_000;
  const debounced = evaluateRateLimit([justNow], GMAIL_SCAN_RULES, NOW);
  assert.ok(debounced);
  assert.ok(debounced.retryAfterSec <= 30);
  assert.match(debounced.message, /try again in \d+ seconds/);
  assert.doesNotMatch(debounced.message, /wait a moment/);

  const hour = Array.from({ length: 6 }, (_, i) => NOW - (i + 1) * 60_000);
  const capped = evaluateRateLimit(hour, GMAIL_SCAN_RULES, NOW);
  assert.ok(capped);
  assert.match(capped.message, /try again in \d+ minutes/);
  assert.equal(capped.retryAfterSec > 30, true);
});

test('the 429 says how long is left', () => {
  assert.equal(rateLimitMessage(1), 'Too many requests — try again in 1 second.');
  assert.equal(rateLimitMessage(45), 'Too many requests — try again in 45 seconds.');
  assert.match(rateLimitMessage(3600), /1 hour/);
  assert.match(rateLimitMessage(86_400), /24 hours/);
});

test('a failed Gmail scan refunds the charge; a scan that reached the model does not', async () => {
  const detect = await source('lib/gmail-detect.ts');
  const route = await source('app/api/gmail/detect-bids/route.ts');
  const sync = await source('app/api/gmail/sync/route.ts');
  const jobs = await source('lib/jobs.ts');

  assert.match(detect, /releaseRateLimit\(service, rateLimitChargeId\)/);
  assert.match(detect, /if \(!billed\)/);
  // The charge sticks only after Gmail has listed messages. Token refresh
  // throws above that line.
  const listed = detect.indexOf('markBilled()');
  const token = detect.indexOf('getValidAccessToken(userId)');
  assert.ok(token >= 0 && listed > token);

  assert.match(route, /rateLimitChargeId: started\.rateLimitChargeId/);
  assert.match(jobs, /rateLimitChargeId/);
  assert.match(sync, /releaseRateLimit\(serviceClient, charged\.chargeId\)/);
  assert.match(sync, /if \(!billed\)/);
});

test('missing Google client secrets are named, and are not sent as the word undefined', async () => {
  const message = googleOAuthConfigError({});
  assert.match(message, /GOOGLE_CLIENT_ID/);
  assert.match(message, /GOOGLE_CLIENT_SECRET/);
  assert.equal(googleOAuthConfigError({ GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret' }), null);
  assert.match(googleOAuthConfigError({ GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com' }), /GOOGLE_CLIENT_SECRET/);

  const gmail = await source('lib/gmail.ts');
  const refresh = gmail.slice(gmail.indexOf('export async function getValidAccessToken'));
  const configAt = refresh.indexOf('googleOAuthConfigError');
  const fetchAt = refresh.indexOf('fetch(GOOGLE_TOKEN_URL');
  assert.ok(configAt >= 0 && fetchAt > configAt, 'missing client id/secret must throw before the token request');
  assert.match(refresh, /googleTokenErrorMessage/);
});

test('Google invalid_client tells the owner to set the Worker secrets and reconnect', () => {
  const body = '{"error":"invalid_client","error_description":"The OAuth client was not found."}';
  const message = googleTokenErrorMessage(body);
  assert.match(message, /OAuth client was not found/);
  assert.match(message, /GOOGLE_CLIENT_ID/);
  assert.match(message, /GOOGLE_CLIENT_SECRET/);
  assert.match(message, /reconnect/i);
  assert.doesNotMatch(message, /undefined/);

  assert.match(googleTokenErrorMessage('{"error":"invalid_grant"}'), /Reconnect Gmail/);
});

test('the OAuth callback is this host, even when GOOGLE_REDIRECT_URI is still the Vercel domain', async () => {
  const worker = 'auto-estimator.example.workers.dev';
  const origin = requestPublicOrigin({
    host: worker,
    forwardedProto: 'https',
    appUrl: 'https://ngu-bid-platform.vercel.app',
  });
  assert.equal(origin, `https://${worker}`);

  const stale = 'https://ngu-bid-platform.vercel.app/api/auth/google/callback';
  const resolved = resolveGoogleCallbackUri(origin, stale);
  assert.equal(resolved.redirectUri, googleCallbackUri(origin));
  assert.equal(resolved.redirectUri, `https://${worker}/api/auth/google/callback`);
  assert.equal(resolved.ignoredConfigured, stale);

  assert.equal(
    requestPublicOrigin({ host: 'ngu-bid-platform.internal', appUrl: `https://${worker}` }),
    `https://${worker}`,
  );
  assert.equal(
    requestPublicOrigin({ host: 'localhost:3000' }),
    'http://localhost:3000',
  );

  for (const file of ['app/api/auth/google/route.ts', 'app/api/auth/google/callback/route.ts']) {
    const src = await source(file);
    assert.match(src, /resolveGoogleCallbackUri/);
    assert.doesNotMatch(src, /redirect_uri: process\.env\.GOOGLE_REDIRECT_URI/);
  }

  const settings = await source('app/(app)/settings/page.tsx');
  assert.match(settings, /googleCallbackUri\(requestPublicOrigin\(/);
  assert.match(settings, /npx wrangler secret put/);
  assert.match(settings, /GOOGLE_REDIRECT_URI is optional/);
  assert.doesNotMatch(settings, /Vercel/);
});

test('app and component UI does not tell the owner to use Vercel', async () => {
  async function tsxFiles(dir) {
    const out = [];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await tsxFiles(full));
      else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.jsx')) out.push(full);
    }
    return out;
  }
  const files = [
    ...(await tsxFiles(path.join(ROOT, 'app'))),
    ...(await tsxFiles(path.join(ROOT, 'components'))),
  ];
  assert.ok(files.length > 0);
  for (const file of files) {
    const src = await readFile(file, 'utf8');
    assert.doesNotMatch(src, /Vercel/, path.relative(ROOT, file));
  }
});

test('an OpenRouter 402 is stored as a credit error the estimate page can show', async () => {
  const provider = 'This request requires at least $0.50 in balance for files';
  const message = describeAiHttpError(402, provider);
  assert.match(message, /balance is too low/);
  assert.match(message, /\$0\.50/);
  assert.match(message, /openrouter\.ai\/settings\/credits/);
  assert.doesNotMatch(message, /^AI request failed/);

  const client = await source('lib/ai/openrouter.ts');
  assert.match(client, /https:\/\/openrouter\.ai\/api\/v1\/chat\/completions/);
  assert.match(client, /describeAiHttpError\(status, message, provider\)/);
  assert.match(client, /authorization: `Bearer \$\{key\}`/);
  assert.match(client, /process\.env\.OPENROUTER_API_KEY/);
  assert.doesNotMatch(client, /api\.anthropic\.com|api\.openai\.com|ANTHROPIC_API_KEY/);
});
