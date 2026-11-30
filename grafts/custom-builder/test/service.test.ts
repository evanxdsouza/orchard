import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BuildkitDaemon, buildkitConfig, type RunningDaemon } from '../service/src/daemon';
import { createService } from '../service/src/server';
import {
  buildctlInvocation,
  shellScript,
  StageFailure,
  type StageRunner
} from '../service/src/stage';
import { WorkspaceStore, hashContext } from '../service/src/workspace';
import { HttpBackend, TransientStageError } from '../server/src/backend';

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-service-'));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function gitRepo(files: Record<string, string>): string {
  const dir = tmp();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', ...args], { cwd: dir });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return dir;
}

const prepareBody = (repo: string, over: Record<string, unknown> = {}) => ({
  buildId: 'b1',
  source: { kind: 'git', cloneUrl: repo, branch: 'main' },
  config: { dockerfilePath: 'Dockerfile', buildFromRoot: false, envVars: {}, secretEnvKeys: [] },
  registry: { host: 'reg:5000', plainHttp: true, username: 'u', password: 'p' },
  pullAuths: {},
  injectArgs: [],
  ...over
});

test('context hashing follows content, mode and globs, and rejects escapes', async () => {
  const dir = tmp();
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, 'src', 'a.ts'), 'a');
  const base = await hashContext(dir, ['package.json']);
  assert.equal(base, await hashContext(dir, ['./package.json']));
  const src = await hashContext(dir, ['src']);
  writeFileSync(join(dir, 'src', 'a.ts'), 'b');
  assert.notEqual(src, await hashContext(dir, ['src']));
  assert.equal(base, await hashContext(dir, ['package.json']));
  assert.notEqual(await hashContext(dir, ['.']), await hashContext(dir, ['src']));
  assert.notEqual(await hashContext(dir, ['src/*.ts']), await hashContext(dir, ['src/*.js']));
  await assert.rejects(hashContext(dir, ['../x']), /escapes/);
  await assert.rejects(hashContext(dir, ['/etc']), /escapes/);
});

test('a session clones the repo, injects ARGs, hides git history from the context hash, and is released', async () => {
  const repo = gitRepo({ 'app/Dockerfile': 'FROM alpine\nRUN x\n', 'app/a.txt': '1' });
  const store = new WorkspaceStore(tmp());
  const session = await store.create({
    ...(prepareBody(repo, {
      config: {
        dockerfilePath: 'app/Dockerfile',
        buildFromRoot: false,
        envVars: {},
        secretEnvKeys: []
      },
      injectArgs: ['API_URL']
    }) as any)
  });
  assert.equal(session.dockerfile, 'FROM alpine\nARG API_URL\nRUN x\n');
  assert.ok(session.contextDir.endsWith('/source/app'));
  assert.ok(existsSync(join(session.dockerConfigDir, 'config.json')));
  assert.equal(store.get(session.id)?.id, session.id);
  assert.equal(await store.release(session.id), true);
  assert.equal(store.get(session.id), null);
  assert.ok(!existsSync(session.dir));
});

test('a Dockerfile path that escapes the repo and a missing Dockerfile are refused and leave nothing behind', async () => {
  const repo = gitRepo({ Dockerfile: 'FROM alpine\n' });
  const root = tmp();
  const store = new WorkspaceStore(root);
  await assert.rejects(
    store.create(
      prepareBody(repo, {
        config: {
          dockerfilePath: '../../etc/passwd',
          buildFromRoot: false,
          envVars: {},
          secretEnvKeys: []
        }
      }) as any
    ),
    /escapes/
  );
  await assert.rejects(
    store.create(
      prepareBody(repo, {
        config: {
          dockerfilePath: 'nope/Dockerfile',
          buildFromRoot: false,
          envVars: {},
          secretEnvKeys: []
        }
      }) as any
    ),
    /not found/
  );
  assert.equal(execFileSync('ls', [root]).toString().trim(), '');
  await assert.rejects(
    store.create(
      prepareBody(repo, {
        source: { kind: 'git', cloneUrl: repo, branch: '--upload-pack=x' }
      }) as any
    ),
    /invalid branch/
  );
});

test('sweeping releases only sessions older than the cutoff', async () => {
  const repo = gitRepo({ Dockerfile: 'FROM alpine\n' });
  let now = 1000;
  const store = new WorkspaceStore(tmp(), fetch, () => now);
  const old = await store.create(prepareBody(repo) as any);
  now = 5000;
  const fresh = await store.create(prepareBody(repo) as any);
  assert.equal(await store.sweep(2000), 1);
  assert.equal(store.get(old.id), null);
  assert.ok(store.get(fresh.id));
});

function fakeDaemon(ready = true) {
  const acquired: (string | null)[] = [];
  return {
    acquired,
    ready,
    ensure() {},
    async acquire(host: string | null) {
      acquired.push(host);
      return () => {};
    }
  };
}

async function listen(over: Partial<Parameters<typeof createService>[0]> = {}) {
  const repo = gitRepo({
    Dockerfile: 'FROM alpine AS a\nRUN x\nFROM alpine AS b\nCOPY --from=a /x /x\n'
  });
  const store = new WorkspaceStore(tmp());
  const runs: { stage: number; deps: Record<string, string>; plainHttp: boolean }[] = [];
  const runner: StageRunner = {
    async run({ spec, plainHttp, onLog, signal }) {
      runs.push({ stage: spec.stage, deps: spec.deps, plainHttp });
      onLog(`log ${spec.stage}`);
      if (spec.stage === 9) throw new StageFailure('exit 2');
      if (spec.stage === 8)
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        );
      return { digest: 'sha256:abc' };
    }
  };
  const daemon = fakeDaemon();
  const server = createService({
    token: 'secret',
    workspaces: store,
    daemon: daemon as any,
    runner,
    concurrency: 2,
    hashContext,
    ...over
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  after(() => server.close());
  return { url, repo, runs, daemon, store };
}

const call = (url: string, path: string, init: RequestInit = {}, token = 'secret') =>
  fetch(`${url}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...init.headers
    }
  });

test('healthz needs no token and reports the daemon, while every other route needs the token', async () => {
  const { url } = await listen();
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  const down = await listen({ daemon: fakeDaemon(false) as any });
  assert.equal((await fetch(`${down.url}/healthz`)).status, 503);
  assert.equal((await call(url, '/sessions', { method: 'POST', body: '{}' }, 'wrong')).status, 401);
  assert.equal((await fetch(`${url}/sessions`, { method: 'POST', body: '{}' })).status, 401);
});

test('the full contract through the real HttpBackend: prepare, hash, stage stream, release', async () => {
  const { url, repo, runs, daemon } = await listen();
  const backend = new HttpBackend(url, 'secret');
  const signal = new AbortController().signal;
  await backend.health(signal);
  const prepared = await backend.prepare(prepareBody(repo) as any, signal);
  assert.match(prepared.dockerfile, /^FROM alpine AS a/);
  const hash = await backend.hashContext(prepared.session, ['Dockerfile'], signal);
  assert.match(hash, /^[0-9a-f]{64}$/);
  const lines: string[] = [];
  const stage = {
    stage: 1,
    label: 'b',
    key: 'k',
    cacheRepo: 'orchard/custom-builder-cache',
    cacheTag: 's-k',
    deps: { '0': 's-a' },
    platform: null,
    timeoutMs: 1000,
    registry: { host: 'x', plainHttp: true, username: 'u', password: 'p' }
  };
  const result = await backend.buildStage(prepared.session, stage, signal, (l) => lines.push(l));
  assert.deepEqual(lines, ['log 1']);
  assert.equal(result.digest, 'sha256:abc');
  assert.deepEqual(runs, [{ stage: 1, deps: { '0': 's-a' }, plainHttp: true }]);
  assert.deepEqual(daemon.acquired, ['reg:5000']);
  await assert.rejects(
    backend.buildStage(prepared.session, { ...stage, stage: 9 }, signal, () => {}),
    (e) => !(e instanceof TransientStageError) && /exit 2/.test((e as Error).message)
  );
  await backend.release(prepared.session);
  const gone = await call(url, `/sessions/${prepared.session}/hash`, {
    method: 'POST',
    body: JSON.stringify({ paths: [] })
  });
  assert.equal(gone.status, 404);
});

test('stage input is validated: repo names, tags, deps and platform cannot smuggle arguments', async () => {
  const { url, repo } = await listen();
  const prepared = (await (
    await call(url, '/sessions', { method: 'POST', body: JSON.stringify(prepareBody(repo)) })
  ).json()) as { session: string };
  const post = (body: Record<string, unknown>) =>
    call(url, `/sessions/${prepared.session}/stages`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
  const ok = { stage: 0, cacheRepo: 'orchard/cache', cacheTag: 's-1', deps: {}, platform: null };
  assert.equal((await post({ ...ok, cacheRepo: 'Bad Repo' })).status, 400);
  assert.equal((await post({ ...ok, cacheTag: 'a,push=false' })).status, 400);
  assert.equal((await post({ ...ok, deps: { x: 's-1' } })).status, 400);
  assert.equal((await post({ ...ok, platform: 'linux/arm64,x=y' })).status, 400);
  assert.equal((await post({ ...ok, stage: -1 })).status, 400);
  assert.equal((await post(ok)).status, 200);
  assert.equal(
    (await call(url, '/sessions', { method: 'POST', body: '{"source":{"kind":"x"}}' })).status,
    400
  );
});

test('a client that disconnects mid-stage aborts the build', async () => {
  const { url, repo } = await listen();
  const prepared = (await (
    await call(url, '/sessions', { method: 'POST', body: JSON.stringify(prepareBody(repo)) })
  ).json()) as { session: string };
  const controller = new AbortController();
  const request = call(url, `/sessions/${prepared.session}/stages`, {
    method: 'POST',
    body: JSON.stringify({ stage: 8, cacheRepo: 'o/c', cacheTag: 's-1', deps: {}, platform: null }),
    signal: controller.signal
  });
  const response = await request;
  const reader = response.body!.getReader();
  await reader.read();
  controller.abort();
  await assert.rejects(reader.read());
});

test('the daemon manager restarts for a new plain-http registry only when idle, and shares one start', async () => {
  const starts: string[][] = [];
  let stops = 0;
  const start = async (hosts: string[]): Promise<RunningDaemon> => {
    starts.push([...hosts]);
    return {
      stop: async () => {
        stops++;
      },
      onExit: () => {}
    };
  };
  const daemon = new BuildkitDaemon(start);
  const releaseA = await daemon.acquire('reg:5000');
  assert.deepEqual(starts, [['reg:5000']]);
  const second = daemon.acquire('reg:5000');
  const releaseB = await second;
  assert.equal(starts.length, 1);
  let restarted = false;
  const other = daemon.acquire('other:80').then((r) => {
    restarted = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(restarted, false);
  releaseA();
  releaseB();
  const releaseC = await other;
  assert.deepEqual(starts[1], ['reg:5000', 'other:80']);
  assert.equal(stops, 1);
  releaseC();
  assert.match(buildkitConfig(['reg:5000']), /\[registry\."reg:5000"\]\n {2}http = true/);
});

test('a daemon that exits is reported not ready and is started again on demand', async () => {
  let exit: () => void = () => {};
  let starts = 0;
  const daemon = new BuildkitDaemon(async () => {
    starts++;
    return { stop: async () => {}, onExit: (l) => (exit = l) };
  });
  const release = await daemon.acquire(null);
  release();
  assert.equal(daemon.ready, true);
  exit();
  assert.equal(daemon.ready, false);
  (await daemon.acquire(null))();
  assert.equal(starts, 2);
});

test('the buildctl invocation pushes the stage image, passes args and routes secrets through the environment', () => {
  const { args, env } = buildctlInvocation({
    runtimeDir: '/run',
    contextDir: '/ctx',
    dockerfileDir: '/stage',
    dockerConfigDir: '/docker',
    metadataFile: '/meta.json',
    spec: {
      stage: 1,
      label: 'b',
      cacheRepo: 'orchard/cache',
      cacheTag: 's-k',
      deps: {},
      platform: 'linux/arm64',
      timeoutMs: 1,
      registryHost: 'reg:5000'
    },
    plainHttp: true,
    envVars: { A: '1', TOKEN: 'hunter2' },
    secretKeys: ['TOKEN']
  });
  const joined = args.join(' ');
  assert.match(joined, /--addr unix:\/\/\/run\/buildkit\/buildkitd.sock build/);
  assert.match(joined, /--opt platform=linux\/arm64/);
  assert.match(joined, /--opt build-arg:A=1/);
  assert.ok(args.includes('id=TOKEN,env=ORCHARD_SECRET_0'));
  assert.equal(env.ORCHARD_SECRET_0, 'hunter2');
  assert.ok(!joined.includes('hunter2'));
  assert.ok(args.includes('build-arg:TOKEN=$ORCHARD_SECRET_0'));
  assert.ok(
    args.includes('type=image,name=reg:5000/orchard/cache:s-k,push=true,registry.insecure=true')
  );
  assert.equal(env.DOCKER_CONFIG, '/docker');
});

test('the shell wrapper expands only secret references and neutralises everything else', () => {
  const script = shellScript(
    [
      'build',
      "name=it's $HOME `id`",
      'build-arg:TOKEN=$ORCHARD_SECRET_0',
      'x=a"b$ORCHARD_SECRET_1c'
    ],
    [2]
  );
  assert.ok(script.startsWith('exec buildctl '));
  const out = execFileSync('sh', ['-c', script.replace('exec buildctl', 'exec printf "%s|"')], {
    env: { PATH: process.env.PATH ?? '', ORCHARD_SECRET_0: 'p"w d$x', ORCHARD_SECRET_1: 'S' }
  }).toString();
  assert.equal(out, 'build|name=it\'s $HOME `id`|build-arg:TOKEN=p"w d$x|x=a"b$ORCHARD_SECRET_1c|');
});

test('an ordinary ARG value cannot expand a secret reference', () => {
  const { args, env, secretArgIndexes } = buildctlInvocation({
    runtimeDir: '/run',
    contextDir: '/ctx',
    dockerfileDir: '/stage',
    dockerConfigDir: '/docker',
    metadataFile: '/meta.json',
    spec: {
      stage: 1,
      label: 'b',
      cacheRepo: 'orchard/cache',
      cacheTag: 's-k',
      deps: {},
      platform: null,
      timeoutMs: 1,
      registryHost: 'reg:5000'
    },
    plainHttp: false,
    envVars: { PUBLIC: '$ORCHARD_SECRET_0', TOKEN: 'hunter2' },
    secretKeys: ['TOKEN']
  });
  const script = shellScript(args, secretArgIndexes).replace('exec buildctl', 'exec printf "%s|"');
  const out = execFileSync('sh', ['-c', script], {
    env: { PATH: process.env.PATH ?? '', ...env }
  }).toString();
  assert.ok(out.includes('build-arg:PUBLIC=$ORCHARD_SECRET_0|'));
  assert.ok(out.includes('build-arg:TOKEN=hunter2|'));
  assert.ok(!out.includes('build-arg:PUBLIC=hunter2|'));
});
