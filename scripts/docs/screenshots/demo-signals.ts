/**
 * The classifier outcomes behind the signals page: tickets waiting on review, signals that opened an
 * investigation, and context kept as a log.
 *
 * Rows go through `recordSignalDisposition`, the same writer the classifier uses. Every summary is
 * the candidate text, never the raw payload. Retention is the tenant policy's default bound.
 */
import {
  recordSignalDisposition,
  signalDispositions,
  withTenant,
} from '../../../packages/db/src/index';
import { eq } from 'drizzle-orm';
import type { DemoSeedDeps } from './demo-environment';

const MINUTE = 60_000;

interface DemoSignal {
  disposition: 'investigate' | 'ticket' | 'log';
  service: string;
  severity: 'sev1' | 'sev2' | 'sev3';
  summary: string;
  reason: string;
  minutesAgo: number;
  /** Ticket-only: what to do, why it can wait, what waiting risks, and when to look again. */
  ticket?: [action: string, deferral: string, risk: string, horizonMinutes: number];
  incident?: 'lead' | 'orders' | 'session';
}

const SIGNALS: DemoSignal[] = [
  {
    disposition: 'ticket',
    service: 'inventory-service',
    severity: 'sev3',
    summary: 'Inventory cache hit ratio below 70% for 30 minutes',
    reason:
      'Customers are not affected yet: reads fall back to the database inside the latency objective.',
    minutesAgo: 35,
    ticket: [
      'Check whether the nightly catalogue import finished, and warm the cache if it did not.',
      'Database reads stay under the latency objective at current traffic.',
      'Database load rises at the next traffic peak and search latency follows.',
      240,
    ],
  },
  {
    disposition: 'ticket',
    service: 'notification-worker',
    severity: 'sev3',
    summary: 'Email provider returning 429 for 8% of sends',
    reason: 'Retries are succeeding, so messages arrive late rather than being lost.',
    minutesAgo: 70,
    ticket: [
      'Ask the provider to raise the send rate limit, or spread the marketing batch over a longer window.',
      'Every throttled message is retried with backoff and delivered within minutes.',
      'A larger batch exhausts the retry budget and drops order confirmations.',
      180,
    ],
  },
  {
    disposition: 'ticket',
    service: 'search-api',
    severity: 'sev3',
    summary: 'Search index replica lag at 90 seconds',
    reason: 'Results are slightly stale but complete, and the primary is healthy.',
    minutesAgo: 140,
    ticket: [
      'Inspect replica recovery throughput and check for a long-running reindex competing for disk.',
      'Stale results for new products do not block purchase.',
      'Lag above 5 minutes shows sold-out products as available.',
      360,
    ],
  },
  {
    disposition: 'ticket',
    service: 'checkout-api',
    severity: 'sev3',
    summary: 'TLS certificate for checkout.example.test expires in 12 days',
    reason: 'Renewal is automated and has 12 days of margin.',
    minutesAgo: 60 * 20,
    ticket: [
      'Confirm the renewal job ran, and renew by hand if it did not.',
      'Twelve days leave room for a failed renewal attempt to be retried.',
      'An expired certificate takes checkout offline for every customer.',
      10_080,
    ],
  },
  {
    disposition: 'investigate',
    service: 'checkout-api',
    severity: 'sev1',
    summary: 'Checkout p99 latency above 2s for 10 minutes',
    reason: 'Customer-facing latency on a tier-1 service, still rising.',
    minutesAgo: 22,
    incident: 'lead',
  },
  {
    disposition: 'investigate',
    service: 'session-store',
    severity: 'sev2',
    summary: 'Session store memory above 90%',
    reason: 'Eviction would log customers out of checkout, and memory is still rising.',
    minutesAgo: 8,
    incident: 'session',
  },
  {
    disposition: 'investigate',
    service: 'orders-service',
    severity: 'sev2',
    summary: 'Order queue depth above 5000 for 15 minutes',
    reason: 'Order confirmations are delayed for customers.',
    minutesAgo: 95,
    incident: 'orders',
  },
  {
    disposition: 'log',
    service: 'orders-service',
    severity: 'sev3',
    summary: 'Deployment of orders-service 2.31.4 completed',
    reason: 'A routine rollout with no alert attached. Kept as context for later incidents.',
    minutesAgo: 180,
  },
  {
    disposition: 'log',
    service: 'checkout-api',
    severity: 'sev3',
    summary: 'Autoscaler added 2 replicas to checkout-api',
    reason: 'Expected response to the evening traffic rise.',
    minutesAgo: 300,
  },
  {
    disposition: 'log',
    service: 'inventory-service',
    severity: 'sev3',
    summary: 'Reconcile job inventory-reconcile took 6 minutes, usually 4',
    reason: 'Slower than usual but finished. Kept to show a trend if it repeats.',
    minutesAgo: 60 * 9,
  },
  {
    disposition: 'log',
    service: 'session-store',
    severity: 'sev3',
    summary: 'Nightly snapshot of session-store finished in 41 minutes',
    reason: 'Scheduled maintenance that completed normally.',
    minutesAgo: 60 * 14,
  },
];

/**
 * Records eleven outcomes across the three dispositions. Tickets are in enforce mode, which is what
 * makes them actionable; the rest are plain context.
 */
export async function seedSignals(
  deps: DemoSeedDeps,
  incidentIds: { lead: string; orders: string; session: string },
): Promise<void> {
  for (const [index, signal] of SIGNALS.entries()) {
    const at = new Date(deps.now.getTime() - signal.minutesAgo * MINUTE);
    const key = `demo-signal-${index}`;
    const row = await recordSignalDisposition(deps.appDb, deps.tenantId, {
      source: 'prometheus',
      sourceEventKey: `${key}-1`,
      sourceEventAt: at,
      signalKey: key,
      surface: 'slack',
      channel: signal.disposition === 'log' ? 'C-ALERTS-PLATFORM' : 'C-ALERTS-PROD',
      threadId: (at.getTime() / 1000).toFixed(6),
      summary: signal.summary,
      reason: signal.reason,
      service: signal.service,
      severity: signal.severity,
      proposedTitle: signal.summary,
      disposition: signal.disposition,
      classificationMode: 'enforce',
      effectiveDisposition: signal.disposition,
      incidentId: signal.incident ? incidentIds[signal.incident] : null,
      ticket: signal.ticket && {
        action: signal.ticket[0],
        safeDeferralReason: signal.ticket[1],
        riskIfIgnored: signal.ticket[2],
        reviewHorizonMinutes: signal.ticket[3],
      },
    });
    // The writer stamps receipt time. Backdating keeps the list order and ages relative to `now`.
    await withTenant(deps.appDb, deps.tenantId, (tx) =>
      tx
        .update(signalDispositions)
        .set({ createdAt: at, updatedAt: at })
        .where(eq(signalDispositions.id, row.id)),
    );
  }
}
