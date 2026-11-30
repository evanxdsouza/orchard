import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Semaphore } from '../../server/src/scheduler';
import type { BuildkitDaemon } from './daemon';
import { SessionError, type PrepareInput, type WorkspaceStore } from './workspace';
import type { StageRunner, StageSpec } from './stage';

export interface ServiceDeps {
  token: string;
  workspaces: Pick<WorkspaceStore, 'create' | 'get' | 'release'>;
  daemon: Pick<BuildkitDaemon, 'acquire' | 'ensure' | 'ready'>;
  runner: StageRunner;
  concurrency: number;
  hashContext: (contextDir: string, paths: string[]) => Promise<string>;
}

const MAX_BODY = 1_000_000;
const MAX_STAGE_MS = 3_600_000;
const REPO = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
  throw new HttpError(400, 'expected a JSON object');
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

function validatePrepare(body: Record<string, any>): PrepareInput {
  const source = body.source;
  const ok =
    source &&
    ((source.kind === 'git' &&
      typeof source.cloneUrl === 'string' &&
      typeof source.branch === 'string') ||
      (source.kind === 'context' && typeof source.contextUrl === 'string'));
  if (!ok) throw new HttpError(400, 'invalid source');
  const config = body.config;
  if (!config || typeof config.dockerfilePath !== 'string') {
    throw new HttpError(400, 'invalid config');
  }
  const registry = body.registry;
  if (!registry || typeof registry.host !== 'string') throw new HttpError(400, 'invalid registry');
  if (
    !Array.isArray(body.injectArgs) ||
    body.injectArgs.some((k: unknown) => typeof k !== 'string')
  ) {
    throw new HttpError(400, 'invalid injectArgs');
  }
  return body as unknown as PrepareInput;
}

function validateStage(body: Record<string, any>): StageSpec & { stage: number } {
  if (!Number.isInteger(body.stage) || body.stage < 0) throw new HttpError(400, 'invalid stage');
  if (typeof body.cacheRepo !== 'string' || !REPO.test(body.cacheRepo)) {
    throw new HttpError(400, 'invalid cacheRepo');
  }
  if (typeof body.cacheTag !== 'string' || !TAG.test(body.cacheTag)) {
    throw new HttpError(400, 'invalid cacheTag');
  }
  const deps: Record<string, string> = {};
  for (const [index, tag] of Object.entries(body.deps ?? {})) {
    if (!/^\d+$/.test(index) || typeof tag !== 'string' || !TAG.test(tag)) {
      throw new HttpError(400, 'invalid deps');
    }
    deps[index] = tag;
  }
  const platform = body.platform == null ? null : String(body.platform);
  if (platform !== null && !/^[a-z0-9]+\/[a-z0-9]+(\/[a-z0-9]+)?$/.test(platform)) {
    throw new HttpError(400, 'invalid platform');
  }
  const timeoutMs = Math.min(Number(body.timeoutMs) || MAX_STAGE_MS, MAX_STAGE_MS);
  return {
    stage: body.stage,
    label: String(body.label ?? body.stage),
    cacheRepo: body.cacheRepo,
    cacheTag: body.cacheTag,
    deps,
    platform,
    timeoutMs,
    registryHost: ''
  };
}

export function createService(deps: ServiceDeps): Server {
  const gate = new Semaphore(deps.concurrency);

  const stages = async (req: IncomingMessage, res: ServerResponse, id: string) => {
    const session = deps.workspaces.get(id);
    if (!session) throw new HttpError(404, 'unknown session');
    const spec = validateStage(await readJson(req));
    spec.registryHost = session.registry.host;
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    const emit = (event: unknown) => {
      if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
    };
    let result:
      | { t: 'result'; ok: true; digest: string | null }
      | { t: 'result'; ok: false; error: string };
    try {
      result = await gate.run(async () => {
        if (abort.signal.aborted) throw new Error('canceled');
        const release = await deps.daemon.acquire(
          session.registry.plainHttp ? session.registry.host : null
        );
        try {
          const { digest } = await deps.runner.run({
            session,
            spec,
            plainHttp: session.registry.plainHttp,
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(spec.timeoutMs)]),
            onLog: (line) => emit({ t: 'log', data: line })
          });
          return { t: 'result' as const, ok: true as const, digest };
        } finally {
          release();
        }
      });
    } catch (error) {
      result = { t: 'result', ok: false, error: (error as Error).message || 'stage failed' };
    }
    emit(result);
    res.end();
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://service');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (method === 'GET' && path === '/healthz') {
      deps.daemon.ensure();
      return send(res, deps.daemon.ready ? 200 : 503, { ok: deps.daemon.ready });
    }
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    if (!sameToken(auth, deps.token)) throw new HttpError(401, 'unauthorized');

    if (method === 'POST' && path === '/sessions') {
      const abort = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) abort.abort();
      });
      const input = validatePrepare(await readJson(req));
      const session = await deps.workspaces.create(input, abort.signal);
      return send(res, 200, { session: session.id, dockerfile: session.dockerfile });
    }
    const match = /^\/sessions\/([0-9a-f-]{36})(?:\/(hash|stages))?$/.exec(path);
    if (!match) throw new HttpError(404, 'not found');
    const [, id, action] = match;
    if (method === 'DELETE' && !action) {
      await deps.workspaces.release(id);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'hash') {
      const session = deps.workspaces.get(id);
      if (!session) throw new HttpError(404, 'unknown session');
      const body = await readJson(req);
      if (!Array.isArray(body.paths) || body.paths.some((p: unknown) => typeof p !== 'string')) {
        throw new HttpError(400, 'invalid paths');
      }
      return send(res, 200, { hash: await deps.hashContext(session.contextDir, body.paths) });
    }
    if (method === 'POST' && action === 'stages') return stages(req, res, id);
    throw new HttpError(404, 'not found');
  };

  return createServer((req, res) => {
    route(req, res).catch((error) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      if (error instanceof SessionError) return send(res, error.status, { error: error.message });
      console.error(`[custom-builder-service] ${(error as Error).stack ?? error}`);
      send(res, 500, { error: 'internal error' });
    });
  });
}
