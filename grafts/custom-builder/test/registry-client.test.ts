import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RegistryClient } from '../server/src/registry-client';

type Call = { method: string; url: string; auth: string };

function client(handler: (call: Call, init: RequestInit) => Response) {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL, init: RequestInit = {}) => {
    const call = {
      method: init.method ?? 'GET',
      url: String(url),
      auth: String((init.headers as Record<string, string>)?.Authorization ?? '')
    };
    calls.push(call);
    return handler(call, init);
  }) as typeof fetch;
  return {
    calls,
    registry: new RegistryClient(
      { host: 'reg:5000', plainHttp: true, username: 'u', password: 'p' },
      fetcher
    )
  };
}

const manifest = (layers: { digest: string; size: number }[]) =>
  JSON.stringify({
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { digest: 'sha256:cfg', size: 10 },
    layers
  });

test('a bearer challenge is answered with a token request and the call is retried with it', async () => {
  const { calls, registry } = client((call) => {
    if (call.url.startsWith('http://auth/token')) return Response.json({ token: 'T' });
    if (call.auth === 'Bearer T')
      return new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:d' } });
    return new Response(null, {
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="http://auth/token",service="reg"' }
    });
  });
  const info = await registry.headManifest('orchard/x', 'tag');
  assert.equal(info?.digest, 'sha256:d');
  assert.equal(calls.length, 3);
  assert.match(calls[1].url, /scope=repository%3Aorchard%2Fx%3Apull%2Cpush%2Cdelete/);
  assert.match(calls[1].auth, /^Basic /);
});

test('a missing manifest is null, other failures throw', async () => {
  const missing = client(() => new Response(null, { status: 404 }));
  assert.equal(await missing.registry.headManifest('r', 't'), null);
  const broken = client(() => new Response(null, { status: 500 }));
  await assert.rejects(broken.registry.headManifest('r', 't'), /500/);
});

test('copying an image mounts layers across repos, uploads on refusal and then puts the manifest', async () => {
  const body = manifest([
    { digest: 'sha256:l1', size: 5 },
    { digest: 'sha256:l2', size: 7 }
  ]);
  const { calls, registry } = client((call) => {
    const { method, url } = call;
    if (method === 'GET' && url.includes('/from/manifests/')) {
      return new Response(body, {
        headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' }
      });
    }
    if (method === 'HEAD' && url.includes('/to/blobs/'))
      return new Response(null, { status: url.includes('cfg') ? 200 : 404 });
    if (
      (method === 'POST' && url.includes('digest=sha256%3Al1')) ||
      (method === 'POST' && url.includes('mount=sha256%3Al1'))
    ) {
      return new Response(null, { status: 201 });
    }
    if (method === 'POST')
      return new Response(null, { status: 202, headers: { location: '/v2/to/blobs/uploads/u1' } });
    if (method === 'GET' && url.includes('/from/blobs/'))
      return new Response(new Uint8Array([1, 2, 3]));
    if (method === 'PUT') return new Response(null, { status: 201 });
    return new Response(null, { status: 500 });
  });
  await registry.copyImage('from', 'src', 'to', 'dst');
  const puts = calls.filter((c) => c.method === 'PUT');
  assert.equal(puts.length, 2);
  assert.match(puts[0].url, /uploads\/u1\?digest=sha256%3Al2/);
  assert.match(puts[1].url, /\/v2\/to\/manifests\/dst$/);
  assert.ok(!calls.some((c) => c.url.includes('cfg') && c.method !== 'HEAD'));
});

test('image size sums the manifest, config and layers', async () => {
  const body = manifest([
    { digest: 'sha256:l1', size: 5 },
    { digest: 'sha256:l2', size: 7 }
  ]);
  const { registry } = client(
    () =>
      new Response(body, {
        headers: {
          'content-type': 'application/vnd.oci.image.manifest.v1+json',
          'docker-content-digest': 'sha256:m'
        }
      })
  );
  const info = await registry.imageSize('r', 't');
  assert.equal(info.digest, 'sha256:m');
  assert.equal(info.size, Buffer.byteLength(body) + 10 + 5 + 7);
});

test('B3: every registry call forwards the caller signal to fetch', async () => {
  const signals: (AbortSignal | undefined | null)[] = [];
  const registry = new RegistryClient(
    { host: 'reg', plainHttp: true, username: 'u', password: 'p' },
    (async (_url: string, init: RequestInit = {}) => {
      signals.push(init.signal);
      return new Response(null, { status: 404 });
    }) as any
  );
  const controller = new AbortController();
  await registry.headManifest('r', 't', controller.signal);
  await registry.deleteManifest('r', 'sha256:x', controller.signal);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((s) => s === controller.signal));
});

test('B3: an aborted signal stops a copy before it touches the registry again', async () => {
  const controller = new AbortController();
  let calls = 0;
  const registry = new RegistryClient(
    { host: 'reg', plainHttp: true, username: 'u', password: 'p' },
    (async (_url: string, init: RequestInit = {}) => {
      calls++;
      if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      controller.abort();
      return new Response(
        JSON.stringify({
          config: { digest: 'sha256:c', size: 1 },
          layers: [{ digest: 'sha256:l', size: 1 }]
        }),
        { headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' } }
      );
    }) as any
  );
  await assert.rejects(registry.copyImage('a', 'x', 'b', 'y', controller.signal), /abort/i);
  assert.equal(calls, 2);
});

test('the blob fallback streams the layer body instead of buffering it', async () => {
  const body = JSON.stringify({ config: { digest: 'sha256:cfg', size: 3 }, layers: [] });
  let streamed: unknown;
  const registry = new RegistryClient(
    { host: 'reg', plainHttp: true, username: 'u', password: 'p' },
    (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.includes('/manifests/')) {
        return new Response(body, {
          headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' }
        });
      }
      if (method === 'HEAD') return new Response(null, { status: 404 });
      if (method === 'POST') {
        return new Response(null, { status: 202, headers: { location: '/v2/b/blobs/uploads/u' } });
      }
      if (method === 'GET') {
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-length': '3' } });
      }
      if (url.includes('/blobs/uploads/')) streamed = init.body;
      return new Response(null, { status: 201 });
    }) as any
  );
  await registry.copyImage('a', 'x', 'b', 'y');
  assert.ok(streamed instanceof ReadableStream);
});
