import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildctlBase } from './buildkitd';
import { stageDockerfile } from './dockerfile-stages';
import { createProgressTranscoder } from './progress';
import type { Session } from './workspace';

export interface StageSpec {
  stage: number;
  label: string;
  cacheRepo: string;
  cacheTag: string;
  deps: Record<string, string>;
  platform: string | null;
  timeoutMs: number;
  registryHost: string;
}

export interface StageRunInput {
  session: Session;
  spec: StageSpec;
  plainHttp: boolean;
  signal: AbortSignal;
  onLog: (line: string) => void;
}

export interface StageRunner {
  run(input: StageRunInput): Promise<{ digest: string | null }>;
}

export class StageFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StageFailure';
  }
}

export function stageImage(spec: StageSpec): string {
  return `${spec.registryHost}/${spec.cacheRepo}:${spec.cacheTag}`;
}

const SECRET_REF = /\$ORCHARD_SECRET_\d+/g;

export function shellScript(args: string[], secretArgIndexes: readonly number[] = []): string {
  const secretArgs = new Set(secretArgIndexes);
  const quote = (arg: string, index: number): string => {
    const refs = secretArgs.has(index) ? arg.match(SECRET_REF) : null;
    if (!refs) return `'${arg.replace(/'/g, `'\\''`)}'`;
    const parts = arg.split(SECRET_REF).map((part) => part.replace(/(["\\$`])/g, '\\$1'));
    return `"${parts.map((part, i) => part + (refs[i] ? `\${${refs[i].slice(1)}}` : '')).join('')}"`;
  };
  return `exec buildctl ${args.map(quote).join(' ')}`;
}

export function buildctlInvocation(input: {
  runtimeDir: string;
  contextDir: string;
  dockerfileDir: string;
  dockerConfigDir: string;
  metadataFile: string;
  spec: StageSpec;
  plainHttp: boolean;
  envVars: Record<string, string>;
  secretKeys: string[];
}): { args: string[]; env: Record<string, string>; secretArgIndexes: number[] } {
  const { spec } = input;
  const secretArgIndexes: number[] = [];
  const args = [
    ...buildctlBase(input.runtimeDir),
    'build',
    '--progress',
    'rawjson',
    '--frontend',
    'dockerfile.v0',
    '--local',
    `context=${input.contextDir}`,
    '--local',
    `dockerfile=${input.dockerfileDir}`,
    '--opt',
    'filename=Dockerfile'
  ];
  if (spec.platform) args.push('--opt', `platform=${spec.platform}`);
  const secrets = new Set(input.secretKeys);
  for (const [key, value] of Object.entries(input.envVars)) {
    if (secrets.has(key)) {
      const index = input.secretKeys.indexOf(key);
      args.push('--opt', `build-arg:${key}=$ORCHARD_SECRET_${index}`);
      secretArgIndexes.push(args.length - 1);
    } else {
      args.push('--opt', `build-arg:${key}=${value}`);
    }
  }
  if (!('BUILDKIT_DOCKERFILE_CHECK' in input.envVars)) {
    args.push('--opt', 'build-arg:BUILDKIT_DOCKERFILE_CHECK=skip=SecretsUsedInArgOrEnv');
  }
  const env: Record<string, string> = {};
  input.secretKeys.forEach((key, index) => {
    const name = `ORCHARD_SECRET_${index}`;
    env[name] = input.envVars[key] ?? '';
    args.push('--secret', `id=${key},env=${name}`);
  });
  args.push(
    '--output',
    `type=image,name=${stageImage(spec)},push=true${input.plainHttp ? ',registry.insecure=true' : ''}`,
    '--metadata-file',
    input.metadataFile
  );
  env.DOCKER_CONFIG = input.dockerConfigDir;
  return { args, env, secretArgIndexes };
}

export class BuildctlRunner implements StageRunner {
  constructor(private readonly runtimeDir: string) {}

  async run(input: StageRunInput): Promise<{ digest: string | null }> {
    const { session, spec } = input;
    const stageDir = join(session.dir, 'stages', String(spec.stage));
    await mkdir(stageDir, { recursive: true });
    const dockerfile = stageDockerfile(session.dockerfile, spec.stage, (dep) => {
      const tag = spec.deps[String(dep)];
      if (!tag)
        throw new StageFailure(`stage ${spec.stage} needs stage ${dep}, which has no image`);
      return `${spec.registryHost}/${spec.cacheRepo}:${tag}`;
    });
    await writeFile(join(stageDir, 'Dockerfile'), dockerfile);
    const metadataFile = join(stageDir, 'metadata.json');
    const { args, env, secretArgIndexes } = buildctlInvocation({
      runtimeDir: this.runtimeDir,
      contextDir: session.contextDir,
      dockerfileDir: stageDir,
      dockerConfigDir: session.dockerConfigDir,
      metadataFile,
      spec,
      plainHttp: input.plainHttp,
      envVars: session.envVars,
      secretKeys: session.secretEnvKeys
    });
    const transcoder = createProgressTranscoder();
    const errors: string[] = [];
    const emit = (lines: string[]) => {
      for (const line of lines) {
        if (line.startsWith('ERROR:')) errors.push(line);
        input.onLog(line);
      }
    };
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn('sh', ['-c', shellScript(args, secretArgIndexes)], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'ignore', 'pipe'],
        signal: input.signal
      });
      let pending = '';
      child.stderr?.on('data', (chunk) => {
        pending += chunk;
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
          emit(transcoder.feed(pending.slice(0, newline)));
          pending = pending.slice(newline + 1);
          newline = pending.indexOf('\n');
        }
      });
      child.on('error', reject);
      child.on('close', (exitCode) => {
        if (pending.trim()) emit(transcoder.feed(pending));
        emit(transcoder.flush());
        resolve(exitCode);
      });
    });
    if (code !== 0) {
      throw new StageFailure(
        errors[0]?.replace(/^ERROR:\s*/, '') || `buildctl exited with code ${code}`
      );
    }
    try {
      const metadata = JSON.parse(await readFile(metadataFile, 'utf8')) as {
        'containerimage.digest'?: string;
      };
      return { digest: metadata['containerimage.digest'] ?? null };
    } catch {
      return { digest: null };
    }
  }
}
