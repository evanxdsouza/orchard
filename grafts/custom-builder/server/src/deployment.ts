import {
  AppsV1Api,
  CoreV1Api,
  NetworkingV1Api,
  type V1NetworkPolicyEgressRule
} from '@kubernetes/client-node';
import type { KubeConfigLike } from '@orchardlabs/graft-sdk/server';
import { DEPLOYMENT_NAME, DEPLOYMENT_PORT, type BuilderSettings } from './settings';

const LABELS = {
  'app.kubernetes.io/name': DEPLOYMENT_NAME,
  'app.kubernetes.io/managed-by': 'orchard'
};

const PRIVATE_RANGES = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '100.64.0.0/10'
];

function statusCode(error: unknown): number | undefined {
  const value = error as { response?: { statusCode?: number }; statusCode?: number };
  return value?.response?.statusCode ?? value?.statusCode;
}

async function ignoreMissing(call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (error) {
    if (statusCode(error) !== 404) throw error;
  }
}

export async function readBuilderEgress(
  kc: KubeConfigLike | null,
  namespace: string
): Promise<V1NetworkPolicyEgressRule[] | null> {
  if (!kc) throw new Error('Kubernetes is not configured');
  try {
    const policy = await kc
      .makeApiClient(NetworkingV1Api)
      .readNamespacedNetworkPolicy('builder-network-policy', namespace);
    return policy.body.spec?.egress ?? [];
  } catch (error) {
    if (statusCode(error) === 404) return null;
    throw error;
  }
}

export async function deleteBuilderResources(
  kc: KubeConfigLike | null,
  namespace: string
): Promise<void> {
  if (!kc) throw new Error('Kubernetes is not configured');
  const apps = kc.makeApiClient(AppsV1Api);
  const core = kc.makeApiClient(CoreV1Api);
  const networking = kc.makeApiClient(NetworkingV1Api);
  await ignoreMissing(() => apps.deleteNamespacedDeployment(DEPLOYMENT_NAME, namespace));
  await ignoreMissing(() => core.deleteNamespacedService(DEPLOYMENT_NAME, namespace));
  await ignoreMissing(() => core.deleteNamespacedSecret(DEPLOYMENT_NAME, namespace));
  await ignoreMissing(() => networking.deleteNamespacedNetworkPolicy(DEPLOYMENT_NAME, namespace));
}

export function builderManifests(
  settings: BuilderSettings,
  inheritedEgress: V1NetworkPolicyEgressRule[] | null = null
): unknown[] {
  const metadata = { name: DEPLOYMENT_NAME, namespace: settings.namespace, labels: LABELS };
  const selector = { 'app.kubernetes.io/name': DEPLOYMENT_NAME };
  const publicEgress = { ipBlock: { cidr: '0.0.0.0/0', except: PRIVATE_RANGES } };
  return [
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata,
      type: 'Opaque',
      stringData: { token: settings.authToken }
    },
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata,
      spec: {
        podSelector: { matchLabels: selector },
        policyTypes: ['Ingress', 'Egress'],
        ingress: [
          {
            from: [
              {
                namespaceSelector: {
                  matchLabels: { 'kubernetes.io/metadata.name': settings.serverNamespace }
                }
              }
            ],
            ports: [{ port: DEPLOYMENT_PORT, protocol: 'TCP' }]
          }
        ],
        egress: inheritedEgress ?? [
          {
            ports: [
              { port: 53, protocol: 'UDP' },
              { port: 53, protocol: 'TCP' }
            ]
          },
          { ports: [{ port: 443, protocol: 'TCP' }], to: [publicEgress] },
          { ports: [{ port: 80, protocol: 'TCP' }], to: [publicEgress] },
          {
            ports: [{ port: 5000, protocol: 'TCP' }],
            to: [
              {
                namespaceSelector: {
                  matchLabels: { 'kubernetes.io/metadata.name': 'orchard' }
                }
              }
            ]
          }
        ]
      }
    },
    {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata,
      spec: {
        replicas: 1,
        selector: { matchLabels: selector },
        template: {
          metadata: { labels: LABELS },
          spec: {
            automountServiceAccountToken: false,
            volumes: [
              { name: 'work', emptyDir: {} },
              { name: 'buildkit-state', emptyDir: {} },
              { name: 'run', emptyDir: { medium: 'Memory' } }
            ],
            ...(settings.runtimeClass ? { runtimeClassName: settings.runtimeClass } : {}),
            containers: [
              {
                name: 'builder',
                image: settings.image,
                ports: [{ containerPort: DEPLOYMENT_PORT }],
                securityContext: {
                  privileged: false,
                  runAsNonRoot: true,
                  runAsUser: 1000,
                  runAsGroup: 1000,
                  allowPrivilegeEscalation: true,
                  seccompProfile: { type: 'Unconfined' },
                  appArmorProfile: { type: 'Unconfined' }
                },
                volumeMounts: [
                  { name: 'work', mountPath: '/work' },
                  { name: 'buildkit-state', mountPath: '/home/user/.local/share/buildkit' },
                  { name: 'run', mountPath: '/tmp/orchard-run' }
                ],
                env: [
                  { name: 'PORT', value: String(DEPLOYMENT_PORT) },
                  { name: 'CONCURRENCY', value: String(settings.concurrency) },
                  {
                    name: 'AUTH_TOKEN',
                    valueFrom: { secretKeyRef: { name: DEPLOYMENT_NAME, key: 'token' } }
                  }
                ],
                readinessProbe: {
                  httpGet: { path: '/healthz', port: DEPLOYMENT_PORT },
                  periodSeconds: 5
                }
              }
            ]
          }
        }
      }
    },
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata,
      spec: {
        selector,
        ports: [{ port: DEPLOYMENT_PORT, targetPort: DEPLOYMENT_PORT }]
      }
    }
  ];
}
