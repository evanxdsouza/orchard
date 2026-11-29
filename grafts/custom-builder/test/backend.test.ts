import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BackendUnavailableError, HttpBackend, TransientStageError } from '../server/src/backend';

const ndjson = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
const request = {
  stage: 0,
  label: 'a',
  key: 'k',
  cacheRepo: 'r',
  cacheTag: 't',
  deps: {},
  platform: null,
  timeoutMs: 1000,
  registry: { host: 'h', plainHttp: true, username: 'u', password: 'p' }
};
const signal = new AbortController().signal;

test('a refused connection or a 503 is unavailability; a 400 is a plain error', async () => {
  const refused = new HttpBackend('http://b', 't', (async () => {
    throw new Error('ECONNREFUSED');
  }) as any);
  await assert.rejects(refused.health(signal), BackendUnavailableError);
  await assert.rejects(refused.prepare({} as any, signal), BackendUnavailableError);
  const unavailable = new HttpBackend(
    'http://b',
    't',
    (async () => new Response('down', { status: 503 })) as any
  );
  await assert.rejects(unavailable.prepare({} as any, signal), BackendUnavailableError);
  const bad = new HttpBackend(
    'http://b',
    't',
    (async () => new Response('nope', { status: 400 })) as any
  );
  await assert.rejects(
    bad.prepare({} as any, signal),
    (e) => !(e instanceof BackendUnavailableError) && /400/.test((e as Error).message)
  );
});

test('requests carry the bearer token', async () => {
  let seen = '';
  const backend = new HttpBackend('http://b/', 'secret', (async (_u: string, init: RequestInit) => {
    seen = String((init.headers as Record<string, string>).authorization);
    return Response.json({ session: 's', dockerfile: 'FROM x' });
  }) as any);
  await backend.prepare({} as any, signal);
  assert.equal(seen, 'Bearer secret');
});

test('stage logs stream through and the result event decides the outcome', async () => {
  const lines: string[] = [];
  const ok = new HttpBackend(
    'http://b',
    '',
    (async () =>
      new Response(
        ndjson([
          { t: 'log', data: 'one\ntwo' },
          { t: 'result', ok: true, digest: 'sha256:x' }
        ])
      )) as any
  );
  const result = await ok.buildStage('s', request, signal, (l) => lines.push(l));
  assert.deepEqual(lines, ['one', 'two']);
  assert.equal(result.digest, 'sha256:x');

  const failed = new HttpBackend(
    'http://b',
    '',
    (async () => new Response(ndjson([{ t: 'result', ok: false, error: 'exit 2' }]))) as any
  );
  await assert.rejects(
    failed.buildStage('s', request, signal, () => {}),
    (e) => !(e instanceof TransientStageError) && /exit 2/.test((e as Error).message)
  );
});

test('a stream that ends without a result is a transient failure', async () => {
  const cut = new HttpBackend(
    'http://b',
    '',
    (async () => new Response(ndjson([{ t: 'log', data: 'x' }]))) as any
  );
  await assert.rejects(
    cut.buildStage('s', request, signal, () => {}),
    TransientStageError
  );
});
