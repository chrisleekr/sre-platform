import { describe, expect, test } from 'vitest';
import { kubernetesRbacManifest } from '../manifest';

describe('kubernetesRbacManifest', () => {
  const yaml = kubernetesRbacManifest({
    namespace: 'sre-triage',
    serviceAccount: 'sre-triage-reader',
  });

  test('emits Namespace, ServiceAccount, ClusterRole, bindings and a token Secret', () => {
    expect(yaml).toContain('kind: Namespace');
    expect(yaml).toContain('kind: ServiceAccount');
    expect(yaml).toContain('kind: ClusterRole\n');
    expect(yaml).toContain('kind: ClusterRoleBinding');
    // Long-lived, projected-token-independent service account token (k8s >= 1.24).
    expect(yaml).toContain('type: kubernetes.io/service-account-token');
    expect(yaml).toContain('kubernetes.io/service-account.name: sre-triage-reader');
  });

  test('binds the built-in read-only view ClusterRole to the service account', () => {
    // view grants broad reads but deliberately excludes secrets; that is why we bind it.
    expect(yaml).toMatch(/kind: ClusterRole\n\s+name: view/);
    expect(yaml).toContain('name: sre-triage-reader');
  });

  test('interpolates the namespace and service account', () => {
    const custom = kubernetesRbacManifest({ namespace: 'obs', serviceAccount: 'reader-x' });
    expect(custom).toContain('name: obs');
    expect(custom).toContain('name: reader-x');
    expect(custom).toContain('name: reader-x-cluster-read');
  });

  test('never grants read on secrets in any ClusterRole rule', () => {
    // Least privilege: a secrets grant in the supplement role
    // would defeat the whole point of the connector's secret-exclusion posture.
    expect(yaml).not.toMatch(/resources:.*secrets/);
    expect(yaml).not.toContain('- secrets');
  });

  test('supplement ClusterRole grants nodes, metrics and pods/log', () => {
    expect(yaml).toContain('name: sre-triage-reader-cluster-read');
    expect(yaml).toMatch(/resources:\s*\[?"?nodes/);
    expect(yaml).toContain('metrics.k8s.io');
    expect(yaml).toContain('pods/log');
  });

  test('grants storage reads and no wildcard resources by default', () => {
    expect(yaml).toContain(
      '  - apiGroups: [""]\n    resources: ["persistentvolumes"]\n    verbs: ["get", "list"]\n',
    );
    expect(yaml).toContain(
      '  - apiGroups: ["storage.k8s.io"]\n    resources: ["storageclasses", "volumeattachments", "csinodes", "csidrivers"]\n    verbs: ["get", "list"]\n---',
    );
    expect(yaml).not.toContain('resources: ["*"]');
  });

  const withGroups = (apiGroups: string[]) =>
    kubernetesRbacManifest({ namespace: 'ns', serviceAccount: 'sa', apiGroups });

  test('grants each listed API group once, trimmed', () => {
    expect(withGroups(['longhorn.io', ' postgresql.cnpg.io ', 'longhorn.io'])).toContain(
      '  - apiGroups: ["longhorn.io", "postgresql.cnpg.io"]\n    resources: ["*"]\n    verbs: ["get", "list"]\n---',
    );
  });

  test('emits no wildcard rule when every entry is blank', () => {
    expect(withGroups([''])).not.toContain('resources: ["*"]');
  });

  test.each(['*', 'apps', 'Longhorn.io', 'a.b"]\n  verbs: ["*"]', `${'a'.repeat(250)}.com`])(
    'rejects the API group %j',
    (group) => {
      expect(() => withGroups([group])).toThrow('invalid API group');
    },
  );

  test('rejects more than 20 API groups', () => {
    const groups = Array.from({ length: 21 }, (_, i) => `g${i}.example.com`);
    expect(() => withGroups(groups)).toThrow('invalid API group');
    expect(() => withGroups(groups.slice(1))).not.toThrow();
  });

  test('rejects path-injecting namespace or service account names', () => {
    expect(() => kubernetesRbacManifest({ namespace: '../x', serviceAccount: 'ok' })).toThrow();
    expect(() => kubernetesRbacManifest({ namespace: 'ns', serviceAccount: 'bad/name' })).toThrow();
    expect(() => kubernetesRbacManifest({ namespace: 'UPPER', serviceAccount: 'ok' })).toThrow();
  });
});
