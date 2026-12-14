import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Optional local PostgreSQL-compatible runtime; never connects to Supabase.
// PGLITE_MODULE=/absolute/path/to/pglite/dist/index.js node --test tests/queue-lifecycle-sql.test.mjs
const migration = '../supabase/migrations/20261125120000_queue_job_lifecycle.sql';
const source = relative => readFile(new URL(relative, import.meta.url), 'utf8');
const expirationFunction = sql => sql.match(/create or replace function public\.expire_stale_background_jobs\([\s\S]*?\n\$\$;/i)[0];

test('SQL expiration preserves live consumers and queued backlog; setup matches migration', { skip: !process.env.PGLITE_MODULE }, async () => {
  const { PGlite } = await import(process.env.PGLITE_MODULE);
  const db = new PGlite();
  try {
    await db.exec(`create schema auth;
      create function auth.jwt() returns jsonb language sql as $$ select '{"role":"service_role"}'::jsonb $$;
      create table public.background_jobs (id text primary key, status text, updated_at timestamptz, error_message text, finished_at timestamptz);`);
    const sql = await source(migration);
    await db.exec(expirationFunction(sql));
    await db.exec(`begin;
      insert into background_jobs(id,status,updated_at) values
      ('running-live','running',now()-interval '19 minutes'),
      ('running-expired','running',now()-interval '20 minutes'),
      ('queued-live','queued',now()-interval '59 minutes'),
      ('queued-expired','queued',now()-interval '60 minutes'),
      ('completed','succeeded',now()-interval '2 hours');`);
    const expired = await db.query('select id from public.expire_stale_background_jobs(20) order by id');
    assert.deepEqual(expired.rows.map(row => row.id), ['queued-expired', 'running-expired']);
    assert.deepEqual((await db.query("select id from background_jobs where status in ('queued','running') order by id")).rows.map(row => row.id), ['queued-live', 'running-live']);
    await db.exec('rollback');
    assert.equal(expirationFunction(await source('../supabase/setup/01_full_setup.sql')), expirationFunction(sql));
  } finally { await db.close(); }
});
