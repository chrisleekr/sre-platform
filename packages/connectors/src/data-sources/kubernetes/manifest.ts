import { validateSegment } from './path';

// At least one dot, so `*`, the core group and dotless built-in groups cannot be requested.
const CUSTOM_API_GROUP = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)+$/;
const MAX_API_GROUPS = 20;

function validateApiGroups(values: readonly string[]): string[] {
  const groups = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (
    groups.length > MAX_API_GROUPS ||
    groups.some((group) => group.length > 253 || !CUSTOM_API_GROUP.test(group))
  )
    throw new Error('kubernetes connector: invalid API group');
  return groups;
}

/**
 * Generates least-privilege Kubernetes RBAC after validating interpolated resource names.
 *
 * @remarks The built-in view role excludes Secrets. It also omits cluster-scoped and custom
 * resources investigations need, so a supplement grants reads on nodes, metrics, pod logs,
 * storage resources and any listed API groups, and issues a long-lived token. A listed group
 * covers every resource in it, which may hold sensitive values. Validating names and groups
 * prevents YAML injection.
 * @param params - ServiceAccount identity and optional custom-resource API groups.
 */
export function kubernetesRbacManifest(params: {
  namespace: string;
  serviceAccount: string;
  apiGroups?: readonly string[];
}): string {
  const ns = validateSegment('namespace', params.namespace);
  const sa = validateSegment('name', params.serviceAccount);
  const clusterRole = validateSegment('name', `${sa}-cluster-read`);
  const groups = validateApiGroups(params.apiGroups ?? []);
  const customRule = groups.length
    ? `  - apiGroups: [${groups.map((group) => `"${group}"`).join(', ')}]
    resources: ["*"]
    verbs: ["get", "list"]
`
    : '';
  return `apiVersion: v1
kind: Namespace
metadata:
  name: ${ns}
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${sa}
  namespace: ${ns}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: ${clusterRole}
rules:
  - apiGroups: [""]
    resources: ["nodes"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["metrics.k8s.io"]
    resources: ["nodes", "pods"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["persistentvolumes"]
    verbs: ["get", "list"]
  - apiGroups: ["storage.k8s.io"]
    resources: ["storageclasses", "volumeattachments", "csinodes", "csidrivers"]
    verbs: ["get", "list"]
${customRule}---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: ${sa}-view
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: view
subjects:
  - kind: ServiceAccount
    name: ${sa}
    namespace: ${ns}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: ${clusterRole}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: ${clusterRole}
subjects:
  - kind: ServiceAccount
    name: ${sa}
    namespace: ${ns}
---
apiVersion: v1
kind: Secret
metadata:
  name: ${sa}-token
  namespace: ${ns}
  annotations:
    kubernetes.io/service-account.name: ${sa}
type: kubernetes.io/service-account-token
`;
}
