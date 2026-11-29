import type { SettingsDoor } from '@orchardlabs/graft-sdk/server';

export const SETTINGS_SECTION = 'custom-builder';

export interface BuilderSettings {
  enabled: boolean;
  mode: 'deployment' | 'external';
  image: string;
  namespace: string;
  endpoint: string;
  authToken: string;
  concurrency: number;
  cacheRepo: string | null;
  cacheSizeLimitBytes: number;
  cacheTtlMs: number;
  fallback: 'on-unavailable' | 'never';
  buildTimeoutMs: number;
  stageTimeoutMs: number;
  pushTimeoutMs: number;
  platform: string | null;
  runtimeClass: string;
  registryNamespace: string;
  registryPort: number;
  serverNamespace: string;
}

export const DEPLOYMENT_NAME = 'orchard-custom-builder';
export const DEPLOYMENT_PORT = 8080;

function positive(value: string | null | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function text(value: string | null | undefined): string {
  return (value ?? '').trim();
}

export function readSettings(
  settings: Pick<SettingsDoor, 'all' | 'flag'>,
  env: Record<string, string | undefined> = process.env
): BuilderSettings {
  const values = settings.all(SETTINGS_SECTION);
  const namespace = text(values.namespace) || 'orchard-builders';
  const mode = text(values.mode) === 'external' ? 'external' : 'deployment';
  const endpoint =
    text(values.endpoint).replace(/\/+$/, '') ||
    (mode === 'deployment' ? `http://${DEPLOYMENT_NAME}.${namespace}.svc:${DEPLOYMENT_PORT}` : '');
  return {
    enabled: settings.flag(SETTINGS_SECTION, 'enabled'),
    mode,
    image: text(values.image),
    namespace,
    endpoint,
    authToken: text(values.authToken),
    concurrency: Math.min(32, Math.floor(positive(values.concurrency, 4))),
    cacheRepo: text(values.cacheRepo) || null,
    cacheSizeLimitBytes: positive(values.cacheSizeLimit, 20) * 1024 ** 3,
    cacheTtlMs: positive(values.cacheTtl, 14) * 86_400_000,
    fallback: text(values.fallback) === 'never' ? 'never' : 'on-unavailable',
    buildTimeoutMs: positive(values.buildTimeout, 1800) * 1000,
    stageTimeoutMs: positive(values.stageTimeout, 1200) * 1000,
    pushTimeoutMs: positive(values.pushTimeout, 300) * 1000,
    platform: text(values.platform) || null,
    runtimeClass: (values.runtimeClass ?? 'kata').trim(),
    registryNamespace: text(values.registryNamespace) || 'orchard',
    registryPort: Math.floor(positive(values.registryPort, 5000)),
    serverNamespace: env.POD_NAMESPACE || env.ORCHARD_NAMESPACE || 'orchard'
  };
}
