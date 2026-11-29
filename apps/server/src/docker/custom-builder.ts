export const CUSTOM_BUILDER_UNAVAILABLE = Symbol.for('orchard.graft.build.unavailable');

export type CustomBuildLogLevel = 'INFO' | 'WARNING' | 'ERROR';

export type CustomBuildPhase = 'cloning' | 'building' | 'pushing';

export type CustomBuildSource =
  | { kind: 'git'; cloneUrl: string; branch: string }
  | { kind: 'context'; contextUrl: string };

export interface CustomBuildConfig {
  buildType: 'dockerfile' | 'railpack';
  dockerfilePath: string;
  target: string | null;
  buildFromRoot: boolean;
  rootDirectory: string | null;
  envVars: Record<string, string>;
  secretEnvKeys: string[];
}

export interface CustomBuildImage {
  repository: string;
  tag: string;
  pushRef: string;
  pullRef: string;
}

export interface CustomBuildRegistry {
  pushHost: string;
  pullHost: string;
  plainHttp: boolean;
  project: string;
  username: string;
  password: string;
  pullAuths: Record<string, { username: string; password: string; auth: string }>;
}

export interface CustomBuildContext {
  readonly buildId: string;
  readonly deploymentId: string | null;
  readonly cacheScope: string;
  readonly source: CustomBuildSource;
  readonly config: CustomBuildConfig;
  readonly image: CustomBuildImage;
  readonly registry: CustomBuildRegistry;
  readonly signal: AbortSignal;
  appendLog(message: string, level?: CustomBuildLogLevel): Promise<void>;
  updateStatus(update: { phase: CustomBuildPhase }): Promise<void>;
}

export interface CustomBuildHandler {
  tryBuild(ctx: CustomBuildContext): Promise<string>;
}

export class CustomBuilderUnavailableError extends Error {
  readonly [CUSTOM_BUILDER_UNAVAILABLE] = true;

  constructor(message: string) {
    super(message);
    this.name = 'CustomBuilderUnavailableError';
  }
}

export function isCustomBuilderUnavailable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as Record<symbol, unknown>)[CUSTOM_BUILDER_UNAVAILABLE] === true
  );
}

class CustomBuilderRegistry {
  private active: { owner: string; handler: CustomBuildHandler } | null = null;

  register(owner: string, handler: CustomBuildHandler): () => void {
    if (this.active && this.active.owner !== owner) {
      throw new Error(
        `graft ${this.active.owner} already registered the instance's custom builder`
      );
    }
    const entry = { owner, handler };
    this.active = entry;
    return () => {
      if (this.active === entry) this.active = null;
    };
  }

  current(): CustomBuildHandler | null {
    return this.active?.handler ?? null;
  }
}

export const customBuilders = new CustomBuilderRegistry();
