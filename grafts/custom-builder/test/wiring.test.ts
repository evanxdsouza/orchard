import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppsV1Api, CoreV1Api, NetworkingV1Api } from '@kubernetes/client-node';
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

function wiring(
  settings: ReturnType<typeof fakeSettings>,
  leader = true,
  cluster: { egress?: unknown[]; readError?: unknown } = {}
) {
  const registered: BuildHandler[] = [];
  let unregistered = 0;
  const applied: unknown[] = [];
  const deleted: string[] = [];
  const policyReads: { name: string; namespace: string }[] = [];
  const kc = {
    makeApiClient(api: unknown) {
      if (api === NetworkingV1Api) {
        return {
          readNamespacedNetworkPolicy: async (name: string, namespace: string) => {
            policyReads.push({ name, namespace });
            if (cluster.readError) throw cluster.readError;
            if (!cluster.egress) throw { response: { statusCode: 404 } };
            return { body: { spec: { egress: cluster.egress } } };
          },
          deleteNamespacedNetworkPolicy: async (name: string, namespace: string) => {
            deleted.push(`NetworkPolicy/${name}/${namespace}`);
          }
        };
      }
      if (api === AppsV1Api) {
        return {
          deleteNamespacedDeployment: async (name: string, namespace: string) => {
            deleted.push(`Deployment/${name}/${namespace}`);
          }
        };
      }
      if (api === CoreV1Api) {
        return {
          deleteNamespacedService: async (name: string, namespace: string) => {
            deleted.push(`Service/${name}/${namespace}`);
          },
          deleteNamespacedSecret: async (name: string, namespace: string) => {
            deleted.push(`Secret/${name}/${namespace}`);
          }
        };
      }
      throw new Error('unexpected Kubernetes API');
    }
  };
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
    { kc, isLeader: () => leader, onLeaderAcquired: () => {} } as any,
    {
      serverSideApply: async (m: unknown) => {
        applied.push(m);
      }
    } as any
  );
  return { instance, registered, applied, deleted, policyReads, unregistered: () => unregistered };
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

test('the live builder NetworkPolicy supplies egress verbatim', async () => {
  const egress = [
    {
      to: [{ ipBlock: { cidr: '0.0.0.0/0', except: ['203.0.113.10/32'] } }],
      ports: [{ port: 443, protocol: 'TCP' }]
    },
    {
      to: [
        {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'harbor' } },
          podSelector: { matchLabels: { component: 'core' } }
        }
      ],
      ports: [
        { port: 80, protocol: 'TCP' },
        { port: 8080, protocol: 'TCP' }
      ]
    },
    {
      to: [
        {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'orchard-r2-proxy' } },
          podSelector: { matchLabels: { 'app.kubernetes.io/name': 'r2-proxy' } }
        }
      ],
      ports: [{ port: 9000, protocol: 'TCP' }]
    }
  ];
  const values = { mode: 'deployment', image: 'builder:1', authToken: 'tok' };
  const w = wiring(fakeSettings(values, { enabled: true }), true, { egress });
  await w.instance.onModuleInit();
  await settle();
  assert.deepEqual(w.policyReads[0], {
    name: 'builder-network-policy',
    namespace: 'orchard-builders'
  });
  const policy = w.applied.find((m) => (m as any).kind === 'NetworkPolicy') as any;
  assert.deepEqual(policy.spec.egress, egress);
  w.instance.onModuleDestroy();
});

test('a policy read failure does not apply the fallback egress', async () => {
  const values = { mode: 'deployment', image: 'builder:1', authToken: 'tok' };
  const w = wiring(fakeSettings(values, { enabled: true }), true, {
    readError: { response: { statusCode: 500 } }
  });
  await w.instance.onModuleInit();
  await settle();
  assert.equal(w.applied.length, 0);
  w.instance.onModuleDestroy();
});

test('disabling or leaving deployment mode tears down the managed objects once', async () => {
  for (const transition of ['disabled', 'external']) {
    const values = { mode: 'deployment', image: 'builder:1', authToken: 'tok' };
    const flags = { enabled: true };
    const w = wiring(fakeSettings(values, flags));
    await w.instance.onModuleInit();
    await settle();
    assert.equal(w.applied.length, 4);
    if (transition === 'disabled') flags.enabled = false;
    else values.mode = 'external';
    tick(w);
    await settle();
    assert.deepEqual(w.deleted, [
      'Deployment/orchard-custom-builder/orchard-builders',
      'Service/orchard-custom-builder/orchard-builders',
      'Secret/orchard-custom-builder/orchard-builders',
      'NetworkPolicy/orchard-custom-builder/orchard-builders'
    ]);
    tick(w);
    await settle();
    assert.equal(w.deleted.length, 4);
    w.instance.onModuleDestroy();
    assert.equal(w.deleted.length, 4);
  }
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

test('runtime class and server namespace follow core environment precedence', () => {
  const values = () => fakeSettings({ image: 'builder:1', authToken: 'tok' }, { enabled: true });
  const chart = readSettings(values() as any, {
    BUILDER_RUNTIME_CLASS: 'kata',
    ORCHARD_SERVER_NAMESPACE: 'orchard-server',
    POD_NAMESPACE: 'orchard-pod',
    ORCHARD_NAMESPACE: 'legacy'
  });
  assert.equal(chart.runtimeClass, 'kata');
  assert.equal(chart.serverNamespace, 'orchard-server');
  assert.equal((builderManifests(chart) as any[])[2].spec.template.spec.runtimeClassName, 'kata');
  const pod = readSettings(values() as any, {
    POD_NAMESPACE: 'orchard-pod',
    ORCHARD_NAMESPACE: 'legacy'
  });
  assert.equal(pod.serverNamespace, 'orchard-pod');
  const unsandboxed = readSettings(values() as any, {});
  assert.equal(unsandboxed.runtimeClass, '');
  assert.equal(unsandboxed.serverNamespace, 'orchard');
  assert.equal(
    (builderManifests(unsandboxed) as any[])[2].spec.template.spec.runtimeClassName,
    undefined
  );
  const overridden = readSettings(
    fakeSettings({ runtimeClass: 'custom' }, { enabled: true }) as any,
    { BUILDER_RUNTIME_CLASS: 'kata' }
  );
  assert.equal(overridden.runtimeClass, 'custom');
  const disabled = readSettings(fakeSettings({ runtimeClass: '' }, { enabled: true }) as any, {
    BUILDER_RUNTIME_CLASS: 'kata'
  });
  assert.equal(disabled.runtimeClass, '');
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
      argHmacKey: async () => 'test-instance-key',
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
    { POD_NAMESPACE: 'orchard-prod', BUILDER_RUNTIME_CLASS: 'kata' }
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
