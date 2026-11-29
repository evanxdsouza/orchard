import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readlink, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { injectArgs } from './dockerfile-stages';

export interface PrepareInput {
  buildId: string;
  source:
    | { kind: 'git'; cloneUrl: string; branch: string }
    | { kind: 'context'; contextUrl: string };
  config: {
    dockerfilePath: string;
    buildFromRoot: boolean;
    envVars: Record<string, string>;
    secretEnvKeys: string[];
  };
  registry: { host: string; plainHttp: boolean; username: string; password: string };
  pullAuths: Record<string, { auth?: string; username?: string; password?: string }>;
  injectArgs: string[];
}

export interface Session {
  id: string;
  dir: string;
  contextDir: string;
  dockerfileName: string;
  dockerfile: string;
  envVars: Record<string, string>;
  secretEnvKeys: string[];
  registry: PrepareInput['registry'];
  dockerConfigDir: string;
  createdAt: number;
}

export class SessionError extends Error {
  constructor(
    message: string,
    readonly status = 422
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

const mask = (text: string): string => text.replace(/(:\/\/)[^@/\s]+@/g, '$1***@');

function run(
  command: string,
  args: string[],
  options: { cwd?: string; input?: ReadableStream<Uint8Array> | null; signal?: AbortSignal }
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' },
      stdio: [options.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      signal: options.signal
    });
    let output = '';
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolvePromise(output);
      else reject(new SessionError(mask(`${command} failed: ${output.trim().slice(-800)}`)));
    });
    if (options.input && child.stdin) {
      const reader = options.input.getReader();
      const pump = async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!child.stdin!.write(value)) {
            await new Promise((r) => child.stdin!.once('drain', r));
          }
        }
        child.stdin!.end();
      };
      pump().catch(() => child.kill());
    }
  });
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..');
}

export class WorkspaceStore {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly root: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {}

  get(id: string): Session | null {
    return this.sessions.get(id) ?? null;
  }

  async create(input: PrepareInput, signal?: AbortSignal): Promise<Session> {
    const id = randomUUID();
    const dir = join(this.root, id);
    const repoDir = join(dir, 'source');
    await mkdir(repoDir, { recursive: true });
    try {
      await this.fetchSource(input.source, repoDir, signal);
      const dockerfilePath = resolve(repoDir, input.config.dockerfilePath);
      if (!inside(repoDir, dockerfilePath))
        throw new SessionError('dockerfilePath escapes the repository');
      const contextDir = input.config.buildFromRoot ? repoDir : dirname(dockerfilePath);
      if (!inside(repoDir, contextDir))
        throw new SessionError('the build context escapes the repository');
      let original: string;
      try {
        original = await readFile(dockerfilePath, 'utf8');
      } catch {
        throw new SessionError(`Dockerfile not found at ${input.config.dockerfilePath}`);
      }
      const dockerfile = injectArgs(original, input.injectArgs);
      const dockerConfigDir = join(dir, 'docker');
      await mkdir(dockerConfigDir, { recursive: true });
      await writeFile(
        join(dockerConfigDir, 'config.json'),
        JSON.stringify({ auths: this.auths(input) })
      );
      const session: Session = {
        id,
        dir,
        contextDir,
        dockerfileName: basename(dockerfilePath),
        dockerfile,
        envVars: input.config.envVars ?? {},
        secretEnvKeys: input.config.secretEnvKeys ?? [],
        registry: input.registry,
        dockerConfigDir,
        createdAt: this.now()
      };
      this.sessions.set(id, session);
      return session;
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  private auths(input: PrepareInput): Record<string, { auth: string }> {
    const auths: Record<string, { auth: string }> = {};
    for (const [host, entry] of Object.entries(input.pullAuths ?? {})) {
      const auth =
        entry.auth ??
        (entry.username
          ? Buffer.from(`${entry.username}:${entry.password ?? ''}`).toString('base64')
          : null);
      if (auth) auths[host] = { auth };
    }
    auths[input.registry.host] = {
      auth: Buffer.from(`${input.registry.username}:${input.registry.password}`).toString('base64')
    };
    return auths;
  }

  private async fetchSource(
    source: PrepareInput['source'],
    target: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (source.kind === 'git') {
      if (source.branch.startsWith('-')) throw new SessionError('invalid branch name');
      await run(
        'git',
        [
          'clone',
          '--depth',
          '1',
          '--recurse-submodules',
          '--shallow-submodules',
          '--branch',
          source.branch,
          '--',
          source.cloneUrl,
          target
        ],
        { signal }
      );
      return;
    }
    const response = await this.fetcher(source.contextUrl, { signal });
    if (!response.ok || !response.body) {
      throw new SessionError(`could not fetch the build context: ${response.status}`);
    }
    await run('tar', ['-xzf', '-', '-C', target], { input: response.body, signal });
  }

  async release(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    await rm(session.dir, { recursive: true, force: true });
    return true;
  }

  async sweep(maxAgeMs: number): Promise<number> {
    const cutoff = this.now() - maxAgeMs;
    const stale = [...this.sessions.values()].filter((s) => s.createdAt < cutoff);
    for (const session of stale) await this.release(session.id);
    return stale.length;
  }
}

async function listFiles(root: string, dir: string, out: string[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git' && dir === root) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await listFiles(root, full, out);
    else out.push(relative(root, full).split(sep).join('/'));
  }
}

function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        source += '.*';
        i++;
      } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}(/.*)?$`);
}

function fileDigest(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolvePromise(hash.digest('hex')));
  });
}

export async function hashContext(contextDir: string, paths: string[]): Promise<string> {
  const root = resolve(contextDir);
  const files: string[] = [];
  await listFiles(root, root, files);
  files.sort();
  const selected = new Set<string>();
  const missing: string[] = [];
  for (const raw of paths) {
    const pattern = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    if (pattern.startsWith('/') || pattern.split('/').includes('..')) {
      throw new SessionError(`context path ${raw} escapes the build context`, 400);
    }
    if (pattern === '' || pattern === '.') {
      for (const file of files) selected.add(file);
      continue;
    }
    const matcher = globToRegExp(pattern);
    const hits = files.filter((file) => matcher.test(file));
    if (hits.length === 0) missing.push(pattern);
    for (const hit of hits) selected.add(hit);
  }
  const hash = createHash('sha256');
  for (const file of [...selected].sort()) {
    const full = join(root, file);
    const stat = await lstat(full);
    const content = stat.isSymbolicLink() ? `link:${await readlink(full)}` : await fileDigest(full);
    hash.update(`${file}\0${stat.mode & 0o111 ? 'x' : '-'}\0${content}\n`);
  }
  for (const pattern of missing.sort()) hash.update(`${pattern}\0missing\n`);
  return hash.digest('hex');
}
