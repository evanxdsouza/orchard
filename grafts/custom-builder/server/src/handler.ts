import type { BuildContext, BuildHandler, DbDoor } from '@orchardlabs/graft-sdk/server';
import { CustomBuilderUnavailableError } from '@orchardlabs/graft-sdk/server';
import { BuildArgHmacKey } from './arg-key';
import { HttpBackend, type BuilderBackend } from './backend';
import { PgLayerIndex, StageCache, evict, type LayerIndex } from './cache';
import { runPipeline } from './pipeline';
import { RegistryClient } from './registry-client';
import { Semaphore } from './scheduler';
import { PgSessionStore, type SessionStore } from './sessions';
import type { BuilderSettings } from './settings';

const EVICTION_TIMEOUT_MS = 120_000;

export interface HandlerDeps {
  settings: () => BuilderSettings;
  db: Pick<DbDoor, 'query'>;
  backendFor?: (settings: BuilderSettings) => BuilderBackend;
  clientFor?: (registry: BuildContext['registry']) => RegistryClient;
  sessions?: SessionStore;
  index?: LayerIndex;
  argHmacKey?: () => Promise<string>;
  evictEveryMs?: number;
  retryDelayMs?: number;
}

export class CustomBuildHandler implements BuildHandler {
  private lastEviction = 0;

  private readonly builds = new Semaphore(4);

  private readonly stages = new Semaphore(4);

  private readonly buildArgKey: BuildArgHmacKey;

  constructor(private readonly deps: HandlerDeps) {
    this.buildArgKey = new BuildArgHmacKey(deps.db);
  }

  async tryBuild(ctx: BuildContext): Promise<string> {
    const settings = this.deps.settings();
    if (!settings.enabled)
      throw new CustomBuilderUnavailableError('the custom builder is disabled');
    if (!settings.endpoint) {
      throw new CustomBuilderUnavailableError('the custom builder has no endpoint configured');
    }
    const backend = (this.deps.backendFor ?? defaultBackend)(settings);
    const client = (this.deps.clientFor ?? defaultClient)(ctx.registry);
    const index = this.deps.index ?? new PgLayerIndex(this.deps.db);
    const cacheRepo = settings.cacheRepo ?? `${ctx.registry.project}/custom-builder-cache`;
    const cache = new StageCache(index, client, cacheRepo, settings.cacheTtlMs);
    this.builds.setLimit(settings.concurrency);
    this.stages.setLimit(settings.concurrency);
    try {
      return await this.builds.run(() =>
        runPipeline(ctx, {
          backend,
          cache,
          registry: client,
          sessions: this.deps.sessions ?? new PgSessionStore(this.deps.db),
          settings,
          stageGate: this.stages,
          argHmacKey: this.deps.argHmacKey ?? (() => this.buildArgKey.get()),
          retryDelayMs: this.deps.retryDelayMs
        })
      );
    } finally {
      this.maybeEvict(index, client, cacheRepo, settings).catch(() => {});
    }
  }

  private async maybeEvict(
    index: LayerIndex,
    client: RegistryClient,
    repo: string,
    settings: BuilderSettings
  ): Promise<void> {
    const now = Date.now();
    if (now - this.lastEviction < (this.deps.evictEveryMs ?? 600_000)) return;
    this.lastEviction = now;
    try {
      const result = await evict(index, client, repo, {
        sizeLimitBytes: settings.cacheSizeLimitBytes,
        ttlMs: settings.cacheTtlMs,
        signal: AbortSignal.timeout(EVICTION_TIMEOUT_MS)
      });
      if (result.warnings.length) {
        console.warn(`[custom-builder] layer cache eviction: ${result.warnings[0]}`);
      }
    } catch (error) {
      console.warn(`[custom-builder] layer cache eviction failed: ${(error as Error).message}`);
    }
  }
}

function defaultBackend(settings: BuilderSettings): BuilderBackend {
  return new HttpBackend(settings.endpoint, settings.authToken);
}

function defaultClient(registry: BuildContext['registry']): RegistryClient {
  return new RegistryClient({
    host: registry.pushHost,
    plainHttp: registry.plainHttp,
    username: registry.username,
    password: registry.password
  });
}
