export class BackendUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackendUnavailableError';
  }
}

export class TransientStageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientStageError';
  }
}

export interface RegistryAccess {
  host: string;
  plainHttp: boolean;
  username: string;
  password: string;
}

export interface PrepareRequest {
  buildId: string;
  source: unknown;
  config: unknown;
  registry: RegistryAccess;
  pullAuths: unknown;
  injectArgs: string[];
}

export interface Prepared {
  session: string;
  dockerfile: string;
}

export interface StageRequest {
  stage: number;
  label: string;
  key: string;
  cacheRepo: string;
  cacheTag: string;
  deps: Record<string, string>;
  platform: string | null;
  timeoutMs: number;
  registry: RegistryAccess;
}

export interface StageResult {
  digest: string | null;
}

export interface BuilderBackend {
  health(signal: AbortSignal): Promise<void>;
  prepare(request: PrepareRequest, signal: AbortSignal): Promise<Prepared>;
  hashContext(session: string, paths: string[], signal: AbortSignal): Promise<string>;
  buildStage(
    session: string,
    request: StageRequest,
    signal: AbortSignal,
    onLog: (line: string) => void
  ): Promise<StageResult>;
  release(session: string): Promise<void>;
}

type StageEvent =
  | { t: 'log'; data: string }
  | { t: 'result'; ok: true; digest?: string }
  | { t: 'result'; ok: false; error?: string };

const UNAVAILABLE_STATUS = new Set([502, 503, 504]);

export class HttpBackend implements BuilderBackend {
  private readonly base: string;

  constructor(
    endpoint: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch
  ) {
    this.base = endpoint.replace(/\/+$/, '');
  }

  private async call(
    path: string,
    init: { method?: string; body?: unknown },
    signal: AbortSignal,
    onNetworkError: (message: string) => Error
  ): Promise<Response> {
    try {
      return await this.fetcher(`${this.base}${path}`, {
        method: init.method ?? 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {})
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw onNetworkError(`builder service unreachable: ${(error as Error).message}`);
    }
  }

  private async failure(
    response: Response,
    unavailable: (message: string) => Error
  ): Promise<Error> {
    const detail = (await response.text().catch(() => '')).slice(0, 500);
    const message = `builder service answered ${response.status}${detail ? `: ${detail}` : ''}`;
    if (
      UNAVAILABLE_STATUS.has(response.status) ||
      response.status === 401 ||
      response.status === 403
    ) {
      return unavailable(message);
    }
    return new Error(message);
  }

  async health(signal: AbortSignal): Promise<void> {
    const response = await this.call(
      '/healthz',
      { method: 'GET' },
      AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      (m) => new BackendUnavailableError(m)
    ).catch((error) => {
      if (error instanceof BackendUnavailableError) throw error;
      if (signal.aborted) throw error;
      throw new BackendUnavailableError('builder service health check timed out');
    });
    if (!response.ok) {
      throw new BackendUnavailableError(`builder service health check answered ${response.status}`);
    }
  }

  async prepare(request: PrepareRequest, signal: AbortSignal): Promise<Prepared> {
    const response = await this.call(
      '/sessions',
      { body: request },
      signal,
      (m) => new BackendUnavailableError(m)
    );
    if (!response.ok) throw await this.failure(response, (m) => new BackendUnavailableError(m));
    const body = (await response.json()) as Partial<Prepared>;
    if (!body.session || typeof body.dockerfile !== 'string') {
      throw new Error('builder service returned an invalid session');
    }
    return { session: body.session, dockerfile: body.dockerfile };
  }

  async hashContext(session: string, paths: string[], signal: AbortSignal): Promise<string> {
    const response = await this.call(
      `/sessions/${encodeURIComponent(session)}/hash`,
      { body: { paths } },
      signal,
      (m) => new TransientStageError(m)
    );
    if (!response.ok) throw await this.failure(response, (m) => new TransientStageError(m));
    const body = (await response.json()) as { hash?: string };
    if (!body.hash) throw new Error('builder service returned no context hash');
    return body.hash;
  }

  async buildStage(
    session: string,
    request: StageRequest,
    signal: AbortSignal,
    onLog: (line: string) => void
  ): Promise<StageResult> {
    const response = await this.call(
      `/sessions/${encodeURIComponent(session)}/stages`,
      { body: request },
      signal,
      (m) => new TransientStageError(m)
    );
    if (!response.ok) throw await this.failure(response, (m) => new TransientStageError(m));
    if (!response.body) throw new TransientStageError('builder service sent no stream');

    const decoder = new TextDecoder();
    let pending = '';
    let result: StageEvent | null = null;
    const handle = (line: string) => {
      if (!line.trim()) return;
      let event: StageEvent;
      try {
        event = JSON.parse(line) as StageEvent;
      } catch {
        return;
      }
      if (event.t === 'log') {
        for (const text of event.data.split('\n')) if (text) onLog(text);
      } else if (event.t === 'result') {
        result = event;
      }
    };
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        pending += decoder.decode(chunk, { stream: true });
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
          handle(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          newline = pending.indexOf('\n');
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      throw new TransientStageError(`builder stream broke: ${(error as Error).message}`);
    }
    handle(pending);
    const final = result as StageEvent | null;
    if (!final || final.t !== 'result') {
      throw new TransientStageError('builder stream closed without a result');
    }
    if (!final.ok) throw new Error(final.error || 'stage failed');
    return { digest: final.digest ?? null };
  }

  async release(session: string): Promise<void> {
    await this.call(
      `/sessions/${encodeURIComponent(session)}`,
      { method: 'DELETE' },
      AbortSignal.timeout(5000),
      (m) => new Error(m)
    ).catch(() => {});
  }
}
