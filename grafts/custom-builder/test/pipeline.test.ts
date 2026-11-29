import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { CustomBuilderUnavailableError } from '@orchardlabs/graft-sdk/server';
import { parseBuildkitLogs } from '../../../apps/frontend/src/lib/utils/buildkitParser';
import { BackendUnavailableError, TransientStageError } from '../server/src/backend';
import { StageCache } from '../server/src/cache';
import { parseDockerfile, planStages } from '../server/src/dockerfile';
import { runPipeline, stageKey, type StageKeyInput } from '../server/src/pipeline';
import {
  FakeBackend,
  FakeRegistry,
  MemoryIndex,
  MemorySessions,
  fakeContext,
  settings
} from './support';

function rig(
  over: Partial<typeof settings> = {},
  dockerfile?: string,
  instanceKey = 'test-instance-key'
) {
  const backend = new FakeBackend(dockerfile);
  const registry = new FakeRegistry();
  const index = new MemoryIndex();
  const sessions = new MemorySessions();
  const merged = { ...settings, ...over };
  const cache = new StageCache(
    index,
    registry as any,
    'orchard/custom-builder-cache',
    merged.cacheTtlMs
  );
  const run = (ctx = fakeContext()) =>
    runPipeline(ctx.ctx, {
      backend,
      cache,
      registry: registry as any,
      sessions,
      settings: merged,
      argHmacKey: async () => instanceKey,
      retryDelayMs: 1
    });
  return { backend, registry, index, sessions, cache, run };
}

const asLog = (lines: string[]) =>
  lines
    .map(
      (l) =>
        `[1700000000000] [${l.startsWith('[WARNING]') ? 'WARNING' : 'INFO'}] ${l.replace(/^\[WARNING\] /, '')}`
    )
    .join('\n');

test('a cold build fans out independent stages, pushes the final image and renders as BuildKit steps', async () => {
  const { backend, registry, sessions, run } = rig();
  const c = fakeContext();
  const image = await run(c);
  assert.equal(image, 'pull.registry/orchard/app:v1');
  assert.equal(backend.peak, 2);
  assert.deepEqual(c.phases, ['cloning', 'building', 'pushing']);
  assert.deepEqual(backend.released, ['sess-1']);
  assert.equal(registry.copies.length, 1);
  assert.match(
    registry.copies[0],
    /^orchard\/custom-builder-cache:s-[0-9a-f]{64} -> orchard\/app:v1$/
  );
  assert.deepEqual(sessions.finished, { status: 'succeeded', cacheHits: 0, stageCount: 4 });

  const parsed = parseBuildkitLogs(asLog(c.logs));
  assert.deepEqual(
    parsed.steps.map((s) => [s.id, s.stage, s.stagePos, s.status]),
    [
      ['1', 'deps', '1/4', 'done'],
      ['2', 'assets', '2/4', 'done'],
      ['3', 'builder', '3/4', 'done'],
      ['4', 'runner', '4/4', 'done'],
      ['5', null, null, 'done']
    ]
  );
  assert.equal(parsed.steps[0].command, 'FROM node:20');
  assert.equal(parsed.steps[4].command, 'Exporting image layers');
  assert.ok(parsed.steps[0].output.includes('building deps'));
  assert.ok(parsed.steps.every((s) => s.durationSec !== null));
});

test('a warm rebuild reports every stage CACHED and builds nothing', async () => {
  const { backend, sessions, run } = rig();
  await run();
  backend.calls = [];
  const c = fakeContext();
  await run(c);
  assert.equal(backend.calls.length, 0);
  const parsed = parseBuildkitLogs(asLog(c.logs));
  assert.deepEqual(
    parsed.steps.slice(0, 4).map((s) => s.status),
    ['cached', 'cached', 'cached', 'cached']
  );
  assert.deepEqual(sessions.finished, { status: 'succeeded', cacheHits: 4, stageCount: 4 });
  assert.deepEqual(sessions.stages.deps, { status: 'cached', cacheHit: true });
});

test('changing a copied file rebuilds only the stages downstream of it', async () => {
  const { backend, run } = rig();
  await run();
  backend.calls = [];
  backend.hashes.set('static/', 'changed');
  await run();
  assert.deepEqual(backend.calls.map((x) => x.label).sort(), ['assets', 'builder', 'runner']);
});

test('build args that a stage declares change its key; unrelated ones do not', async () => {
  const df =
    'ARG V\nFROM alpine AS a\nARG V\nRUN echo $V\nFROM alpine AS b\nRUN true\nFROM alpine AS c\nCOPY --from=a /x /x\nCOPY --from=b /y /y\n';
  const { backend, run } = rig({}, df);
  const withArg = (value: string) => {
    const c = fakeContext();
    c.ctx.config.envVars = { V: value, UNRELATED: value };
    return c;
  };
  await run(withArg('1'));
  backend.calls = [];
  await run(withArg('2'));
  assert.deepEqual(backend.calls.map((x) => x.label).sort(), ['a', 'c']);
});

test('a transient stage failure is retried and the build still succeeds', async () => {
  const { backend, run } = rig();
  backend.failures.set('deps', [new TransientStageError('stream broke')]);
  const c = fakeContext();
  await run(c);
  assert.equal(backend.calls.filter((x) => x.label === 'deps').length, 2);
  assert.ok(c.logs.some((l) => l.startsWith('[WARNING] #1 retrying')));
});

test('an ordinary stage failure fails the build, marks the step ERROR and cancels siblings', async () => {
  const { backend, sessions, run } = rig();
  backend.failures.set('deps', [new Error('npm ci exited 1')]);
  backend.delayMs = 20;
  const c = fakeContext();
  await assert.rejects(run(c), /npm ci exited 1/);
  assert.equal(backend.calls.filter((x) => x.label === 'deps').length, 1);
  const parsed = parseBuildkitLogs(asLog(c.logs));
  const deps = parsed.steps.find((s) => s.stage === 'deps')!;
  assert.equal(deps.status, 'error');
  assert.equal(deps.error, 'npm ci exited 1');
  assert.equal(sessions.finished?.status, 'failed');
  assert.deepEqual(backend.released, ['sess-1']);
});

test('persistent transient failures stop after three attempts', async () => {
  const { backend, run } = rig();
  backend.failures.set(
    'deps',
    Array.from({ length: 5 }, () => new TransientStageError('flaky'))
  );
  await assert.rejects(run(), /flaky/);
  assert.equal(backend.calls.filter((x) => x.label === 'deps').length, 3);
});

test('an unreachable builder service is unavailability, so core can fall back', async () => {
  const { backend, sessions, run } = rig();
  backend.healthError = new BackendUnavailableError('connection refused');
  await assert.rejects(run(), (e) => e instanceof CustomBuilderUnavailableError);
  assert.equal(backend.calls.length, 0);
  assert.equal(sessions.started.length, 0);
});

test('a session that cannot be prepared is unavailability; a bad Dockerfile is a real failure', async () => {
  const a = rig();
  a.backend.prepareError = new BackendUnavailableError('503');
  await assert.rejects(a.run(), (e) => e instanceof CustomBuilderUnavailableError);
  const b = rig({}, '# empty\n');
  await assert.rejects(
    b.run(),
    (e) => !(e instanceof CustomBuilderUnavailableError) && /no FROM/.test((e as Error).message)
  );
});

test('fallback "never" turns unavailability into a failed build', async () => {
  const { backend, run } = rig({ fallback: 'never' });
  backend.healthError = new BackendUnavailableError('connection refused');
  await assert.rejects(
    run(),
    (e) =>
      !(e instanceof CustomBuilderUnavailableError) &&
      /connection refused/.test((e as Error).message)
  );
});

test('railpack builds are declined as unavailability', async () => {
  const { run } = rig();
  const c = fakeContext();
  c.ctx.config.buildType = 'railpack';
  await assert.rejects(run(c), (e) => e instanceof CustomBuilderUnavailableError);
});

test('cancelling mid-build marks running steps CANCELED and the session canceled', async () => {
  const { backend, sessions, run } = rig();
  backend.delayMs = 200;
  const c = fakeContext();
  const build = run(c);
  setTimeout(() => c.abort.abort(), 20);
  await assert.rejects(build);
  const parsed = parseBuildkitLogs(asLog(c.logs));
  assert.ok(parsed.steps.some((s) => s.status === 'canceled'));
  assert.equal(sessions.finished?.status, 'canceled');
});

test('the build timeout is an ordinary failure', async () => {
  const { backend, run } = rig({ buildTimeoutMs: 20 });
  backend.delayMs = 500;
  await assert.rejects(
    run(),
    (e) => !(e instanceof CustomBuilderUnavailableError) && /timed out/.test((e as Error).message)
  );
});

test('a cache write that fails is a warning, never a build failure', async () => {
  const { registry, run } = rig();
  registry.recordError = new Error('403 push denied');
  const c = fakeContext();
  await run(c);
  assert.ok(c.logs.some((l) => l.startsWith('[WARNING] Layer cache write failed')));
});

test('a push failure fails the build and marks the export step ERROR', async () => {
  const { registry, run } = rig();
  registry.copyError = new Error('503');
  const c = fakeContext();
  await assert.rejects(run(c), /could not push/);
  const parsed = parseBuildkitLogs(asLog(c.logs));
  assert.equal(parsed.steps.at(-1)!.status, 'error');
});

test('--target builds only the stages it needs', async () => {
  const { backend, registry, run } = rig();
  const c = fakeContext();
  c.ctx.config.target = 'assets';
  await run(c);
  assert.deepEqual(
    backend.calls.map((x) => x.label),
    ['assets']
  );
  assert.equal(registry.copies.length, 1);
});

test('B1: the same Dockerfile under another tenant scope never shares a cache entry', async () => {
  const { backend, run } = rig();
  await run();
  backend.calls = [];
  const other = fakeContext();
  (other.ctx as { cacheScope: string }).cacheScope = 'tenant-b';
  await run(other);
  assert.equal(backend.calls.length, 4);
  backend.calls = [];
  await run();
  assert.equal(backend.calls.length, 0);
});

test('B2: a RUN bind mount of the build context invalidates the stage when the file changes', async () => {
  const df = 'FROM alpine AS a\nRUN --mount=type=bind,source=src,target=/src make\n';
  const { backend, run } = rig({}, df);
  await run();
  backend.calls = [];
  await run();
  assert.equal(backend.calls.length, 0);
  backend.hashes.set('src', 'changed');
  await run();
  assert.deepEqual(
    backend.calls.map((x) => x.label),
    ['a']
  );
});

test('B2: a RUN bind mount from another stage makes that stage a dependency', async () => {
  const df =
    'FROM alpine AS tools\nRUN true\nFROM alpine AS app\nRUN --mount=type=bind,from=tools,target=/t --mount=type=cache,target=/c use\n';
  const { backend, run } = rig({}, df);
  await run();
  assert.deepEqual(backend.calls.map((x) => x.label).sort(), ['app', 'tools']);
  assert.deepEqual(backend.calls.find((x) => x.label === 'app')!.deps, {
    '0': backend.calls.find((x) => x.label === 'tools')!.cacheTag
  });
});

test('B3: the export push honors cancellation and the push timeout', async () => {
  const cancelled = rig();
  cancelled.registry.copyDelayMs = 500;
  const c = fakeContext();
  const build = cancelled.run(c);
  setTimeout(() => c.abort.abort(), 60);
  await assert.rejects(build);
  const parsed = parseBuildkitLogs(asLog(c.logs));
  assert.equal(parsed.steps.at(-1)!.status, 'canceled');
  assert.equal(cancelled.sessions.finished?.status, 'canceled');

  const slow = rig({ pushTimeoutMs: 30 });
  slow.registry.copyDelayMs = 500;
  const d = fakeContext();
  await assert.rejects(slow.run(d), /push timed out after 0\.03s/);
  assert.equal(parseBuildkitLogs(asLog(d.logs)).steps.at(-1)!.status, 'error');
});

test('B3: cache lookups carry the stage signal so a cancel reaches them', async () => {
  const { registry, run } = rig();
  await run();
  registry.headSignals = [];
  await run();
  assert.ok(registry.headSignals.length > 0);
  assert.ok(registry.headSignals.every((s) => s instanceof AbortSignal));
});

test('secret build args enter stage keys only as scoped HMAC digests', async () => {
  const df = 'FROM alpine AS a\nARG TOKEN\nARG PUBLIC\nRUN echo\n';
  const { backend, run } = rig({}, df);
  const withArgs = (token: string) => {
    const c = fakeContext();
    c.ctx.config.envVars = { TOKEN: token, PUBLIC: 'p' };
    c.ctx.config.secretEnvKeys = ['TOKEN'];
    return c;
  };
  const firstContext = withArgs('s3cret');
  await run(firstContext);
  const first = backend.calls[0];
  const scopedKey = createHmac('sha256', 'test-instance-key').update('tenant-a').digest();
  const input: Omit<StageKeyInput, 'args'> = {
    scope: 'tenant-a',
    baseKey: null,
    depKeys: [],
    contextHash: null,
    platform: null
  };
  const stage = planStages(parseDockerfile(df, firstContext.ctx.config.envVars).stages, null)[0];
  const hashed = createHmac('sha256', scopedKey).update('s3cret').digest('hex');
  assert.equal(first.key, stageKey(stage, { ...input, args: { PUBLIC: 'p', TOKEN: hashed } }));
  assert.notEqual(first.key, stageKey(stage, { ...input, args: { PUBLIC: 'p', TOKEN: 's3cret' } }));
  backend.calls = [];
  await run(withArgs('s3cret'));
  assert.equal(backend.calls.length, 0);
  await run(withArgs('rotated'));
  assert.equal(backend.calls.length, 1);
});

test('secret arg cache keys ignore registry password rotation and require the instance key', async () => {
  const df = 'FROM alpine AS a\nARG TOKEN\nRUN echo\n';
  const withArgs = (password: string) => {
    const c = fakeContext();
    c.ctx.registry.password = password;
    c.ctx.config.envVars = { TOKEN: 's3cret' };
    c.ctx.config.secretEnvKeys = ['TOKEN'];
    return c;
  };
  const stable = rig({}, df, 'instance-a');
  await stable.run(withArgs(''));
  const originalKey = stable.backend.calls[0].key;
  stable.backend.calls = [];
  await stable.run(withArgs('rotated-registry-password'));
  assert.equal(stable.backend.calls.length, 0);
  const other = rig({}, df, 'instance-b');
  await other.run(withArgs(''));
  assert.notEqual(other.backend.calls[0].key, originalKey);
});

test('prepare receives exactly the non-secret env keys to inject as ARGs', async () => {
  const { backend, run } = rig();
  let seen: unknown;
  const prepare = backend.prepare.bind(backend);
  backend.prepare = (async (request: any) => {
    seen = request.injectArgs;
    return prepare();
  }) as any;
  const c = fakeContext();
  c.ctx.config.envVars = { A: '1', B: '2', S: 'x' };
  c.ctx.config.secretEnvKeys = ['S'];
  await run(c);
  assert.deepEqual(seen, ['A', 'B']);
});

test('a secret value that reaches ctx.appendLog is whatever core masks; the pipeline never logs build arg values itself', async () => {
  const { run } = rig();
  const c = fakeContext();
  c.ctx.config.envVars = { TOKEN: 'hunter2-secret' };
  c.ctx.config.secretEnvKeys = ['TOKEN'];
  await run(c);
  assert.ok(c.logs.every((l) => !l.includes('hunter2-secret')));
});

test('a stage that exceeds its timeout fails with a readable message', async () => {
  const { backend, run } = rig({ stageTimeoutMs: 15 });
  backend.delayMs = 300;
  await assert.rejects(run(), /stage \w+ timed out after 0\.015s/);
});

test('env vars the service injects as ARGs into the first stage are part of that stage key and everything downstream', async () => {
  const { backend, run } = rig();
  const withEnv = (value: string) => {
    const c = fakeContext();
    c.ctx.config.envVars = { API_URL: value };
    return c;
  };
  await run(withEnv('a'));
  backend.calls = [];
  await run(withEnv('a'));
  assert.equal(backend.calls.length, 0);
  await run(withEnv('b'));
  assert.deepEqual(backend.calls.map((x) => x.label).sort(), ['builder', 'deps', 'runner']);
});
