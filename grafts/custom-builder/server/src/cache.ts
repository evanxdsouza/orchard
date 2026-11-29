import type { DbDoor } from '@orchardlabs/graft-sdk/server';
import type { RegistryClient } from './registry-client';

export interface LayerRow {
  key: string;
  digest: string;
  size: number;
  ref: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface LayerIndex {
  get(key: string): Promise<LayerRow | null>;
  put(row: { key: string; digest: string; size: number; ref: string }): Promise<void>;
  touch(key: string): Promise<boolean>;
  remove(keys: string[]): Promise<void>;
  removeIfUnused(key: string, lastUsedAt: number): Promise<boolean>;
  all(): Promise<LayerRow[]>;
}

type RawRow = {
  key: string;
  digest: string;
  size: string | number;
  ref: string;
  created_at: Date;
  last_used_at: Date;
};

const toRow = (r: RawRow): LayerRow => ({
  key: r.key,
  digest: r.digest,
  size: Number(r.size),
  ref: r.ref,
  createdAt: new Date(r.created_at).getTime(),
  lastUsedAt: new Date(r.last_used_at).getTime()
});

export class PgLayerIndex implements LayerIndex {
  constructor(private readonly db: Pick<DbDoor, 'query'>) {}

  async get(key: string): Promise<LayerRow | null> {
    const { rows } = await this.db.query<RawRow>('SELECT * FROM layers WHERE key = $1', [key]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  async put(row: { key: string; digest: string; size: number; ref: string }): Promise<void> {
    await this.db.query(
      `INSERT INTO layers (key, digest, size, ref) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE SET digest = $2, size = $3, ref = $4,
         created_at = CURRENT_TIMESTAMP, last_used_at = CURRENT_TIMESTAMP`,
      [row.key, row.digest, row.size, row.ref]
    );
  }

  async touch(key: string): Promise<boolean> {
    const result = await this.db.query(
      'UPDATE layers SET last_used_at = CURRENT_TIMESTAMP WHERE key = $1',
      [key]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async remove(keys: string[]): Promise<void> {
    if (keys.length) await this.db.query('DELETE FROM layers WHERE key = ANY($1::text[])', [keys]);
  }

  async removeIfUnused(key: string, lastUsedAt: number): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM layers WHERE key = $1
         AND date_trunc('milliseconds', last_used_at) <= $2 RETURNING key`,
      [key, new Date(lastUsedAt)]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async all(): Promise<LayerRow[]> {
    const { rows } = await this.db.query<RawRow>('SELECT * FROM layers ORDER BY last_used_at ASC');
    return rows.map(toRow);
  }
}

export class StageCache {
  constructor(
    private readonly index: LayerIndex,
    private readonly registry: Pick<RegistryClient, 'headManifest' | 'imageSize'>,
    readonly repo: string,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now
  ) {}

  tag(key: string): string {
    return `s-${key}`;
  }

  async lookup(key: string, signal?: AbortSignal): Promise<boolean> {
    const row = await this.index.get(key);
    if (!row) return false;
    if (this.now() - row.createdAt > this.ttlMs) return false;
    const info = await this.registry.headManifest(this.repo, this.tag(key), signal);
    if (!info) {
      await this.index.remove([key]);
      return false;
    }
    return this.index.touch(key);
  }

  async record(key: string, signal?: AbortSignal): Promise<void> {
    const { digest, size } = await this.registry.imageSize(this.repo, this.tag(key), signal);
    await this.index.put({ key, digest, size, ref: `${this.repo}:${this.tag(key)}` });
  }
}

export interface EvictionResult {
  removed: string[];
  warnings: string[];
}

export async function evict(
  index: LayerIndex,
  registry: Pick<RegistryClient, 'deleteManifest'>,
  repo: string,
  limits: { sizeLimitBytes: number; ttlMs: number; now?: number; signal?: AbortSignal }
): Promise<EvictionResult> {
  const now = limits.now ?? Date.now();
  const rows = (await index.all()).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  const doomed = new Set<string>();
  for (const row of rows) if (now - row.createdAt > limits.ttlMs) doomed.add(row.key);
  let total = rows.filter((r) => !doomed.has(r.key)).reduce((sum, r) => sum + r.size, 0);
  for (const row of rows) {
    if (total <= limits.sizeLimitBytes) break;
    if (doomed.has(row.key)) continue;
    doomed.add(row.key);
    total -= row.size;
  }

  const inUse = new Set(rows.filter((r) => !doomed.has(r.key)).map((r) => r.digest));
  const removed: string[] = [];
  const reclaimable = new Map<string, string>();
  for (const row of rows.filter((r) => doomed.has(r.key))) {
    if (await index.removeIfUnused(row.key, row.lastUsedAt)) {
      removed.push(row.key);
      reclaimable.set(row.digest, row.ref);
    } else {
      inUse.add(row.digest);
    }
  }

  const warnings: string[] = [];
  for (const [digest, ref] of reclaimable) {
    if (inUse.has(digest)) continue;
    try {
      await registry.deleteManifest(repo, digest, limits.signal);
    } catch (error) {
      warnings.push(`could not delete ${ref}: ${(error as Error).message}`);
    }
  }
  return { removed, warnings };
}
