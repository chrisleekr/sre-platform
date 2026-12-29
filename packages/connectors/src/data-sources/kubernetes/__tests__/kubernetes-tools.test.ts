import { describe, expect, test } from 'vitest';
import { cfg, eventsResp, makeKubernetesConnector, type ConnectorConfig } from './test-helpers';
import { abortableFetch, expectCancelledInFlight } from '../../../__tests__/request-signal.fixture';

/** A general fake fetch for the tool tests: routes by URL, records calls, serves json or text. */
function toolFetch(handler: (url: string) => { status?: number; json?: unknown; text?: string }) {
  const calls: { url: string; auth?: string; accept?: string }[] = [];
  const impl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    const u = String(url);
    calls.push({ url: u, auth: init?.headers?.Authorization, accept: init?.headers?.Accept });
    const r = handler(u);
    const status = r.status ?? 200;
    return {
      ok: status < 400,
      status,
      json: async () => r.json ?? {},
      body: new Response(r.text ?? '').body,
    };
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function k8sTool(name: string, config: ConnectorConfig, fetchImpl: typeof fetch) {
  const t = makeKubernetesConnector(config, fetchImpl)
    .tools()
    .find((x) => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t;
}

describe('makeKubernetesConnector tools()', () => {
  test('exposes the seven read tools', () => {
    const names = makeKubernetesConnector(cfg())
      .tools()
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(
      [
        'get_pod_logs',
        'get_resource',
        'list_api_resources',
        'list_events',
        'list_resources',
        'top_nodes',
        'top_pods',
      ].sort(),
    );
  });

  test.each([
    ['get_resource', 'v1', 'secrets', { name: 'db', namespace: 'checkout' }],
    ['get_resource', 'core/v1', 'Secrets', { name: 'db' }],
    ['list_resources', 'v1', 'secrets', { namespace: 'checkout' }],
    ['list_resources', 'v1', ' SECRETS ', {}],
  ])('%s refuses %s %s without fetching', async (name, apiVersion, resource, rest) => {
    const { impl, calls } = toolFetch(() => ({
      json: { kind: 'Secret', data: { password: 'x' } },
    }));
    await expect(k8sTool(name, cfg(), impl).run({ apiVersion, resource, ...rest })).rejects.toThrow(
      /reading secrets is not permitted/,
    );
    expect(calls).toHaveLength(0);
  });

  test('get_resource builds a namespaced URL', async () => {
    const { impl, calls } = toolFetch(() => ({ json: { kind: 'ConfigMap', data: { k: 'v' } } }));
    const out = (await k8sTool('get_resource', cfg(), impl).run({
      apiVersion: 'v1',
      resource: 'configmaps',
      name: 'app',
      namespace: 'checkout',
    })) as { data: Record<string, string> };
    expect(calls[0]!.url).toContain('/api/v1/namespaces/checkout/configmaps/app');
    expect(out.data.k).toBe('v');
  });

  test('get_resource with no namespace builds the cluster-scoped path (nodes)', async () => {
    const { impl, calls } = toolFetch(() => ({ json: { kind: 'Node' } }));
    await k8sTool('get_resource', cfg(), impl).run({
      apiVersion: 'v1',
      resource: 'nodes',
      name: 'ip-10-0-0-5',
    });
    // Cluster-scoped kind: no /namespaces/ segment even though it is omitted, not defaulted.
    expect(calls[0]!.url).toContain('/api/v1/nodes/ip-10-0-0-5');
    expect(calls[0]!.url).not.toContain('/namespaces/');
  });

  test('list_resources with no namespace lists across all namespaces (cluster path)', async () => {
    const { impl, calls } = toolFetch(() => ({ json: { items: [] } }));
    await k8sTool('list_resources', cfg(), impl).run({ apiVersion: 'v1', resource: 'nodes' });
    expect(calls[0]!.url).toContain('/api/v1/nodes?limit=200');
    expect(calls[0]!.url).not.toContain('/namespaces/');
  });

  test('get_resource rejects a path-injecting name/resource before any fetch', async () => {
    const { impl, calls } = toolFetch(() => ({ json: {} }));
    await expect(
      k8sTool('get_resource', cfg(), impl).run({
        apiVersion: 'v1',
        resource: 'pods',
        name: '../secrets/x',
      }),
    ).rejects.toThrow();
    await expect(
      k8sTool('get_resource', cfg(), impl).run({
        apiVersion: 'v1',
        resource: 'pods/../..',
        name: 'p',
      }),
    ).rejects.toThrow();
    expect(calls.length).toBe(0);
  });

  test('list_resources returns the default table columns with the namespace of each row', async () => {
    const { impl, calls } = toolFetch(() => ({
      json: {
        kind: 'Table',
        metadata: { continue: 'token', remainingItemCount: 4 },
        columnDefinitions: [
          { name: 'Name', priority: 0 },
          { name: 'Status', priority: 0 },
          { name: 'IP', priority: 1 },
        ],
        rows: [
          { cells: ['api-1', 'Running', '10.0.0.1'], object: { metadata: { namespace: 'shop' } } },
          { cells: ['node-1', 'Ready', null], object: { metadata: {} } },
        ],
      },
    }));
    const out = (await k8sTool('list_resources', cfg(), impl).run({
      apiVersion: 'v1',
      resource: 'pods',
    })) as Record<string, unknown>;
    expect(calls[0]!.accept).toBe('application/json;as=Table;g=meta.k8s.io;v=v1,application/json');
    expect(Object.keys(out)).toEqual(['more', 'items']);
    expect(out.more).toMatch(/^4 further items are not listed/);
    expect(out.items).toEqual([
      { Namespace: 'shop', Name: 'api-1', Status: 'Running' },
      { Name: 'node-1', Status: 'Ready' },
    ]);
  });

  test('list_resources keeps the metadata namespace over a printer column of that name', async () => {
    const { impl } = toolFetch(() => ({
      json: {
        kind: 'Table',
        columnDefinitions: [{ name: 'Namespace', priority: 0 }],
        rows: [{ cells: ['remote'], object: { metadata: { namespace: 'shop' } } }],
      },
    }));
    const out = (await k8sTool('list_resources', cfg(), impl).run({
      apiVersion: 'v1',
      resource: 'pods',
    })) as { items: unknown[] };
    expect(out.items).toEqual([{ Namespace: 'shop' }]);
  });

  test('list_resources says a selector list is incomplete when the count is unknown', async () => {
    const { impl } = toolFetch(() => ({
      json: { kind: 'Table', metadata: { continue: 'token' }, columnDefinitions: [], rows: [] },
    }));
    const out = (await k8sTool('list_resources', cfg(), impl).run({
      apiVersion: 'v1',
      resource: 'pods',
      labelSelector: 'app=api',
    })) as { more: string };
    expect(out.more).toMatch(/^an unknown number of further items/);
  });

  test('list_resources keeps full objects from a server without table support', async () => {
    const { impl, calls } = toolFetch(() => ({
      json: {
        items: [
          {
            kind: 'Deployment',
            spec: {
              template: {
                spec: { containers: [{ name: 'a', env: [{ name: 'PW', value: 's' }] }] },
              },
            },
          },
        ],
      },
    }));
    const out = (await k8sTool('list_resources', cfg(), impl).run({
      apiVersion: 'apps/v1',
      resource: 'deployments',
      namespace: 'checkout',
    })) as { items: any[] };
    expect(calls[0]!.url).toContain('/apis/apps/v1/namespaces/checkout/deployments?limit=200');
    expect(out.items[0].spec.template.spec.containers[0].env[0].value).toBe('s');
  });

  test('get_pod_logs keeps the newest 64KiB of a longer log', async () => {
    const { impl } = toolFetch(() => ({ text: `oldest\n${'x'.repeat(70_000)}\nnewest` }));
    const out = (await k8sTool('get_pod_logs', cfg(), impl).run({
      namespace: 'checkout',
      name: 'checkout-abc',
    })) as { log: string };
    expect(out.log).toHaveLength(65_536);
    expect(out.log.endsWith('\nnewest')).toBe(true);
  });

  test('get_pod_logs caps the lines asked for', async () => {
    const { impl, calls } = toolFetch(() => ({ text: 'log' }));
    await k8sTool('get_pod_logs', cfg(), impl).run({
      namespace: 'checkout',
      name: 'checkout-abc',
      tailLines: 1_000_000,
    });
    expect(calls[0]!.url).toContain('tailLines=2000');
  });

  test('get_pod_logs reads raw text and bounds tailLines', async () => {
    const { impl, calls } = toolFetch(() => ({ text: 'line1\nline2' }));
    const out = (await k8sTool('get_pod_logs', cfg(), impl).run({
      namespace: 'checkout',
      name: 'checkout-abc',
    })) as { log: string };
    expect(calls[0]!.url).toContain('/api/v1/namespaces/checkout/pods/checkout-abc/log?');
    expect(calls[0]!.url).toContain('tailLines=200');
    expect(calls[0]!.url).not.toContain('limitBytes');
    expect(out.log).toBe('line1\nline2');
  });

  const refusedLog = (text: string) =>
    k8sTool('get_pod_logs', cfg(), toolFetch(() => ({ status: 400, text })).impl).run({
      namespace: 'checkout',
      name: 'checkout-abc',
    });
  const status = (message: string) => JSON.stringify({ kind: 'Status', code: 400, message });

  test.each([
    'container "app" in pod "checkout-abc" is waiting to start: trying and failing to pull image',
    'container "app" in pod "checkout-abc" is waiting to start: image can\'t be pulled',
    'container "app" in pod "checkout-abc" is waiting to start: CreateContainerConfigError',
    'container "app" in pod "checkout-abc" is waiting to start - no logs yet',
    'container "app" in pod "checkout-abc" is terminated',
    'container "app" in pod "checkout-abc" is not available',
    'previous terminated container "app" in pod "checkout-abc" not found',
  ])('get_pod_logs reports a container without a log as an answer: %s', async (message) => {
    // The kubelet ends its message with a newline.
    expect(await refusedLog(status(`${message}\n`))).toEqual({ unavailable: message });
  });

  test.each([
    'a container name must be specified for pod checkout-abc, choose one of: [app proxy]',
    'container web is not valid for pod checkout-abc',
  ])('get_pod_logs says how to correct the container name: %s', async (message) => {
    await expect(refusedLog(status(message))).rejects.toMatchObject({
      status: 400,
      rejection: message,
    });
  });

  test.each([
    status('unrecognised provider text'),
    status('container "app" in pod "checkout-abc" is waiting to start: Waiting\ntoken=example'),
    status('container web is not valid for pod checkout-abc: token=example'),
    'not json',
    '',
  ])('get_pod_logs keeps an unknown refusal out of the investigation: %j', async (body) => {
    const failure = await Promise.resolve(refusedLog(body)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: 'k8s api 400', status: 400 });
    expect(failure).not.toHaveProperty('rejection');
  });

  test('list_events defaults to Warning and maps events', async () => {
    const { impl, calls } = toolFetch(() => ({ json: eventsResp }));
    const out = (await k8sTool('list_events', cfg(), impl).run({ namespace: 'checkout' })) as {
      events: Array<{ object: string }>;
    };
    expect(calls[0]!.url).toContain('fieldSelector=type%3DWarning');
    expect(out.events[0]!.object).toBe('Pod/checkout-abc');
  });

  test('top_nodes returns metrics and degrades a 404 to unavailable', async () => {
    const ok = toolFetch(() => ({ json: { items: [{ metadata: { name: 'n1' } }] } }));
    const okOut = (await k8sTool('top_nodes', cfg(), ok.impl).run({})) as { items: any[] };
    expect(okOut.items[0].metadata.name).toBe('n1');
    const nf = toolFetch(() => ({ status: 404 }));
    const nfOut = (await k8sTool('top_nodes', cfg(), nf.impl).run({})) as {
      unavailable?: string;
    };
    expect(nfOut.unavailable).toMatch(/metrics-server/);
  });

  test('top_pods builds the metrics URL', async () => {
    const { impl, calls } = toolFetch(() => ({ json: { items: [] } }));
    await k8sTool('top_pods', cfg(), impl).run({ namespace: 'checkout' });
    expect(calls[0]!.url).toContain('/apis/metrics.k8s.io/v1beta1/namespaces/checkout/pods');
  });

  test('top_pods with no namespace builds the all-namespace metrics URL', async () => {
    const { impl, calls } = toolFetch(() => ({ json: { items: [] } }));
    await k8sTool('top_pods', cfg(), impl).run({});
    expect(calls[0]!.url).toContain('/apis/metrics.k8s.io/v1beta1/pods');
    expect(calls[0]!.url).not.toContain('/namespaces/');
  });

  test('get_pod_logs threads container, previous, and sinceSeconds into the query', async () => {
    const { impl, calls } = toolFetch(() => ({ text: 'log' }));
    await k8sTool('get_pod_logs', cfg(), impl).run({
      namespace: 'checkout',
      name: 'checkout-abc',
      container: 'app',
      previous: true,
      sinceSeconds: 300,
    });
    const url = calls[0]!.url;
    expect(url).toContain('container=app');
    expect(url).toContain('previous=true');
    expect(url).toContain('sinceSeconds=300');
    // The bounding default is still applied alongside the optional flags.
    expect(url).toContain('tailLines=200');
  });

  test('a 403 on get_resource throws (dispatch maps it to a graceful error)', async () => {
    const { impl } = toolFetch(() => ({ status: 403 }));
    await expect(
      k8sTool('get_resource', cfg(), impl).run({
        apiVersion: 'v1',
        resource: 'pods',
        name: 'db',
        namespace: 'x',
      }),
    ).rejects.toThrow(/k8s api 403/);
  });

  test('list_api_resources flattens core and grouped discovery, dropping subresources', async () => {
    const { impl } = toolFetch((u) => {
      if (u.endsWith('/api/v1'))
        return {
          json: {
            resources: [
              { name: 'pods', kind: 'Pod', namespaced: true },
              { name: 'pods/log', kind: 'Pod', namespaced: true },
            ],
          },
        };
      if (u.endsWith('/apis'))
        return { json: { groups: [{ name: 'apps', preferredVersion: { version: 'v1' } }] } };
      if (u.endsWith('/apis/apps/v1'))
        return {
          json: { resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true }] },
        };
      return { json: {} };
    });
    const out = (await k8sTool('list_api_resources', cfg(), impl).run({})) as {
      resources: Array<{ resource: string }>;
    };
    const names = out.resources.map((r) => r.resource);
    expect(names).toContain('pods');
    expect(names).not.toContain('pods/log');
    expect(names).toContain('deployments');
  });

  test('tools honor the SSRF guard (a private apiUrl needs a pinned CA)', async () => {
    const { impl } = toolFetch(() => ({ json: {} }));
    const t = k8sTool('get_resource', cfg({ settings: { apiUrl: 'https://10.0.0.1:6443' } }), impl);
    await expect(
      t.run({ apiVersion: 'v1', resource: 'pods', name: 'p', namespace: 'x' }),
    ).rejects.toThrow(/private apiUrl requires caCert/);
  });
});

describe('tool cancellation', () => {
  test('aborts an in-flight Kubernetes request when the calling investigation is cancelled', async () => {
    const { impl, signals } = abortableFetch();
    const tool = makeKubernetesConnector(cfg(), impl)
      .tools()
      .find((t) => t.name === 'list_events')!;
    await expectCancelledInFlight((signal) => tool.run({}, { signal }), signals);
  });
});
