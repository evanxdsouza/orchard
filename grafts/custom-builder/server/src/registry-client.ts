export interface RegistryConnection {
  host: string;
  plainHttp: boolean;
  username: string;
  password: string;
}

export interface ManifestInfo {
  digest: string;
  size: number;
  mediaType: string;
}

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json'
].join(', ');

const INDEX_TYPES = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json'
]);

type Descriptor = { digest: string; size: number; mediaType?: string };

type ManifestBody = {
  mediaType?: string;
  config?: Descriptor;
  layers?: Descriptor[];
  manifests?: Descriptor[];
};

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'RegistryError';
  }
}

export class RegistryClient {
  private readonly tokens = new Map<string, string>();
  private readonly base: string;

  constructor(
    private readonly connection: RegistryConnection,
    private readonly fetcher: typeof fetch = fetch
  ) {
    this.base = `${connection.plainHttp ? 'http' : 'https'}://${connection.host}`;
  }

  private basic(): string {
    return `Basic ${Buffer.from(`${this.connection.username}:${this.connection.password}`).toString('base64')}`;
  }

  private async token(
    challenge: string,
    scope: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
    if (!realm) return null;
    const service = /service="([^"]+)"/.exec(challenge)?.[1];
    const url = new URL(realm);
    if (service) url.searchParams.set('service', service);
    url.searchParams.set('scope', scope);
    const response = await this.fetcher(url, { headers: { Authorization: this.basic() }, signal });
    if (!response.ok) return null;
    const body = (await response.json()) as { token?: string; access_token?: string };
    return body.token ?? body.access_token ?? null;
  }

  async request(
    method: string,
    repo: string,
    path: string,
    init: {
      headers?: Record<string, string>;
      body?: BodyInit;
      absolute?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<Response> {
    const scope = `repository:${repo}:pull,push,delete`;
    const url = init.absolute ? path : `${this.base}/v2/${repo}/${path}`;
    const streamed =
      typeof init.body === 'object' && init.body !== null && 'getReader' in init.body;
    const send = (authorization: string) =>
      this.fetcher(url, {
        method,
        headers: { ...init.headers, Authorization: authorization },
        body: init.body,
        redirect: 'follow',
        signal: init.signal,
        ...(streamed ? { duplex: 'half' } : {})
      } as RequestInit);
    const cached = this.tokens.get(scope);
    let response = await send(cached ? `Bearer ${cached}` : this.basic());
    if (response.status !== 401 || streamed) return response;
    const challenge = response.headers.get('www-authenticate') ?? '';
    if (!/^bearer/i.test(challenge)) return response;
    const token = await this.token(challenge, scope, init.signal);
    if (!token) return response;
    this.tokens.set(scope, token);
    response = await send(`Bearer ${token}`);
    return response;
  }

  async headManifest(
    repo: string,
    ref: string,
    signal?: AbortSignal
  ): Promise<ManifestInfo | null> {
    const response = await this.request('HEAD', repo, `manifests/${encodeURIComponent(ref)}`, {
      headers: { Accept: MANIFEST_ACCEPT },
      signal
    });
    if (response.status === 404) return null;
    if (!response.ok)
      throw new RegistryError(`HEAD ${repo}:${ref} -> ${response.status}`, response.status);
    const digest = response.headers.get('docker-content-digest');
    if (!digest) return null;
    return {
      digest,
      size: Number(response.headers.get('content-length') ?? 0),
      mediaType: response.headers.get('content-type') ?? ''
    };
  }

  async getManifest(
    repo: string,
    ref: string,
    signal?: AbortSignal
  ): Promise<{ body: Buffer; mediaType: string; digest: string }> {
    const response = await this.request('GET', repo, `manifests/${encodeURIComponent(ref)}`, {
      headers: { Accept: MANIFEST_ACCEPT },
      signal
    });
    if (!response.ok)
      throw new RegistryError(`GET ${repo}:${ref} -> ${response.status}`, response.status);
    return {
      body: Buffer.from(await response.arrayBuffer()),
      mediaType: (response.headers.get('content-type') ?? '').split(';')[0],
      digest: response.headers.get('docker-content-digest') ?? ''
    };
  }

  async putManifest(
    repo: string,
    ref: string,
    body: Buffer,
    mediaType: string,
    signal?: AbortSignal
  ): Promise<void> {
    const response = await this.request('PUT', repo, `manifests/${encodeURIComponent(ref)}`, {
      headers: { 'Content-Type': mediaType },
      body: new Uint8Array(body),
      signal
    });
    if (!response.ok)
      throw new RegistryError(`PUT ${repo}:${ref} -> ${response.status}`, response.status);
  }

  async deleteManifest(repo: string, digest: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.request('DELETE', repo, `manifests/${digest}`, { signal });
    if (response.status === 404) return true;
    if (!response.ok)
      throw new RegistryError(`DELETE ${repo}@${digest} -> ${response.status}`, response.status);
    return true;
  }

  private async blobExists(repo: string, digest: string, signal?: AbortSignal): Promise<boolean> {
    const response = await this.request('HEAD', repo, `blobs/${digest}`, { signal });
    return response.ok;
  }

  private async copyBlob(
    from: string,
    to: string,
    digest: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (await this.blobExists(to, digest, signal)) return;
    const mount = await this.request(
      'POST',
      to,
      `blobs/uploads/?mount=${encodeURIComponent(digest)}&from=${encodeURIComponent(from)}`,
      { signal }
    );
    if (mount.status === 201) return;
    if (mount.status !== 202) {
      throw new RegistryError(`mount ${digest} into ${to} -> ${mount.status}`, mount.status);
    }
    const source = await this.request('GET', from, `blobs/${digest}`, { signal });
    if (!source.ok || !source.body) {
      throw new RegistryError(`GET blob ${digest} -> ${source.status}`, source.status);
    }
    const length = source.headers.get('content-length');
    const location = mount.headers.get('location');
    if (!location) throw new RegistryError(`upload for ${digest} returned no location`, 502);
    const target = new URL(location, this.base);
    target.searchParams.set('digest', digest);
    const put = await this.request('PUT', to, target.toString(), {
      absolute: true,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(length ? { 'Content-Length': length } : {})
      },
      body: source.body,
      signal
    });
    if (!put.ok) throw new RegistryError(`PUT blob ${digest} -> ${put.status}`, put.status);
  }

  async copyImage(
    from: string,
    fromRef: string,
    to: string,
    toRef: string,
    signal?: AbortSignal
  ): Promise<void> {
    const manifest = await this.getManifest(from, fromRef, signal);
    await this.copyManifestContents(from, to, manifest.body, manifest.mediaType, signal);
    await this.putManifest(to, toRef, manifest.body, manifest.mediaType, signal);
  }

  private async copyManifestContents(
    from: string,
    to: string,
    body: Buffer,
    mediaType: string,
    signal?: AbortSignal
  ): Promise<void> {
    const parsed = JSON.parse(body.toString('utf8')) as ManifestBody;
    if (INDEX_TYPES.has(parsed.mediaType ?? mediaType) || parsed.manifests) {
      for (const child of parsed.manifests ?? []) {
        const childManifest = await this.getManifest(from, child.digest, signal);
        await this.copyManifestContents(
          from,
          to,
          childManifest.body,
          childManifest.mediaType,
          signal
        );
        await this.putManifest(
          to,
          child.digest,
          childManifest.body,
          childManifest.mediaType,
          signal
        );
      }
      return;
    }
    const blobs = [...(parsed.config ? [parsed.config] : []), ...(parsed.layers ?? [])];
    for (const blob of blobs) await this.copyBlob(from, to, blob.digest, signal);
  }

  async imageSize(
    repo: string,
    ref: string,
    signal?: AbortSignal
  ): Promise<{ digest: string; size: number }> {
    const manifest = await this.getManifest(repo, ref, signal);
    return {
      digest: manifest.digest,
      size: await this.sizeOf(repo, manifest.body, manifest.mediaType, signal)
    };
  }

  private async sizeOf(
    repo: string,
    body: Buffer,
    mediaType: string,
    signal?: AbortSignal
  ): Promise<number> {
    const parsed = JSON.parse(body.toString('utf8')) as ManifestBody;
    let total = body.length;
    if (INDEX_TYPES.has(parsed.mediaType ?? mediaType) || parsed.manifests) {
      for (const child of parsed.manifests ?? []) {
        const childManifest = await this.getManifest(repo, child.digest, signal);
        total += await this.sizeOf(repo, childManifest.body, childManifest.mediaType, signal);
      }
      return total;
    }
    total += parsed.config?.size ?? 0;
    for (const layer of parsed.layers ?? []) total += layer.size;
    return total;
  }
}
