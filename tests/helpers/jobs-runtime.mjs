import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as helpers from '../../lib/background-jobs.mjs';

// Execute the actual TypeScript module; fake only network/framework boundaries.
// `rateCharge` overrides the rate-limiter dependency (tests inject a refusal
// shape without touching production behaviour).
export function loadJobs(service, { rateCharge } = {}) {
  const code = ts.transpileModule(readFileSync(new URL('../../lib/jobs.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const dependencies = {
    'next/server': { NextResponse: { json: (body, options) => ({ body, ...options }) } },
    '@/lib/background-jobs.mjs': helpers,
    '@/lib/supabase/server': { createServiceClient: () => service },
    '@/lib/ratelimit': { chargeRateLimit: rateCharge ?? (() => { throw new Error('unexpected rate charge'); }) },
    '@/lib/accepted-upload-cleanup': { cleanupAcceptedUploads: async () => {} },
  };
  new Function('require', 'exports', code)((id) => {
    if (!(id in dependencies)) throw new Error(`Unexpected dependency ${id}`);
    return dependencies[id];
  }, exports);
  return exports;
}

// `afterInsert` can mutate the freshly inserted row (e.g. a concurrent queue
// claim) before the caller reads the receipt; `expireError` makes a failed
// update against a status:'failed' change return a database error once.
export function jobService(row, { claimError = null, expireError = null, beforeUpdate, afterInsert } = {}) {
  const state = { row: { ...row }, inserts: 0, claimError, expireError };
  state.from = () => {
    let changes;
    let inserted;
    const filters = [];
    const query = {
      update(value) { changes = value; return query; },
      insert(value) { inserted = value; state.inserts++; return query; },
      eq(key, value) { filters.push(r => r[key] === value); return query; },
      in(key, values) { filters.push(r => values.includes(r[key])); return query; },
      select() { return query; }, order() { return query; }, limit() { return query; },
      single: executeInsert,
      maybeSingle: execute, then(resolve, reject) { return execute().then(resolve, reject); },
    };
    // Mirrors the real insert().select().single() chain in lib/jobs.ts: the row
    // gets database-generated identity/timestamps, and the caller sees them.
    async function executeInsert() {
      const value = inserted; inserted = undefined;
      const now = new Date().toISOString();
      state.row = { id: 'job-1', created_at: now, updated_at: now, ...value };
      // The caller sees the queued row as inserted; afterInsert then plays a
      // concurrent actor touching the real row before the next write.
      const snapshot = { ...state.row };
      afterInsert?.(state);
      return { data: snapshot, error: null };
    }
    async function execute() {
      if (changes?.status === 'running' && state.claimError) {
        const error = state.claimError; state.claimError = null;
        return { data: null, error };
      }
      if (changes?.status === 'failed' && state.expireError) {
        const error = state.expireError; state.expireError = null;
        return { data: null, error };
      }
      if (!state.row) return { data: null, error: null };
      if (changes) beforeUpdate?.(state, changes);
      if (!filters.every(f => f(state.row))) return { data: null, error: null };
      if (changes) Object.assign(state.row, changes);
      return { data: { ...state.row }, error: null };
    }
    return query;
  };
  return state;
}
