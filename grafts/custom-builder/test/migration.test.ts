import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const init = readFileSync(resolve(__dirname, '../migrations/0001_init/migration.sql'), 'utf8');
const instanceKeys = readFileSync(
  resolve(__dirname, '../migrations/0002_instance_keys/migration.sql'),
  'utf8'
);
const SESSION = '11111111-1111-4111-8111-111111111111';

test('the init migration is idempotent and enforces the session foreign key', async () => {
  const pg = new PGlite();
  await pg.exec(init);
  await pg.exec(init);
  await pg.query('INSERT INTO build_sessions (id, build_id) VALUES ($1, $2)', [SESSION, 'b']);
  await pg.query('INSERT INTO stage_runs (session_id, stage) VALUES ($1, $2)', [SESSION, 'a']);
  await assert.rejects(
    pg.query('INSERT INTO stage_runs (session_id, stage) VALUES ($1, $2)', [
      '22222222-2222-4222-8222-222222222222',
      'a'
    ])
  );
  await pg.query('DELETE FROM build_sessions WHERE id = $1', [SESSION]);
  const left = await pg.query('SELECT count(*)::int AS c FROM stage_runs');
  assert.equal((left.rows[0] as { c: number }).c, 0);
  await pg.close();
});

test('removeIfUnused deletes only rows not used since they were read', async () => {
  const { PgLayerIndex } = await import('../server/src/cache');
  const pg = new PGlite();
  await pg.exec(init);
  const index = new PgLayerIndex({
    query: (text: string, values?: unknown[]) => pg.query(text, values as any[]) as any
  });
  await index.put({ key: 'k', digest: 'sha256:d', size: 1, ref: 'r:k' });
  const read = (await index.get('k'))!;
  assert.equal(await index.touch('k'), true);
  await new Promise((r) => setTimeout(r, 5));
  await pg.query("UPDATE layers SET last_used_at = last_used_at + interval '1 second'");
  assert.equal(await index.removeIfUnused('k', read.lastUsedAt), false);
  const fresh = (await index.get('k'))!;
  assert.equal(await index.removeIfUnused('k', fresh.lastUsedAt), true);
  assert.equal(await index.get('k'), null);
  assert.equal(await index.touch('k'), false);
  await pg.close();
});

test('the instance HMAC key is random, persistent and shared by concurrent handlers', async () => {
  const { BuildArgHmacKey } = await import('../server/src/arg-key');
  const pg = new PGlite();
  await pg.exec(init);
  await pg.exec(instanceKeys);
  await pg.exec(instanceKeys);
  let inserts = 0;
  const db = {
    query: (text: string, values?: unknown[]) => {
      if (text.includes('INSERT INTO instance_keys')) inserts++;
      return pg.query(text, values as any[]) as any;
    }
  };
  const first = new BuildArgHmacKey(db);
  const second = new BuildArgHmacKey(db);
  const [a, b] = await Promise.all([first.get(), second.get()]);
  assert.equal(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(inserts, 2);
  assert.equal(await first.get(), a);
  assert.equal(inserts, 2);
  assert.equal(await new BuildArgHmacKey(db).get(), a);
  const rows = await pg.query('SELECT name, value FROM instance_keys');
  assert.deepEqual(rows.rows, [{ name: 'build-arg-hmac-v1', value: a }]);
  const otherPg = new PGlite();
  await otherPg.exec(instanceKeys);
  const other = new BuildArgHmacKey({
    query: (text: string, values?: unknown[]) => otherPg.query(text, values as any[]) as any
  });
  assert.notEqual(await other.get(), a);
  await otherPg.close();
  await pg.close();
});

test('failInterrupted only touches running sessions older than the build timeout', async () => {
  const { PgSessionStore } = await import('../server/src/sessions');
  const pg = new PGlite();
  await pg.exec(init);
  const store = new PgSessionStore({
    query: (text: string, values?: unknown[]) => pg.query(text, values as any[]) as any
  });
  await store.start(SESSION, 'old', null);
  await pg.query("UPDATE build_sessions SET started_at = CURRENT_TIMESTAMP - interval '2 hours'");
  await store.start('33333333-3333-4333-8333-333333333333', 'fresh', null);
  assert.equal(await store.failInterrupted(1800_000), 1);
  const rows = await pg.query('SELECT build_id, status FROM build_sessions ORDER BY build_id');
  assert.deepEqual(rows.rows, [
    { build_id: 'fresh', status: 'running' },
    { build_id: 'old', status: 'failed' }
  ]);
  await pg.close();
});
