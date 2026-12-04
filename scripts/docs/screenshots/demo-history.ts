/**
 * Past incidents and the work-queue failures a workspace accumulates.
 *
 * Incidents come from the one allowed opener. Every narrative is blameless: it names systems,
 * changes and conditions, never a person.
 */
import type { PostmortemTrigger } from '../../../packages/contracts/src/index';
import { incidents, jobs, withTenant } from '../../../packages/db/src/index';
import { eq } from 'drizzle-orm';
import { seedDraftPostmortems, seedPostmortems } from './demo-postmortems';
import {
  appendConversation,
  HOUR,
  openDemoIncident,
  type ConversationTurn,
  type DemoIncidentInput,
} from './demo-incidents';
import type { DemoSeedDeps } from './demo-environment';
import { demoCall, demoMetric, seedEvidence, type DemoEvidence } from './demo-evidence';

const MINUTE = 60_000;
const DAY = 24 * HOUR;

interface PastIncident {
  input: Omit<DemoIncidentInput, 'status' | 'signalState' | 'channel'>;
  /** Minutes from open to resolution. */
  resolvedAfterMinutes: number;
  closed?: boolean;
  confidence: number;
  rcaSummary: string;
  impact: string;
  conversation: ConversationTurn[];
  evidence: (openedAt: Date) => DemoEvidence[];
}

const PAST: PastIncident[] = [
  {
    input: {
      fingerprint: 'demo-payments-auth-failures',
      service: 'payments-gateway',
      severity: 'sev1',
      title: 'Payment authorization failures above 3% for 5 minutes',
      alertName: 'PaymentAuthFailuresHigh',
      openedMinutesAgo: 9 * 24 * 60,
    },
    resolvedAfterMinutes: 74,
    confidence: 93,
    rcaSummary:
      'The card processor began rejecting calls signed with the previous client certificate after its ' +
      'scheduled rotation. The gateway kept presenting the old certificate until its pods were restarted ' +
      'with the renewed secret.',
    impact:
      'About 6% of card payments failed for 74 minutes. Customers could retry successfully once resolved.',
    conversation: [
      {
        author: 'agent',
        content:
          'Authorization failures began at the same minute as a processor-side certificate rotation. Checking which certificate the gateway presents.',
        minutesAfterOpen: 3,
      },
      {
        author: 'human',
        content: 'Restarted payments-gateway pods with the renewed client secret.',
        minutesAfterOpen: 58,
        originSurface: 'dashboard',
      },
      {
        author: 'agent',
        content: 'Failure rate is back to 0.02% across two checks. Resolving.',
        minutesAfterOpen: 74,
      },
    ],
    evidence: (at) => [
      demoCall(
        'prometheus_query_range',
        {
          query:
            'sum(rate(payments_auth_total{result="declined_error"}[5m])) / sum(rate(payments_auth_total[5m]))',
        },
        demoMetric(at, 'payments-gateway', [0.0002, 0.03, 0.06, 0.06, 0.06, 0.059]),
      ),
      demoCall(
        'argocd_get_application_logs',
        { name: 'payments-gateway', podName: 'payments-gateway-84c6' },
        {
          log: 'tls: certificate verify failed: processor rejected client certificate (serial 4A:1F)\nretrying authorization attempt=2',
        },
      ),
      demoCall('kubernetes_list_pods', { namespace: 'payments' }, [
        { name: 'payments-gateway-84c6', status: 'Running', restarts: 0 },
      ]),
    ],
  },
  {
    input: {
      fingerprint: 'demo-checkout-errors',
      service: 'checkout-api',
      severity: 'sev2',
      title: 'Checkout error rate above 2% for 5 minutes',
      alertName: 'CheckoutErrorRateHigh',
      openedMinutesAgo: 5 * 60,
    },
    resolvedAfterMinutes: 38,
    confidence: 87,
    rcaSummary:
      'A promotion rule shipped in the 09:10 release raised an unhandled exception for carts that mixed ' +
      'gift cards and discount codes. Rolling the release back removed the failures.',
    impact:
      'About 2.4% of checkout requests returned 500 for 38 minutes, concentrated in mixed carts.',
    conversation: [
      {
        author: 'agent',
        content:
          'Errors cluster on carts holding both a gift card and a discount code, and began with the 09:10 release.',
        minutesAfterOpen: 4,
      },
      {
        author: 'human',
        content: 'Rolled checkout-api back to the previous revision.',
        minutesAfterOpen: 29,
        originSurface: 'dashboard',
      },
      {
        author: 'agent',
        content: 'Error rate is 0.1% and stable for 8 minutes. Marking resolved.',
        minutesAfterOpen: 38,
      },
    ],
    evidence: (at) => [
      demoCall(
        'prometheus_query_range',
        {
          query:
            'sum(rate(http_requests_total{service="checkout-api",code=~"5.."}[5m])) / sum(rate(http_requests_total{service="checkout-api"}[5m]))',
        },
        demoMetric(at, 'checkout-api', [0.001, 0.012, 0.024, 0.025, 0.023, 0.001]),
      ),
      demoCall(
        'argocd_get_application_logs',
        { name: 'checkout-api', podName: 'checkout-api-7d9f' },
        {
          log: "TypeError: cannot read properties of undefined (reading 'amount') at applyPromotion (promotions.ts:88)",
        },
      ),
      demoCall(
        'gitlab_read_file',
        { projectId: 'acme/checkout-config', path: 'flags.yaml', ref: 'main' },
        { error: 'Project is outside the configured connection scope.' },
        'error',
      ),
    ],
  },
  {
    input: {
      fingerprint: 'demo-notification-delay',
      service: 'notification-worker',
      severity: 'sev3',
      title: 'Notification delivery delay above 15 minutes',
      alertName: 'NotificationDeliveryDelayed',
      openedMinutesAgo: 4 * 24 * 60,
    },
    resolvedAfterMinutes: 160,
    confidence: 82,
    rcaSummary:
      'A marketing batch saturated the email provider rate limit, and order confirmations queued behind ' +
      'it on the same worker pool. Delay cleared once the batch finished.',
    impact: 'Order confirmation emails arrived up to 41 minutes late. No messages were lost.',
    conversation: [
      {
        author: 'agent',
        content:
          'Queue age is driven by one large batch ahead of transactional sends. The provider is returning 429 for part of it.',
        minutesAfterOpen: 5,
      },
      {
        author: 'agent',
        content:
          'The batch drained and queue age is under a minute. Resolving after a second check.',
        minutesAfterOpen: 160,
      },
    ],
    evidence: (at) => [
      demoCall(
        'prometheus_query_range',
        { query: 'max(notification_queue_oldest_message_age_seconds)' },
        demoMetric(at, 'notification-worker', [30, 420, 1260, 2460, 1800, 40]),
      ),
      demoCall(
        'argocd_get_application_logs',
        { name: 'notification-worker', podName: 'notification-worker-0' },
        {
          log: 'provider responded 429 Too Many Requests; backing off 30s\nbatch=spring-sale remaining=18400',
        },
      ),
    ],
  },
  {
    input: {
      fingerprint: 'demo-inventory-reconcile',
      service: 'inventory-service',
      severity: 'sev3',
      title: 'Inventory reconcile job failing for 3 consecutive runs',
      alertName: 'InventoryReconcileFailing',
      openedMinutesAgo: 17 * 24 * 60,
    },
    resolvedAfterMinutes: 6 * 60,
    closed: true,
    confidence: 90,
    rcaSummary:
      'The reconcile job exceeded its statement timeout after a supplier feed doubled in size. Batching ' +
      'the feed into smaller transactions let it complete.',
    impact:
      'Stock levels in search lagged by up to a day for the affected supplier. Checkout was unaffected.',
    conversation: [
      {
        author: 'agent',
        content:
          'Each failed run ends in a statement timeout on the supplier stock table. The feed is twice its usual size.',
        minutesAfterOpen: 6,
      },
      {
        author: 'human',
        content: 'Deployed the batched reconcile and re-ran the job.',
        minutesAfterOpen: 300,
        originSurface: 'dashboard',
      },
      {
        author: 'agent',
        content:
          'The reconcile completed in 5 minutes and stock levels match the supplier feed. Closing.',
        minutesAfterOpen: 360,
      },
    ],
    evidence: (at) => [
      demoCall(
        'argocd_get_application_logs',
        { name: 'inventory-service', podName: 'inventory-reconcile-28931' },
        {
          log: 'ERROR canceling statement due to statement timeout\nreconcile supplier=north rows=2410000 failed',
        },
      ),
      demoCall(
        'prometheus_query_range',
        { query: 'inventory_reconcile_duration_seconds' },
        demoMetric(at, 'inventory-service', [240, 250, 480, 900, 900, 310]),
      ),
    ],
  },
];

export type PastIncidents = Awaited<ReturnType<typeof seedPastIncidents>>;

/** Opens each past incident, resolves it, and stores its conversation and evidence. */
async function seedPastIncidents(deps: DemoSeedDeps) {
  const opened = new Map<
    string,
    { incidentId: string; openedAt: Date; evidence: DemoEvidence[] }
  >();
  for (const past of PAST) {
    const { incidentId, openedAt } = await openDemoIncident(deps, {
      ...past.input,
      channel: 'C-ALERTS-PROD',
      status: 'resolved',
      signalState: 'resolved',
    });
    const resolvedAt = new Date(openedAt.getTime() + past.resolvedAfterMinutes * MINUTE);
    await withTenant(deps.appDb, deps.tenantId, (tx) =>
      tx
        .update(incidents)
        .set({
          engineProvider: 'anthropic',
          engineModel: 'claude-opus-5-5',
          confidence: past.confidence,
          rcaSummary: past.rcaSummary,
          currentState: 'Healthy and at baseline.',
          impact: past.impact,
          recoveryState: 'verified',
          recoverySummary: 'Figures are at baseline and stayed there across two checks.',
          recoveryAttempt: 2,
          recoveryMaxChecks: 3,
          resolvedAt,
          assessmentUpdatedAt: resolvedAt,
          ...(past.closed
            ? { status: 'closed', closedAt: new Date(resolvedAt.getTime() + DAY) }
            : {}),
        })
        .where(eq(incidents.id, incidentId)),
    );
    await appendConversation(deps, incidentId, openedAt, past.conversation);
    const evidence = past.evidence(openedAt);
    await seedEvidence(deps, incidentId, openedAt, evidence);
    opened.set(past.input.fingerprint, { incidentId, openedAt, evidence });
  }
  return opened;
}

/** Jobs that failed for good, so the work queue page lists them. `jobs` is outside RLS, hence the admin connection. */
async function seedDeadJobs(deps: DemoSeedDeps, past: PastIncidents): Promise<void> {
  const rows = [
    {
      type: 'runbook.generate',
      stream: 'sre:runbook',
      incident: past.get('demo-payments-auth-failures')!.incidentId,
      lastError: 'model request timed out after 120000ms',
      attempts: 5,
      agoMs: 3 * DAY,
    },
    {
      type: 'triage',
      stream: 'sre:jobs',
      incident: past.get('demo-notification-delay')!.incidentId,
      lastError: 'investigation exceeded its 300s deadline and was stopped',
      attempts: 3,
      agoMs: 4 * DAY,
    },
  ];
  await deps.adminDb.insert(jobs).values(
    rows.map((row) => ({
      tenantId: deps.tenantId,
      type: row.type,
      stream: row.stream,
      payload: { incidentId: row.incident },
      status: 'dead',
      attempts: row.attempts,
      lastError: row.lastError,
      createdAt: new Date(deps.now.getTime() - row.agoMs - 10 * MINUTE),
      updatedAt: new Date(deps.now.getTime() - row.agoMs),
    })),
  );
}

/** Seeds past incidents, the postmortems of every incident, and the dead jobs. */
export async function seedHistory(
  deps: DemoSeedDeps,
  ids: { lead: string; orders: string; search: string; session: string },
): Promise<void> {
  const past = await seedPastIncidents(deps);
  await seedPostmortems(deps, past, ids.search);
  await seedDraftPostmortems(deps, [
    {
      incidentId: ids.lead,
      trigger: 'user_visible_impact',
      summary:
        'Checkout latency rose above 2s after a release raised worker concurrency past the connection-pool ceiling.',
      impact: 'Checkout is degraded for all customers while the incident is open.',
      cause:
        'Worker concurrency went from 8 to 32 while the pool limit stayed at 8, so workers queue on the pool.',
      resolution: 'Not yet resolved. The recommended action is a rollback of the release.',
      items: [
        {
          type: 'prevent',
          title: 'Fail the release pipeline when concurrency exceeds the pool limit',
        },
      ],
    },
    {
      incidentId: ids.orders,
      trigger: 'oncall_intervention',
      summary:
        'Order queue depth passed 5000 when one consumer kept a partition lease after a network blip.',
      impact: 'Order confirmation emails were delayed by up to 12 minutes. No orders were lost.',
      cause:
        'A consumer held its partition lease after a connection reset and stopped acknowledging.',
      resolution: 'Restarting the consumer released the lease and the backlog drained.',
      items: [
        { type: 'mitigate', title: 'Expire a partition lease when the holder stops acknowledging' },
      ],
    },
    {
      incidentId: ids.session,
      trigger: 'monitoring_failure',
      summary: 'Session store memory passed 90% and kept rising before any eviction began.',
      impact: 'No customer impact yet. Eviction would sign customers out of checkout.',
      cause: 'Session keys are written without an expiry on one login path, so memory only grows.',
      resolution: 'Not yet resolved.',
      items: [{ type: 'prevent', title: 'Require an expiry on every session key write' }],
    },
    ...[
      [
        'demo-checkout-errors',
        'user_visible_impact',
        'A promotion rule shipped in a release threw for carts mixing gift cards and discount codes.',
        'About 2.4% of checkout requests failed for 38 minutes.',
        'The promotion rule read an amount that is absent on gift card lines.',
        'The release was rolled back and the error rate returned to baseline.',
        'Cover mixed gift card and discount carts in the promotion tests',
      ],
      [
        'demo-notification-delay',
        'slow_resolution',
        'A marketing batch saturated the email provider rate limit and delayed order confirmations behind it.',
        'Confirmation emails arrived up to 41 minutes late. No messages were lost.',
        'Batch and transactional sends share one worker pool and one rate limit.',
        'The batch drained and queue age returned to normal.',
        'Send transactional email from its own worker pool',
      ],
      [
        'demo-inventory-reconcile',
        'slow_resolution',
        'The inventory reconcile job timed out after a supplier feed doubled in size.',
        'Stock levels in search lagged by up to a day for one supplier.',
        'The job processes a whole feed in one transaction, which outgrew the statement timeout.',
        'The job now batches the feed and completed in 5 minutes.',
        'Alert on reconcile duration before it reaches the timeout',
      ],
    ].map(([key, trigger, summary, impact, cause, resolution, item]) => ({
      incidentId: past.get(key!)!.incidentId,
      trigger: trigger as PostmortemTrigger,
      summary: summary!,
      impact: impact!,
      cause: cause!,
      resolution: resolution!,
      items: [{ type: 'prevent' as const, title: item! }],
    })),
  ]);
  await seedDeadJobs(deps, past);
}
