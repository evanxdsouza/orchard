import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { BuildContext } from '@orchardlabs/graft-sdk/server';
import { CustomBuilderUnavailableError } from '@orchardlabs/graft-sdk/server';
import { BackendUnavailableError, TransientStageError, type BuilderBackend } from './backend';
import type { StageCache } from './cache';
import { parseDockerfile, planStages, stageDeps, stageLabel, type Stage } from './dockerfile';
import type { RegistryClient } from './registry-client';
import { runGraph, type Semaphore } from './scheduler';
import type { SessionStore } from './sessions';
import type { BuilderSettings } from './settings';

export interface PipelineDeps {
  backend: BuilderBackend;
  cache: StageCache;
  registry: Pick<RegistryClient, 'copyImage'>;
  sessions: SessionStore;
  settings: BuilderSettings;
  stageGate?: Pick<Semaphore, 'run'>;
  argHmacKey: () => Promise<string>;
  retryDelayMs?: number;
}

const STAGE_ATTEMPTS = 3;

const sha = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const seconds = (since: number): string => ((Date.now() - since) / 1000).toFixed(1);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });

export interface StageKeyInput {
  scope: string;
  baseKey: string | null;
  depKeys: string[];
  contextHash: string | null;
  args: unknown;
  platform: string | null;
}

export function stageKey(stage: Stage, inputs: StageKeyInput): string {
  return sha({
    scope: inputs.scope,
    base: inputs.baseKey ?? stage.base,
    instructions: stage.instructions,
    deps: inputs.depKeys,
    context: inputs.contextHash,
    args: inputs.args,
    platform: inputs.platform
  });
}

export async function runPipeline(ctx: BuildContext, deps: PipelineDeps): Promise<string> {
  const { backend, cache, registry, sessions, settings } = deps;
  if (ctx.config.buildType !== 'dockerfile') {
    throw new CustomBuilderUnavailableError(
      `the custom builder does not build ${ctx.config.buildType} projects`
    );
  }

  const timeout = AbortSignal.timeout(settings.buildTimeoutMs);
  const signal = AbortSignal.any([ctx.signal, timeout]);
  const gate = deps.stageGate ?? { run: <T>(task: () => Promise<T>) => task() };
  const sessionId = randomUUID();
  let prepared: string | null = null;
  let cacheHits = 0;
  let stageCount = 0;
  let outcome: 'succeeded' | 'failed' | 'canceled' = 'failed';
  const unavailable = (error: unknown): Error =>
    settings.fallback === 'never'
      ? new Error(`Build failed: ${(error as Error).message}`)
      : new CustomBuilderUnavailableError((error as Error).message);
  const buildTimedOut = () =>
    new Error(`Build failed: the build timed out after ${settings.buildTimeoutMs / 1000}s`);

  const secretKeys = new Set(ctx.config.secretEnvKeys);
  const injectArgs = Object.keys(ctx.config.envVars).filter((key) => !secretKeys.has(key));
  const scopedArgHmacKey = createHmac('sha256', await deps.argHmacKey())
    .update(ctx.cacheScope)
    .digest();
  const argValue = (name: string, globals: Record<string, string>): string => {
    const value = ctx.config.envVars[name] ?? globals[name] ?? '';
    return secretKeys.has(name)
      ? createHmac('sha256', scopedArgHmacKey).update(value).digest('hex')
      : value;
  };
  const registryAccess = {
    host: ctx.registry.pushHost,
    plainHttp: ctx.registry.plainHttp,
    username: ctx.registry.username,
    password: ctx.registry.password
  };

  try {
    await ctx.updateStatus({ phase: 'cloning' });
    try {
      await backend.health(signal);
    } catch (error) {
      if (error instanceof BackendUnavailableError) throw unavailable(error);
      throw error;
    }
    await sessions.start(sessionId, ctx.buildId, ctx.deploymentId).catch(() => {});

    let dockerfile: string;
    try {
      const session = await backend.prepare(
        {
          buildId: ctx.buildId,
          source: ctx.source,
          config: ctx.config,
          registry: registryAccess,
          pullAuths: ctx.registry.pullAuths,
          injectArgs
        },
        signal
      );
      prepared = session.session;
      dockerfile = session.dockerfile;
    } catch (error) {
      if (error instanceof BackendUnavailableError) throw unavailable(error);
      throw error;
    }
    const session = prepared;

    const parsed = parseDockerfile(dockerfile, ctx.config.envVars);
    const plan = planStages(parsed.stages, ctx.config.target);
    stageCount = plan.length;
    const byIndex = new Map(plan.map((s, position) => [s.index, { stage: s, position }]));
    const goal = plan[plan.length - 1];
    const exportStep = plan.length + 1;
    const keys = new Map<number, string>();

    await ctx.updateStatus({ phase: 'building' });

    const buildStage = async (index: number, stageSignal: AbortSignal): Promise<string> => {
      const { stage, position } = byIndex.get(index)!;
      const step = position + 1;
      const label = stageLabel(stage);
      const header = `#${step} [${label} ${position + 1}/${plan.length}] FROM ${stage.base}`;
      const started = Date.now();
      await ctx.appendLog(header);
      try {
        const depIndexes = stageDeps(stage);
        const depKeys = depIndexes.map((d) => keys.get(d)!);
        const baseKey = stage.baseStage !== null ? (keys.get(stage.baseStage) ?? null) : null;
        const contextHash = stage.contextPaths.length
          ? await backend.hashContext(session, stage.contextPaths, stageSignal)
          : null;
        const args = Object.fromEntries(
          [...new Set([...stage.argNames, ...(stage.index === 0 ? injectArgs : [])])]
            .sort()
            .map((name) => [name, argValue(name, parsed.globalArgs)])
        );
        const key = stageKey(stage, {
          scope: ctx.cacheScope,
          baseKey,
          depKeys,
          contextHash,
          args,
          platform: settings.platform
        });
        keys.set(index, key);

        let hit = false;
        try {
          hit = await cache.lookup(key, stageSignal);
        } catch (error) {
          if (stageSignal.aborted) throw error;
          await ctx.appendLog(`Layer cache lookup failed: ${(error as Error).message}`, 'WARNING');
        }
        if (hit) {
          cacheHits++;
          await sessions.stage(sessionId, label, 'cached', true).catch(() => {});
          await ctx.appendLog(`#${step} CACHED`);
          return key;
        }

        await sessions.stage(sessionId, label, 'running', false).catch(() => {});
        for (let attempt = 1; ; attempt++) {
          try {
            await gate.run(async () => {
              if (stageSignal.aborted) throw new Error('build cancelled');
              const attemptTimeout = AbortSignal.timeout(settings.stageTimeoutMs);
              try {
                await backend.buildStage(
                  session,
                  {
                    stage: stage.index,
                    label,
                    key,
                    cacheRepo: cache.repo,
                    cacheTag: cache.tag(key),
                    deps: Object.fromEntries(
                      depIndexes.map((d) => [String(d), cache.tag(keys.get(d)!)])
                    ),
                    platform: settings.platform,
                    timeoutMs: settings.stageTimeoutMs,
                    registry: registryAccess
                  },
                  AbortSignal.any([stageSignal, attemptTimeout]),
                  (line) => {
                    ctx.appendLog(`#${step} ${line}`).catch(() => {});
                  }
                );
              } catch (error) {
                if (attemptTimeout.aborted && !stageSignal.aborted) {
                  throw new Error(
                    `stage ${label} timed out after ${settings.stageTimeoutMs / 1000}s`
                  );
                }
                throw error;
              }
            });
            break;
          } catch (error) {
            if (stageSignal.aborted) throw error;
            if (!(error instanceof TransientStageError) || attempt >= STAGE_ATTEMPTS) throw error;
            await ctx.appendLog(
              `#${step} retrying after a transient failure (${attempt}/${STAGE_ATTEMPTS - 1}): ${(error as Error).message}`,
              'WARNING'
            );
            await sleep((deps.retryDelayMs ?? 1000) * attempt, stageSignal);
          }
        }
        await cache
          .record(key, stageSignal)
          .catch((error: Error) =>
            ctx.appendLog(`Layer cache write failed: ${error.message}`, 'WARNING')
          );
        await sessions.stage(sessionId, label, 'done', false).catch(() => {});
        await ctx.appendLog(`#${step} DONE ${seconds(started)}s`);
        return key;
      } catch (error) {
        if (stageSignal.aborted) await ctx.appendLog(`#${step} CANCELED`).catch(() => {});
        else {
          await sessions.stage(sessionId, label, 'failed', false).catch(() => {});
          await ctx.appendLog(`#${step} ERROR: ${(error as Error).message}`).catch(() => {});
        }
        throw error;
      }
    };

    try {
      await runGraph(
        plan.map((s) => ({ id: s.index, deps: stageDeps(s) })),
        buildStage,
        { concurrency: settings.concurrency, signal }
      );
    } catch (error) {
      if (timeout.aborted && !ctx.signal.aborted) throw buildTimedOut();
      throw error;
    }

    await ctx.updateStatus({ phase: 'pushing' });
    const pushStarted = Date.now();
    await ctx.appendLog(`#${exportStep} exporting to image`);
    const pushTimeout = AbortSignal.timeout(settings.pushTimeoutMs);
    try {
      await registry.copyImage(
        cache.repo,
        cache.tag(keys.get(goal.index)!),
        ctx.image.repository,
        ctx.image.tag,
        AbortSignal.any([signal, pushTimeout])
      );
    } catch (error) {
      if (ctx.signal.aborted) {
        await ctx.appendLog(`#${exportStep} CANCELED`).catch(() => {});
        throw error;
      }
      if (timeout.aborted) {
        await ctx.appendLog(`#${exportStep} ERROR: build timed out`).catch(() => {});
        throw buildTimedOut();
      }
      const reason = pushTimeout.aborted
        ? `push timed out after ${settings.pushTimeoutMs / 1000}s`
        : (error as Error).message;
      await ctx.appendLog(`#${exportStep} ERROR: ${reason}`).catch(() => {});
      throw new Error(`Build failed: could not push ${ctx.image.pushRef}: ${reason}`);
    }
    await ctx.appendLog(`#${exportStep} DONE ${seconds(pushStarted)}s`);
    outcome = 'succeeded';
    return ctx.image.pullRef;
  } catch (error) {
    if (ctx.signal.aborted) outcome = 'canceled';
    throw error;
  } finally {
    await sessions.finish(sessionId, outcome, { cacheHits, stageCount }).catch(() => {});
    if (prepared) await backend.release(prepared);
  }
}
