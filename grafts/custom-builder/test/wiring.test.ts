import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CustomBuilderUnavailableError, type BuildHandler } from '@orchardlabs/graft-sdk/server';
import { builderManifests } from '../server/src/deployment';
import { CustomBuildHandler } from '../server/src/handler';
import { readSettings } from '../server/src/settings';
import { BuilderWiring } from '../server/src/wiring.service';
import { FakeBackend, MemoryIndex, MemorySessions, FakeRegistry, fakeContext } from './support';

function fakeSettings(values: Record<string, string | null>, flags: Record<string, boolean>) {
  return {
    generation: 0,
    all: () => values,
    flag: (_s: string, key: string) => flags[key] ?? false,
    bump() {
      this.generation++;
    }
  };
}

function wiring(settings: ReturnType<typeof fakeSettings>, leader = true) {
  const registered: BuildHandler[] = [];
  let unregistered = 0;
  const applied: unknown[] = [];
  const instance = new BuilderWiring(
    {
      registerBuilder: (h: BuildHandler) => {
        registered.push(h);
        return () => {
          unregistered++;
        };
      }
    },
    settings as any,
    { query: async () => ({ rows: [], rowCount: 0 }) } as any,
    { isLeader: () => leader, onLeaderAcquired: () => {} } as any,
    {
      serverSideApply: async (m: unknown) => {
        applied.push(m);
      }
    } as any
  );
  return { instance, registered, applied, unregistered: () => unregistered };
}

const tick = (w: ReturnType<typeof wiring>) => (w.instance as any).tick();
const settle = () => new Promise((r) => setTimeout(r, 5));

test('disabled means no registration; enabling registers once; disabling unregisters', async () => {
  const flags = { enabled: false };
  const w = wiring(fakeSettings({ authToken: 'tok' }, flags));
  await w.instance.onModuleInit();
  assert.equal(w.registered.length, 0);
  flags.enabled = true;
  tick(w);
  tick(w);
  assert.equal(w.registered.length, 1);
  flags.enabled = false;
  tick(w);
  assert.equal(w.unregistered(), 1);
  w.instance.onModuleDestroy();
});

test('deployment mode without a service token never registers the builder', async () => {
  const w = wiring(fakeSettings({ mode: 'deployment', image: 'builder:1' }, { enabled: true }));
  await w.instance.onModuleInit();
  await settle();
  assert.equal(w.registered.length, 0);
  assert.equal(w.applied.length, 0);
  w.instance.onModuleDestroy();
  const external = wiring(
    fakeSettings({ mode: 'external', endpoint: 'http://x' }, { enabled: true })
  );
  await external.instance.onModuleInit();
  assert.equal(external.registered.length, 1);
  external.instance.onModuleDestroy();
});

test('a registration conflict is a warning, not an exception from the timer', async () => {
  const w = wiring(fakeSettings({ authToken: 'tok' }, { enabled: true }));
  (w.instance as any).build = {
    registerBuilder() {
      throw new Error('graft rival already registered the instance custom builder');
    }
  };
  await w.instance.onModuleInit();
  assert.doesNotThrow(() => tick(w));
  w.instance.onModuleDestroy();
});

test('deployment mode applies the service objects only on the leader', async () => {
  const values = { mode: 'deployment', image: 'builder:1', authToken: 'tok' };
  const leader = wiring(fakeSettings(values, { enabled: true }), true);
  await leader.instance.onModuleInit();
  await settle();
  assert.deepEqual(
    leader.applied.map((m) => (m as any).kind),
    ['Secret', 'NetworkPolicy', 'Deployment', 'Service']
  );
  leader.instance.onModuleDestroy();
  const follower = wiring(fakeSettings(values, { enabled: true }), false);
  await follower.instance.onModuleInit();
  await settle();
  assert.equal(follower.applied.length, 0);
  follower.instance.onModuleDestroy();
});

test('a failed apply is retried on the next tick until it succeeds, then not repeated', async () => {
  const values = { mode: 'deployment', image: 'builder:1', authToken: 'tok' };
  const w = wiring(fakeSettings(values, { enabled: true }));
  let failures = 1;
  const calls: string[] = [];
  (w.instance as any).apply = {
    serverSideApply: async (m: any) => {
      calls.push(m.kind);
      if (failures-- > 0) throw new Error('apiserver unavailable');
    }
  };
  await w.instance.onModuleInit();
  await settle();
  assert.deepEqual(calls, ['Secret']);
  tick(w);
  await settle();
  assert.equal(calls.filter((k) => k === 'Service').length, 1);
  const done = calls.length;
  tick(w);
  await settle();
  assert.equal(calls.length, done);
  w.instance.onModuleDestroy();
});

test('settings defaults, deployment endpoint derivation and bounds', () => {
  const s = readSettings(
    fakeSettings(
      { concurrency: '500', cacheSizeLimit: '2', fallback: 'never', mode: null, namespace: null },
      { enabled: true }
    ) as any
  );
  assert.equal(s.mode, 'deployment');
  assert.equal(s.endpoint, 'http://orchard-custom-builder.orchard-builders.svc:8080');
  assert.equal(s.concurrency, 32);
  assert.equal(s.cacheSizeLimitBytes, 2 * 1024 ** 3);
  assert.equal(s.fallback, 'never');
  assert.equal(s.cacheRepo, null);
  const external = readSettings(
    fakeSettings({ mode: 'external', endpoint: 'http://x/' }, {}) as any
  );
  assert.equal(external.endpoint, 'http://x');
  assert.equal(readSettings(fakeSettings({ mode: 'external' }, {}) as any).endpoint, '');
});

test('the builder objects carry the image, token secret and concurrency', () => {
  const s = readSettings(
    fakeSettings(
      { image: 'builder:9', authToken: 'tok', concurrency: '3' },
      { enabled: true }
    ) as any
  );
  const [secret, , deployment] = builderManifests(s) as any[];
  assert.equal(secret.stringData.token, 'tok');
  const container = deployment.spec.template.spec.containers[0];
  assert.equal(container.image, 'builder:9');
  assert.ok(container.env.some((e: any) => e.name === 'CONCURRENCY' && e.value === '3'));
});

test('the handler declines as unavailable when disabled or without an endpoint, and builds through the pipeline otherwise', async () => {
  const base = readSettings(
    fakeSettings({ mode: 'external', endpoint: 'http://b' }, { enabled: true }) as any
  );
  const backend = new FakeBackend();
  const registry = new FakeRegistry();
  const make = (settings: typeof base) =>
    new CustomBuildHandler({
      settings: () => settings,
      db: { query: async () => ({ rows: [], rowCount: 0 }) } as any,
      backendFor: () => backend,
      clientFor: () => registry as any,
      sessions: new MemorySessions(),
      index: new MemoryIndex(),
      retryDelayMs: 1
    });
  await assert.rejects(
    make({ ...base, enabled: false }).tryBuild(fakeContext().ctx),
    CustomBuilderUnavailableError
  );
  await assert.rejects(
    make({ ...base, endpoint: '' }).tryBuild(fakeContext().ctx),
    CustomBuilderUnavailableError
  );
  const c = fakeContext();
  assert.equal(await make(base).tryBuild(c.ctx), 'pull.registry/orchard/app:v1');
  assert.match(registry.copies[0], /^orchard\/custom-builder-cache:s-/);
});

test('B4: the builder pods are network-isolated and sandboxed, and the policy selects the pods the Deployment creates', () => {
  const s = readSettings(
    fakeSettings({ image: 'builder:9', authToken: 'tok' }, { enabled: true }) as any,
    { POD_NAMESPACE: 'orchard-prod' }
  );
  const [, policy, deployment] = builderManifests(s) as any[];
  const labels = deployment.spec.template.metadata.labels;
  for (const [key, value] of Object.entries(policy.spec.podSelector.matchLabels)) {
    assert.equal(labels[key], value);
  }
  assert.notEqual(policy.spec.podSelector.matchLabels['app.kubernetes.io/name'], 'image-builder');
  assert.deepEqual(policy.spec.policyTypes, ['Ingress', 'Egress']);
  assert.equal(policy.spec.ingress.length, 1);
  assert.equal(
    policy.spec.ingress[0].from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'],
    'orchard-prod'
  );
  assert.deepEqual(policy.spec.ingress[0].ports, [{ port: 8080, protocol: 'TCP' }]);
  const blocks = policy.spec.egress.flatMap((r: any) => (r.to ?? []).map((t: any) => t.ipBlock));
  for (const range of ['10.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16']) {
    assert.ok(blocks.filter(Boolean).every((b: any) => b.except.includes(range)));
  }
  assert.ok(
    policy.spec.egress.some((r: any) =>
      r.to?.some(
        (t: any) => t.namespaceSelector?.matchLabels['kubernetes.io/metadata.name'] === 'orchard'
      )
    )
  );
  assert.equal(deployment.spec.template.spec.runtimeClassName, 'kata');
  assert.equal(deployment.spec.template.spec.automountServiceAccountToken, false);
  const unsandboxed = readSettings(
    fakeSettings({ image: 'b', authToken: 't', runtimeClass: '' }, { enabled: true }) as any
  );
  assert.equal(
    (builderManifests(unsandboxed) as any[])[2].spec.template.spec.runtimeClassName,
    undefined
  );
});

test('the builder container has what rootless buildkitd needs: writable volumes and a rootless security context', () => {
  const s = readSettings(fakeSettings({ image: 'b', authToken: 't' }, { enabled: true }) as any);
  const pod = (builderManifests(s) as any[])[2].spec.template.spec;
  const container = pod.containers[0];
  const volumes = pod.volumes.map((v: any) => v.name);
  for (const mount of container.volumeMounts) assert.ok(volumes.includes(mount.name));
  assert.deepEqual(container.volumeMounts.map((m: any) => m.mountPath).sort(), [
    '/home/user/.local/share/buildkit',
    '/tmp/orchard-run',
    '/work'
  ]);
  assert.equal(container.securityContext.privileged, false);
  assert.equal(container.securityContext.runAsUser, 1000);
});
