import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StageCache, evict } from '../server/src/cache';
import { FakeRegistry, MemoryIndex } from './support';

const DAY = 86_400_000;

function rig(ttlMs = 14 * DAY) {
  const registry = new FakeRegistry();
  const index = new MemoryIndex();
  const cache = new StageCache(index, registry as any, 'orchard/custom-builder-cache', ttlMs);
  return { registry, index, cache };
}

test('a key is a miss until a stage is recorded, then a hit that refreshes last use', async () => {
  const { cache, index } = rig();
  assert.equal(await cache.lookup('k1'), false);
  await cache.record('k1');
  const row = (await index.get('k1'))!;
  assert.equal(row.ref, 'orchard/custom-builder-cache:s-k1');
  row.lastUsedAt = 1;
  assert.equal(await cache.lookup('k1'), true);
  assert.ok((await index.get('k1'))!.lastUsedAt > 1);
});

test('an index row whose manifest is gone from the registry is a miss and is dropped', async () => {
  const { cache, index, registry } = rig();
  await cache.record('k1');
  registry.manifests.clear();
  assert.equal(await cache.lookup('k1'), false);
  assert.equal(await index.get('k1'), null);
});

test('an entry older than the ttl is a miss', async () => {
  const { cache, index } = rig(1000);
  await cache.record('k1');
  (await index.get('k1'))!.createdAt = Date.now() - 5000;
  assert.equal(await cache.lookup('k1'), false);
});

test('eviction drops expired entries first, then least recently used until under the size limit', async () => {
  const { index, registry } = rig();
  const now = Date.now();
  const put = (key: string, size: number, createdAgo: number, usedAgo: number) =>
    index.rows.set(key, {
      key,
      digest: `sha256:${key}`,
      size,
      ref: `repo:s-${key}`,
      createdAt: now - createdAgo,
      lastUsedAt: now - usedAgo
    });
  put('expired', 100, 20 * DAY, 1);
  put('old', 100, DAY, 3 * DAY);
  put('mid', 100, DAY, 2 * DAY);
  put('new', 100, DAY, 1000);
  const result = await evict(index, registry as any, 'repo', {
    sizeLimitBytes: 250,
    ttlMs: 14 * DAY,
    now
  });
  assert.deepEqual(result.removed.sort(), ['expired', 'old']);
  assert.deepEqual([...index.rows.keys()].sort(), ['mid', 'new']);
  assert.deepEqual(registry.deleted.sort(), ['sha256:expired', 'sha256:old']);
});

test('a manifest shared with a surviving entry is not deleted from the registry', async () => {
  const { index, registry } = rig();
  const now = Date.now();
  index.rows.set('a', {
    key: 'a',
    digest: 'sha256:same',
    size: 10,
    ref: 'r:a',
    createdAt: now - 20 * DAY,
    lastUsedAt: now
  });
  index.rows.set('b', {
    key: 'b',
    digest: 'sha256:same',
    size: 10,
    ref: 'r:b',
    createdAt: now,
    lastUsedAt: now
  });
  const result = await evict(index, registry as any, 'repo', {
    sizeLimitBytes: 1000,
    ttlMs: 14 * DAY,
    now
  });
  assert.deepEqual(result.removed, ['a']);
  assert.deepEqual(registry.deleted, []);
});

test('a registry delete that fails still drops the row and reports a warning instead of throwing', async () => {
  const { index, registry } = rig();
  const now = Date.now();
  index.rows.set('a', {
    key: 'a',
    digest: 'sha256:a',
    size: 10,
    ref: 'r:a',
    createdAt: now - 20 * DAY,
    lastUsedAt: now
  });
  registry.deleteError = new Error('403 delete denied');
  const result = await evict(index, registry as any, 'repo', {
    sizeLimitBytes: 1000,
    ttlMs: 14 * DAY,
    now
  });
  assert.deepEqual(result.removed, ['a']);
  assert.match(result.warnings[0], /403 delete denied/);
  assert.ok(!index.rows.has('a'));
});

test('an entry used after eviction read the index survives: neither the row nor the manifest is deleted', async () => {
  const { index, registry } = rig();
  const now = Date.now();
  index.rows.set('a', {
    key: 'a',
    digest: 'sha256:a',
    size: 10,
    ref: 'r:a',
    createdAt: now - 20 * DAY,
    lastUsedAt: now - 1000
  });
  const all = index.all.bind(index);
  index.all = async () => {
    const rows = (await all()).map((r) => ({ ...r }));
    index.rows.get('a')!.lastUsedAt = now;
    return rows;
  };
  const result = await evict(index, registry as any, 'repo', {
    sizeLimitBytes: 1000,
    ttlMs: 14 * DAY,
    now
  });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(registry.deleted, []);
  assert.ok(index.rows.has('a'));
});

test('a lookup that loses its row to eviction before the touch is a miss', async () => {
  const { cache, index } = rig();
  await cache.record('k1');
  const touch = index.touch.bind(index);
  index.touch = async (key: string) => {
    index.rows.delete(key);
    return touch(key);
  };
  assert.equal(await cache.lookup('k1'), false);
});
