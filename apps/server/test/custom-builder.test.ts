import 'reflect-metadata';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.KUBECONFIG = '/nonexistent';
process.env.DOCKER_REGISTRY_PUSH = 'push.registry';
process.env.DOCKER_REGISTRY_PULL = 'pull.registry';
process.env.REGISTRY_PROJECT = 'orchard';
process.env.HARBOR_USERNAME = 'robot';
process.env.HARBOR_PASSWORD = 'hunter2';

import { ImageBuilderService } from '../src/docker/image-builder.service';
import {
  CustomBuilderUnavailableError,
  customBuilders,
  isCustomBuilderUnavailable,
  type CustomBuildContext,
  type CustomBuildHandler
} from '../src/docker/custom-builder';
import { BuildDoorV1 } from '../src/grafts/doors/build.door';
import { DOOR_CLASSES, describeDoors } from '../src/grafts/doors';
import { registerOwnedClasses, setGraftRecords } from '../src/grafts/graft-registry';
import {
  CustomBuilderUnavailableError as SdkUnavailableError,
  type BuildContext as SdkBuildContext
} from '../../../packages/graft-sdk/src/server/doors';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const contextMatchesSdk: Equal<CustomBuildContext, SdkBuildContext> = true;

const DEPLOYMENT = '11111111-2222-3333-4444-555555555555';
const PULL_REF = 'pull.registry/orchard/app:v1';

const options = {
  repoUrl: 'https://github.com/x/y',
  branch: 'main',
  dockerfilePath: 'Dockerfile',
  imageName: 'app',
  tag: 'v1',
  deploymentId: DEPLOYMENT,
  envVars: { FOO: 'bar' }
};

function harness() {
  const state = {
    logs: [] as string[],
    steps: [] as string[],
    failed: null as string | null,
    stockJobs: 0,
    meta: ''
  };
  const prisma: any = {
    $executeRaw: (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('"build_logs"')) {
        const text = vals.find((v) => typeof v === 'string' && v.startsWith('['));
        if (typeof text === 'string') state.logs.push(text.trim());
      }
      if (sql.includes('COALESCE("build_step_timestamps", \'{}\'::jsonb) ||')) {
        state.meta = String(vals[0]);
      }
      return Promise.resolve(1);
    },
    deployment: {
      findUnique: async () => ({
        buildStepTimestamps: {},
        buildStatus: 'building',
        projectId: 'p',
        project: { organizationId: 'o' }
      }),
      update: async ({ data }: any) => {
        if (data.buildStep) state.steps.push(data.buildStep);
        if (data.buildStatus === 'failed') state.failed = data.buildError;
        return {};
      }
    }
  };
  const ibs: any = new ImageBuilderService(prisma, { emit() {} } as any);
  ibs.createBuildJob = async () => {
    state.stockJobs++;
    return 'stock-job';
  };
  ibs.waitForBuildJob = async () => {};
  ibs.deleteBuildJob = async () => {};
  return { ibs, state };
}

let release: (() => void) | null = null;

function register(handler: CustomBuildHandler) {
  release?.();
  release = customBuilders.register('custom-builder', handler);
}

beforeEach(() => {
  release?.();
  release = null;
});

test('without a registered builder the stock path runs', async () => {
  const { ibs, state } = harness();
  const image = await ibs.runBuildAndPush(options);
  assert.equal(image, PULL_REF);
  assert.equal(state.stockJobs, 1);
});

test('a registered builder takes the build and the stock path never starts', async () => {
  const { ibs, state } = harness();
  let seen: CustomBuildContext | null = null;
  let abortedWhileRunning = true;
  register({
    async tryBuild(ctx) {
      seen = ctx;
      abortedWhileRunning = ctx.signal.aborted;
      await ctx.updateStatus({ phase: 'cloning' });
      await ctx.updateStatus({ phase: 'building' });
      await ctx.appendLog('#1 [base 1/2] FROM alpine');
      await ctx.updateStatus({ phase: 'pushing' });
      return ctx.image.pullRef;
    }
  });
  const image = await ibs.runBuildAndPush(options);
  assert.equal(image, PULL_REF);
  assert.equal(state.stockJobs, 0);
  assert.deepEqual(state.steps, ['building', 'pushing']);
  assert.ok(state.logs.some((l) => l.includes('#1 [base 1/2] FROM alpine')));
  assert.ok(state.logs.some((l) => l.includes('Image: app:v1')));
  const ctx = seen as unknown as CustomBuildContext;
  assert.equal(ctx.deploymentId, DEPLOYMENT);
  assert.equal(ctx.image.pushRef, 'push.registry/orchard/app:v1');
  assert.equal(ctx.image.pullRef, PULL_REF);
  assert.equal(ctx.image.repository, 'orchard/app');
  assert.deepEqual(ctx.source, {
    kind: 'git',
    cloneUrl: 'https://github.com/x/y',
    branch: 'main'
  });
  assert.equal(ctx.registry.username, 'robot');
  assert.equal(ctx.registry.password, 'hunter2');
  assert.equal(ctx.config.envVars.FOO, 'bar');
  assert.equal(abortedWhileRunning, false);
  assert.equal(ctx.signal.aborted, true);
});

test('an unavailable builder warns and falls through to the stock path in the same run', async () => {
  const { ibs, state } = harness();
  register({
    async tryBuild() {
      throw new CustomBuilderUnavailableError('builder deployment is not ready');
    }
  });
  const image = await ibs.runBuildAndPush(options);
  assert.equal(image, PULL_REF);
  assert.equal(state.stockJobs, 1);
  assert.ok(
    state.logs.some((l) => l.includes('[WARNING]') && l.includes('custom builder is unavailable'))
  );
  assert.equal(state.failed, null);
});

test('the unavailable marker survives the SDK/core class boundary', () => {
  assert.equal(isCustomBuilderUnavailable(new SdkUnavailableError('x')), true);
  assert.equal(isCustomBuilderUnavailable(new Error('x')), false);
  assert.equal(isCustomBuilderUnavailable(null), false);
});

test('an ordinary error fails the run without touching the stock path or retrying', async () => {
  const { ibs, state } = harness();
  let calls = 0;
  register({
    async tryBuild() {
      calls++;
      throw new Error('stage "compile" exited 2');
    }
  });
  await assert.rejects(ibs.runBuildAndPush(options), /stage "compile" exited 2/);
  assert.equal(calls, 1);
  assert.equal(state.stockJobs, 0);
  assert.equal(state.failed, 'stage "compile" exited 2');
  assert.ok(state.logs.some((l) => l.includes('[ERROR]') && l.includes('Build failed')));
});

test('a handler that returns the wrong image ref fails the run', async () => {
  const { ibs, state } = harness();
  register({ tryBuild: async () => 'elsewhere/orchard/app:v1' });
  await assert.rejects(ibs.runBuildAndPush(options), /instead of pull\.registry\/orchard\/app:v1/);
  assert.equal(state.stockJobs, 0);
});

test('super builds never reach the custom builder', async () => {
  const { ibs, state } = harness();
  register({
    async tryBuild() {
      throw new Error('must not run');
    }
  });
  await ibs.runBuildAndPush({ ...options, buildWithDepot: true });
  assert.equal(state.stockJobs, 1);
});

test('cancelling the deployment aborts the signal the handler holds', async () => {
  const { ibs } = harness();
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  register({
    tryBuild(ctx) {
      started();
      return new Promise((_, reject) =>
        ctx.signal.addEventListener('abort', () => reject(new Error('Build failed: canceled')))
      );
    }
  });
  const build = ibs.runBuildAndPush(options);
  await running;
  await ibs.cancelBuildJobsByDeploymentId(DEPLOYMENT).catch(() => {});
  await assert.rejects(build, /canceled/);
});

test('the build door registers per graft, hands back an unregister and allows one owner', () => {
  class Wiring {}
  class Other {}
  registerOwnedClasses('custom-builder', [Wiring]);
  registerOwnedClasses('rival', [Other]);
  const manifest = (capabilities: string[]) => ({ capabilities }) as any;
  setGraftRecords([
    {
      id: 'custom-builder',
      dir: '',
      status: 'loaded',
      manifest: manifest(['build']),
      warnings: []
    },
    { id: 'rival', dir: '', status: 'loaded', manifest: manifest(['build']), warnings: [] }
  ]);
  const door = new BuildDoorV1(new Wiring());
  const handler: CustomBuildHandler = { tryBuild: async () => PULL_REF };
  const unregister = door.registerBuilder(handler);
  assert.equal(customBuilders.current(), handler);
  assert.throws(() => new BuildDoorV1(new Other()).registerBuilder(handler), /already registered/);
  unregister();
  assert.equal(customBuilders.current(), null);
  setGraftRecords([
    { id: 'custom-builder', dir: '', status: 'loaded', manifest: manifest([]), warnings: [] }
  ]);
  assert.throws(() => new BuildDoorV1(new Wiring()), /"build" capability/);
  setGraftRecords([]);
});

test('build@1 is a stable door that needs the build capability', () => {
  assert.ok(DOOR_CLASSES.includes(BuildDoorV1));
  const described = describeDoors()['build@1'];
  assert.equal(described.status, 'stable');
  assert.equal(described.capability, 'build');
  assert.deepEqual(Object.keys(described.methods), ['registerBuilder']);
});

test('the core and SDK build contexts are the same type', () => {
  assert.equal(contextMatchesSdk, true);
});

test('the cache scope handed to the handler is the tenant key, falling back to the image name', async () => {
  const seen: string[] = [];
  register({
    async tryBuild(ctx) {
      seen.push(ctx.cacheScope);
      return ctx.image.pullRef;
    }
  });
  await harness().ibs.runBuildAndPush({ ...options, cacheTenantKey: 'ns-tenant-a' });
  await harness().ibs.runBuildAndPush(options);
  assert.deepEqual(seen, ['ns-tenant-a', 'app']);
});

test('the signal is aborted once the handler is done, including when it declines', async () => {
  const { ibs } = harness();
  let signal!: AbortSignal;
  register({
    async tryBuild(ctx) {
      signal = ctx.signal;
      throw new CustomBuilderUnavailableError('down');
    }
  });
  await ibs.runBuildAndPush(options);
  assert.equal(signal.aborted, true);
});

test('a second build of the same deployment does not abort the first', async () => {
  const { ibs } = harness();
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  register({
    async tryBuild(ctx) {
      signals.push(ctx.signal);
      if (signals.length === 1) await gate;
      return ctx.image.pullRef;
    }
  });
  const first = ibs.runBuildAndPush(options);
  await new Promise((r) => setTimeout(r, 5));
  await ibs.runBuildAndPush(options);
  assert.equal(signals[0].aborted, false);
  release();
  await first;
});

test('a retry after a sandbox start fault goes straight to the stock path without re-asking the custom builder', async () => {
  const { ibs, state } = harness();
  let calls = 0;
  register({
    async tryBuild() {
      calls++;
      throw new CustomBuilderUnavailableError('down');
    }
  });
  let first = true;
  ibs.createBuildJob = async () => {
    state.stockJobs++;
    if (first) {
      first = false;
      throw new Error('StartError: failed to create shim task: hypervisor');
    }
    return 'stock-job';
  };
  const image = await ibs.buildAndPush(options);
  assert.equal(image, PULL_REF);
  assert.equal(calls, 1);
  assert.equal(state.stockJobs, 2);
  assert.equal(state.logs.filter((l) => l.includes('custom builder is unavailable')).length, 1);
});

test('secret values a handler logs are masked by core, and the expected image is stamped for recovery', async () => {
  const { ibs, state } = harness();
  register({
    async tryBuild(ctx) {
      await ctx.appendLog('using token hunter2-very-secret');
      return ctx.image.pullRef;
    }
  });
  await ibs.buildAndPush({
    ...options,
    envVars: { TOKEN: 'hunter2-very-secret' },
    secretEnvKeys: ['TOKEN']
  });
  assert.ok(state.logs.some((l) => l.includes('using token')));
  assert.ok(state.logs.every((l) => !l.includes('hunter2-very-secret')));
  assert.equal(JSON.parse(state.meta).__image, PULL_REF);
});
