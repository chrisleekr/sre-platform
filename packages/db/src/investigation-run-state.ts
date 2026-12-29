import type { InvestigationOperation } from '@sre/contracts';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Tx } from './rls';
import { investigationRuns } from './schema';

/**
 * Marks interrupted runs terminal before a newer manual attempt starts.
 *
 * @param tx - Existing transaction that carries tenant scope.
 * @param incidentId - Incident whose pending attempts are superseded.
 */
export async function supersedePendingRunsTx(tx: Tx, incidentId: string): Promise<void> {
  await tx
    .update(investigationRuns)
    .set({
      outcome: 'failed',
      result: {
        summary: 'A newer attempt superseded this interrupted investigation run.',
        reason: 'superseded_pending_run',
      },
      completedAt: sql`now()`,
    })
    .where(
      and(eq(investigationRuns.incidentId, incidentId), isNull(investigationRuns.completedAt)),
    );
}

/**
 * Reports whether an incident already owns an unfinished investigation attempt.
 *
 * @param tx - Existing transaction that carries tenant scope.
 * @param incidentId - Incident checked for pending work.
 */
export async function hasPendingIncidentRunTx(tx: Tx, incidentId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: investigationRuns.id })
    .from(investigationRuns)
    .where(and(eq(investigationRuns.incidentId, incidentId), isNull(investigationRuns.completedAt)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Reuses the admission created by an earlier delivery of the same durable queue job.
 *
 * @param tx - Existing transaction that carries tenant scope.
 * @param tenantId - Tenant that owns the queue job.
 * @param incidentId - Incident targeted by the queue job.
 * @param jobId - Durable queue job identifier.
 * @param operation - Investigation operation assigned to the job.
 */
export async function existingJobAdmissionTx(
  tx: Tx,
  tenantId: string,
  incidentId: string,
  jobId: string,
  operation: InvestigationOperation,
) {
  const [existing] = await tx
    .select({
      id: investigationRuns.id,
      admissionDenied: investigationRuns.admissionDenied,
      budget: investigationRuns.triggerBudget,
    })
    .from(investigationRuns)
    .where(
      and(
        eq(investigationRuns.tenantId, tenantId),
        eq(investigationRuns.incidentId, incidentId),
        eq(investigationRuns.jobId, jobId),
        eq(investigationRuns.operation, operation),
        or(isNull(investigationRuns.completedAt), eq(investigationRuns.admissionDenied, true)),
      ),
    )
    .limit(1);
  return existing
    ? { id: existing.id, admitted: !existing.admissionDenied, budget: existing.budget }
    : null;
}

/** A withdrawn run holds only a notice that a responder wrote while it ran. */
const notWithdrawn = sql`${investigationRuns.result}->'review'->>'withdrawn' is null`;

/**
 * Reads the newest concluded finding for any of these monitors.
 *
 * @remarks A capped episode otherwise tells the responder nothing about an alert that was just
 * investigated. Denied, failed, withheld and withdrawn runs are skipped, and so are recovery checks,
 * which say the alert cleared.
 *
 * @param tx - Existing transaction that carries tenant scope.
 * @param monitorKeys - Monitors of the capped episode.
 */
export async function latestMonitorRunSummaryTx(
  tx: Tx,
  monitorKeys: readonly string[],
): Promise<{ incidentId: string; summary: string } | null> {
  if (monitorKeys.length === 0) return null;
  const keys = sql.join(
    monitorKeys.map((monitorKey) => sql`${monitorKey}`),
    sql`, `,
  );
  const [row] = await tx
    .select({
      incidentId: investigationRuns.incidentId,
      summary: sql<string | null>`${investigationRuns.result}->>'summary'`,
    })
    .from(investigationRuns)
    .where(
      and(
        eq(investigationRuns.admissionDenied, false),
        inArray(investigationRuns.operation, ['investigate', 'reassess']),
        inArray(investigationRuns.outcome, [
          'conclusive',
          'inconclusive',
          'blocked_missing_capability',
        ]),
        sql`${investigationRuns.triggerMonitorKeys} && array[${keys}]::text[]`,
        // A run whose review failed holds only a notice that its result is withheld.
        sql`${investigationRuns.result}->'review'->>'status' is distinct from 'failed'`,
        notWithdrawn,
      ),
    )
    .orderBy(desc(investigationRuns.completedAt))
    .limit(1);
  return row?.summary ? { incidentId: row.incidentId, summary: row.summary } : null;
}

/**
 * Finds the reviewed full investigation a new episode is checked against before another one runs.
 *
 * @remarks Prefers the newest supported result of the same monitors within 7 days, so each pattern
 * still gets a full investigation at least weekly. Otherwise takes a supported result finished in
 * the last 10 minutes, which is usually another symptom of the same fault. A result that was itself
 * a short check is never returned, so one wrong match cannot carry forward.
 *
 * @param tx - Existing transaction that carries tenant scope.
 * @param incidentId - The new episode, excluded from the search.
 * @param monitorKeys - Monitors of the new episode.
 */
export async function earlierEpisodeTx(
  tx: Tx,
  incidentId: string,
  monitorKeys: readonly string[],
): Promise<{
  incidentId: string;
  relation: 'recurrence' | 'concurrent';
  episodes: number;
  outcome: string;
  result: unknown;
} | null> {
  const reviewedFull = and(
    eq(investigationRuns.admissionDenied, false),
    eq(investigationRuns.operation, 'investigate'),
    inArray(investigationRuns.outcome, [
      'conclusive',
      'inconclusive',
      'blocked_missing_capability',
    ]),
    sql`${investigationRuns.incidentId} <> ${incidentId}`,
    sql`${investigationRuns.result}->'review'->>'status' = 'supported'`,
    sql`${investigationRuns.result}->'review'->>'earlierEpisode' is distinct from 'matched'`,
    notWithdrawn,
  );
  const columns = {
    incidentId: investigationRuns.incidentId,
    outcome: investigationRuns.outcome,
    result: investigationRuns.result,
  };
  if (monitorKeys.length > 0) {
    const sameMonitor = sql`${investigationRuns.triggerMonitorKeys} && array[${sql.join(
      monitorKeys.map((monitorKey) => sql`${monitorKey}`),
      sql`, `,
    )}]::text[]`;
    const [row] = await tx
      .select(columns)
      .from(investigationRuns)
      .where(
        and(
          reviewedFull,
          sameMonitor,
          sql`${investigationRuns.completedAt} > now() - interval '7 days'`,
        ),
      )
      .orderBy(desc(investigationRuns.completedAt))
      .limit(1);
    if (row?.outcome) {
      const [count] = await tx
        .select({ episodes: sql<number>`count(distinct ${investigationRuns.incidentId})::int` })
        .from(investigationRuns)
        .where(
          and(
            sameMonitor,
            sql`${investigationRuns.incidentId} <> ${incidentId}`,
            sql`${investigationRuns.startedAt} > now() - interval '30 days'`,
          ),
        );
      return {
        ...row,
        outcome: row.outcome,
        relation: 'recurrence',
        episodes: count?.episodes ?? 1,
      };
    }
  }
  const [row] = await tx
    .select(columns)
    .from(investigationRuns)
    .where(and(reviewedFull, sql`${investigationRuns.completedAt} > now() - interval '10 minutes'`))
    .orderBy(desc(investigationRuns.completedAt))
    .limit(1);
  return row?.outcome
    ? { ...row, outcome: row.outcome, relation: 'concurrent', episodes: 0 }
    : null;
}
