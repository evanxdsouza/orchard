import type { BuildContext } from '@orchardlabs/graft-sdk/server';
import type { BuilderBackend, StageRequest } from '../server/src/backend';
import type { LayerIndex, LayerRow } from '../server/src/cache';
import type { SessionStore } from '../server/src/sessions';
import type { BuilderSettings } from '../server/src/settings';

export const settings: BuilderSettings = {
  enabled: true,
  mode: 'deployment',
  image: 'builder:1',
  namespace: 'orchard-builders',
  endpoint: 'http://builder',
  authToken: 'tok',
  concurrency: 4,
  cacheRepo: null,
  cacheSizeLimitBytes: 1024 ** 3,
  cacheTtlMs: 86_400_000,
  fallback: 'on-unavailable',
  buildTimeoutMs: 60_000,
  stageTimeoutMs: 30_000,
  pushTimeoutMs: 30_000,
  platform: null,
  runtimeClass: '',
  serverNamespace: 'orchard'
};

export function fakeContext(over: Partial<BuildContext> = {}) {
  const logs: string[] = [];
  const phases: string[] = [];
  const abort = new AbortController();
  const ctx: BuildContext = {
    buildId: 'dep-1-abcd',
    deploymentId: '11111111-2222-3333-4444-555555555555',
    cacheScope: 'tenant-a',
    source: { kind: 'git', cloneUrl: 'https://github.com/x/y', branch: 'main' },
    config: {
      buildType: 'dockerfile',
      dockerfilePath: 'Dockerfile',
      target: null,
      buildFromRoot: false,
      rootDirectory: null,
      envVars: {},
      secretEnvKeys: []
    },
    image: {
      repository: 'orchard/app',
      tag: 'v1',
      pushRef: 'push.registry/orchard/app:v1',
      pullRef: 'pull.registry/orchard/app:v1'
    },
    registry: {
      pushHost: 'push.registry',
      pullHost: 'pull.registry',
      plainHttp: false,
      project: 'orchard',
      username: 'robot',
      password: 'pw',
      pullAuths: {}
    },
    signal: abort.signal,
    appendLog: async (message, level = 'INFO') => {
      logs.push(level === 'INFO' ? message : `[${level}] ${message}`);
    },
    updateStatus: async ({ phase }) => {
      phases.push(phase);
    },
    ...over
  };
  return { ctx, logs, phases, abort };
}

export const DOCKERFILE = `FROM node:20 AS deps
COPY package.json .
RUN npm ci
FROM node:20 AS assets
COPY static/ static/
RUN build-assets
FROM node:20 AS builder
COPY --from=deps /node_modules /node_modules
COPY --from=assets /out /out
COPY . .
RUN npm run build
FROM node:20-slim AS runner
COPY --from=builder /app/dist /app
CMD ["node", "/app/index.js"]
`;

export class FakeBackend implements BuilderBackend {
  calls: StageRequest[] = [];
  active = 0;
  peak = 0;
  released: string[] = [];
  healthError: Error | null = null;
  prepareError: Error | null = null;
  failures = new Map<string, Error[]>();
  delayMs = 5;
  hashes = new Map<string, string>();

  constructor(private readonly dockerfile: string = DOCKERFILE) {}

  async health() {
    if (this.healthError) throw this.healthError;
  }

  async prepare() {
    if (this.prepareError) throw this.prepareError;
    return { session: 'sess-1', dockerfile: this.dockerfile };
  }

  async hashContext(_session: string, paths: string[]) {
    return this.hashes.get(paths.join(',')) ?? `hash:${paths.join(',')}`;
  }

  async buildStage(
    _session: string,
    request: StageRequest,
    signal: AbortSignal,
    onLog: (line: string) => void
  ) {
    this.calls.push(request);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    try {
      onLog(`building ${request.label}`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true }
        );
      });
      const queued = this.failures.get(request.label);
      if (queued?.length) throw queued.shift()!;
      return { digest: `sha256:${request.key.slice(0, 8)}` };
    } finally {
      this.active--;
    }
  }

  async release(session: string) {
    this.released.push(session);
  }
}

export class MemoryIndex implements LayerIndex {
  rows = new Map<string, LayerRow>();

  async get(key: string) {
    return this.rows.get(key) ?? null;
  }

  async put(row: { key: string; digest: string; size: number; ref: string }) {
    const now = Date.now();
    this.rows.set(row.key, { ...row, createdAt: now, lastUsedAt: now });
  }

  async touch(key: string) {
    const row = this.rows.get(key);
    if (row) row.lastUsedAt = Date.now();
    return !!row;
  }

  async removeIfUnused(key: string, lastUsedAt: number) {
    const row = this.rows.get(key);
    if (!row || row.lastUsedAt > lastUsedAt) return false;
    this.rows.delete(key);
    return true;
  }

  async remove(keys: string[]) {
    for (const key of keys) this.rows.delete(key);
  }

  async all() {
    return [...this.rows.values()];
  }
}

export class MemorySessions implements SessionStore {
  started: string[] = [];
  stages: Record<string, { status: string; cacheHit: boolean }> = {};
  finished: { status: string; cacheHits: number; stageCount: number } | null = null;

  async start(id: string) {
    this.started.push(id);
  }

  async stage(_id: string, stage: string, status: string, cacheHit: boolean) {
    this.stages[stage] = { status, cacheHit };
  }

  async finish(_id: string, status: string, totals: { cacheHits: number; stageCount: number }) {
    this.finished = { status, ...totals };
  }

  async failInterrupted(_olderThanMs: number) {
    return 0;
  }
}

export class FakeRegistry {
  manifests = new Set<string>();
  copies: string[] = [];
  copyError: Error | null = null;
  recordError: Error | null = null;
  deleted: string[] = [];
  deleteError: Error | null = null;
  sizes = new Map<string, number>();

  async headManifest(repo: string, ref: string, signal?: AbortSignal) {
    this.headSignals.push(signal);
    return this.manifests.has(`${repo}:${ref}`)
      ? { digest: `sha256:${ref}`, size: 1, mediaType: 'x' }
      : null;
  }

  async imageSize(repo: string, ref: string, _signal?: AbortSignal) {
    if (this.recordError) throw this.recordError;
    this.manifests.add(`${repo}:${ref}`);
    return { digest: `sha256:${ref}`, size: this.sizes.get(ref) ?? 100 };
  }

  copySignals: (AbortSignal | undefined)[] = [];
  copyDelayMs = 0;
  headSignals: (AbortSignal | undefined)[] = [];

  async copyImage(from: string, fromRef: string, to: string, toRef: string, signal?: AbortSignal) {
    this.copySignals.push(signal);
    if (this.copyDelayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.copyDelayMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true }
        );
      });
    }
    if (this.copyError) throw this.copyError;
    this.copies.push(`${from}:${fromRef} -> ${to}:${toRef}`);
  }

  async deleteManifest(_repo: string, digest: string) {
    if (this.deleteError) throw this.deleteError;
    this.deleted.push(digest);
    return true;
  }
}
