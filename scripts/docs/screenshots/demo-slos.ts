/**
 * The service level objectives behind the error budget page.
 *
 * Only definitions and computed burn events are stored, as in the product. The SLI of each objective
 * is a Prometheus ratio a human can re-run, with `$window` where the evaluator substitutes the window.
 */
import { createSlo, recordBurnEvent } from '../../../packages/db/src/index';
import type { DemoSeedDeps } from './demo-environment';

const bad = (service: string, filter: string) =>
  `sum(rate(http_requests_total{service="${service}",${filter}}[$window])) / sum(rate(http_requests_total{service="${service}"}[$window]))`;

/** `budgets` is oldest first; the last entry is what the page shows. Burn rate is budgets per window. */
const SLOS = [
  {
    name: 'Checkout latency',
    service: 'checkout-api',
    sliType: 'latency' as const,
    target: 0.99,
    windowDays: 30,
    thresholdMs: 800,
    metricQuery:
      '1 - (sum(rate(checkout_request_duration_seconds_bucket{le="0.8"}[$window])) / sum(rate(checkout_request_duration_seconds_count[$window])))',
    budgets: [
      { budgetPct: 0.81, burnRate: 0.6 },
      { budgetPct: 0.58, burnRate: 3.2 },
    ],
  },
  {
    name: 'Payment authorization',
    service: 'payments-gateway',
    sliType: 'availability' as const,
    target: 0.9995,
    windowDays: 30,
    metricQuery: bad('payments-gateway', 'code=~"5.."'),
    budgets: [
      { budgetPct: 0.9, burnRate: 0.3 },
      { budgetPct: 0.91, burnRate: 0.2 },
    ],
  },
  {
    name: 'Order acceptance',
    service: 'orders-service',
    sliType: 'availability' as const,
    target: 0.999,
    windowDays: 30,
    metricQuery: bad('orders-service', 'code=~"5.."'),
    budgets: [
      { budgetPct: 0.31, burnRate: 2.1 },
      { budgetPct: 0.07, burnRate: 1.4 },
    ],
  },
  {
    name: 'Search availability',
    service: 'search-api',
    sliType: 'availability' as const,
    target: 0.995,
    windowDays: 28,
    metricQuery: bad('search-api', 'code=~"5.."'),
    budgets: [
      { budgetPct: 0.66, burnRate: 1.1 },
      { budgetPct: 0.64, burnRate: 0.9 },
    ],
  },
  {
    name: 'Session store availability',
    service: 'session-store',
    sliType: 'availability' as const,
    target: 0.9995,
    windowDays: 30,
    metricQuery: bad('session-store', 'code=~"5.."'),
    budgets: [
      { budgetPct: 0.97, burnRate: 0 },
      { budgetPct: 0.97, burnRate: 0 },
    ],
  },
];

/** Creates five objectives in healthy, burning and near-exhaustion states. */
export async function seedSlos(deps: DemoSeedDeps): Promise<void> {
  for (const { budgets, ...definition } of SLOS) {
    const slo = await createSlo(
      deps.appDb,
      deps.tenantId,
      { ...definition, connectorType: 'prometheus' },
      100,
    );
    for (const budget of budgets) {
      await recordBurnEvent(deps.appDb, deps.tenantId, { sloId: slo.id, window: '1h', ...budget });
    }
  }
}
