import { agentToolCalls, withTenant } from '../../../packages/db/src/index';
import type { DemoSeedDeps } from './demo-environment';

/** A Prometheus range result with one series, ending at `openedAt`. */
export function demoMetric(openedAt: Date, service: string, values: number[]) {
  return {
    status: 'success',
    data: {
      resultType: 'matrix',
      result: [
        {
          metric: { service },
          values: values.map((value, index) => [
            openedAt.getTime() / 1000 + (index - 4) * 60,
            String(value),
          ]),
        },
      ],
    },
  };
}

export type DemoEvidence = ReturnType<typeof demoIncidentEvidence>[number];

/**
 * Shorthand for one evidence row. Callers pass only what differs per call.
 *
 * @param tool - Connector tool name as the agent called it.
 * @param input - Tool arguments.
 * @param output - Tool result, or null for a query that returned nothing.
 * @param outcome - `data`, `error` or `no_data`.
 */
export function demoCall(
  tool: string,
  input: object,
  output: unknown,
  outcome = 'data',
): DemoEvidence {
  return {
    id: crypto.randomUUID(),
    tool,
    latencyMs: 180 + JSON.stringify(input).length,
    input,
    output,
    outcome,
  } as DemoEvidence;
}

/** Stores evidence for an incident the way the investigation worker does, spaced after the open. */
export async function seedEvidence(
  deps: DemoSeedDeps,
  incidentId: string,
  openedAt: Date,
  evidence: DemoEvidence[],
): Promise<void> {
  await withTenant(deps.appDb, deps.tenantId, (tx) =>
    tx.insert(agentToolCalls).values(
      evidence.map((call, index) => ({
        tenantId: deps.tenantId,
        incidentId,
        createdAt: new Date(openedAt.getTime() + (90 + index * 20) * 1000),
        ...call,
      })),
    ),
  );
}

/** Synthetic, typed evidence for the incident guide. */
export function demoIncidentEvidence(openedAt: Date) {
  const metric = (service: string, values: number[]) => demoMetric(openedAt, service, values);
  return [
    {
      id: crypto.randomUUID(),
      tool: 'prometheus_query_range',
      latencyMs: 417,
      input: { query: 'checkout_request_duration_seconds{quantile="0.99"}' },
      output: metric('checkout-api', [0.8, 0.8, 1.1, 1.8, 2.2, 2.4]),
      outcome: 'data',
    },
    {
      id: crypto.randomUUID(),
      tool: 'argocd_get_application_logs',
      latencyMs: 940,
      input: { name: 'checkout-api', podName: 'checkout-api-7d9f' },
      output: {
        log: '14:03:11 pool wait exceeded 1900ms; active workers=32; pool limit=8\n14:03:12 request deadline approaching; queued workers=24',
      },
      outcome: 'data',
    },
    {
      id: crypto.randomUUID(),
      tool: 'prometheus_query_range',
      latencyMs: 231,
      input: { query: 'payments_request_duration_seconds{quantile="0.99"}' },
      output: metric('payments-gateway', [0.12, 0.12, 0.12, 0.12, 0.12, 0.12]),
      outcome: 'data',
    },
    {
      id: crypto.randomUUID(),
      tool: 'kubernetes_list_pods',
      latencyMs: 233,
      input: { namespace: 'checkout' },
      output: [{ name: 'checkout-api-7d9f', status: 'CrashLoopBackOff', lastReason: 'OOMKilled' }],
      outcome: 'data',
    },
    {
      id: crypto.randomUUID(),
      tool: 'gitlab_read_file',
      latencyMs: 302,
      input: { projectId: 'acme/checkout-config', path: 'pool.yaml', ref: 'main' },
      output: { error: 'Project is outside the configured connection scope.' },
      outcome: 'error',
    },
    {
      id: crypto.randomUUID(),
      tool: 'prometheus_query_range',
      latencyMs: 128,
      input: { query: 'checkout_pool_limit_previous_release' },
      output: null,
      outcome: 'no_data',
    },
  ];
}

/** Evidence for the three supporting incidents, keyed by service area. */
export function supportingEvidence(at: Date) {
  return {
    orders: [
      demoCall(
        'prometheus_query_range',
        { query: 'sum(rabbitmq_queue_messages_ready{queue="orders"})' },
        demoMetric(at, 'orders-service', [1200, 3100, 5200, 7400, 8100, 8600]),
      ),
      demoCall(
        'prometheus_query_range',
        { query: 'sum by (consumer) (rate(orders_consumer_acks_total[5m]))' },
        demoMetric(at, 'orders-service', [41, 38, 12, 0, 0, 0]),
      ),
      demoCall(
        'argocd_get_application_logs',
        { name: 'orders-service', podName: 'orders-consumer-0' },
        {
          log: '09:41:07 connection reset by peer\n09:41:09 partition 3 lease held by prior session; no deliveries',
        },
      ),
      demoCall('kubernetes_list_pods', { namespace: 'orders' }, [
        { name: 'orders-consumer-0', status: 'Running', restarts: 0 },
        { name: 'orders-api-5c8d', status: 'Running', restarts: 0 },
      ]),
    ],
    search: [
      demoCall(
        'prometheus_query_range',
        {
          query:
            'sum(rate(search_http_requests_total{code=~"5.."}[5m])) / sum(rate(search_http_requests_total[5m]))',
        },
        demoMetric(at, 'search-api', [0.001, 0.004, 0.31, 0.42, 0.38, 0.002]),
      ),
      demoCall(
        'argocd_get_application_logs',
        { name: 'search-api', podName: 'search-api-6b7c' },
        {
          log: '03:12:40 index_not_found_exception: no such alias [product_catalog]\n03:16:55 alias [product_catalog] resolved',
        },
      ),
      demoCall(
        'prometheus_query_range',
        { query: 'search_index_alias_present{alias="product_catalog"}' },
        demoMetric(at, 'search-api', [1, 1, 0, 0, 0, 1]),
      ),
    ],
    session: [
      demoCall(
        'prometheus_query_range',
        {
          query:
            'redis_memory_used_bytes{service="session-store"} / redis_memory_max_bytes{service="session-store"}',
        },
        demoMetric(at, 'session-store', [0.86, 0.88, 0.9, 0.91, 0.92, 0.92]),
      ),
      demoCall(
        'prometheus_query_range',
        { query: 'rate(redis_evicted_keys_total{service="session-store"}[5m])' },
        demoMetric(at, 'session-store', [0, 0, 0, 0, 0, 0]),
      ),
    ],
  };
}
