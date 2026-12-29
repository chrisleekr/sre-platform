import type { InvestigationGap, InvestigationGapCategory } from '@sre/contracts';
import { and, desc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Db } from './client';
import { withTenant } from './rls';
import { incidents, investigationRuns } from './schema';

// Other categories are gaps the investigator can still close without a person.
const HUMAN_CATEGORIES: ReadonlySet<InvestigationGapCategory> = new Set([
  'missing_capability',
  'operator_decision',
  'historical_gap',
]);

/** The questions the latest investigation of one recurring alert left for a human. */
export interface StandingQuestions {
  monitorKey: string;
  incidentId: string;
  incidentTitle: string | null;
  /** Investigations of this alert that completed and started inside the window. */
  investigations: number;
  lastInvestigatedAt: Date;
  questions: Array<{ question: string; category: InvestigationGapCategory }>;
}

/**
 * Lists open human questions once per alert, the most investigated alert first.
 *
 * @param db - RLS-scoped connection.
 * @param tenantId - Workspace whose investigations are read.
 * @param options - Window in days, default 14, and maximum alerts, default 50.
 */
export async function listStandingQuestions(
  db: Db,
  tenantId: string,
  options: { sinceDays?: number; limit?: number } = {},
): Promise<StandingQuestions[]> {
  const { sinceDays = 14, limit = 50 } = options;
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .selectDistinctOn([investigationRuns.triggerMonitorKey], {
        monitorKey: investigationRuns.triggerMonitorKey,
        incidentId: incidents.id,
        incidentTitle: incidents.title,
        // Window functions run before DISTINCT ON, so this counts the whole group.
        investigations: sql<number>`(count(*) over (partition by ${investigationRuns.triggerMonitorKey}))::int`,
        lastInvestigatedAt: investigationRuns.completedAt,
        unknowns: sql<unknown>`${investigationRuns.result}->'unknowns'`,
      })
      .from(investigationRuns)
      .innerJoin(
        incidents,
        and(
          eq(incidents.tenantId, investigationRuns.tenantId),
          eq(incidents.id, investigationRuns.incidentId),
        ),
      )
      .where(
        and(
          eq(investigationRuns.operation, 'investigate'),
          eq(investigationRuns.admissionDenied, false),
          // A failed run records no questions, so it must not hide the ones before it.
          inArray(investigationRuns.outcome, [
            'conclusive',
            'inconclusive',
            'blocked_missing_capability',
          ]),
          isNotNull(investigationRuns.completedAt),
          isNotNull(investigationRuns.triggerMonitorKey),
          gte(investigationRuns.startedAt, new Date(Date.now() - sinceDays * 86_400_000)),
          sql`${investigationRuns.result}->'review'->>'status' is distinct from 'failed'`,
        ),
      )
      .orderBy(
        investigationRuns.triggerMonitorKey,
        desc(investigationRuns.completedAt),
        desc(investigationRuns.id),
      ),
  );
  // The limit applies after filtering, so alerts with nothing to ask do not use up rows.
  return rows
    .flatMap(({ unknowns, monitorKey, lastInvestigatedAt, ...row }) => {
      const questions = (Array.isArray(unknowns) ? (unknowns as InvestigationGap[]) : [])
        .filter((gap) => HUMAN_CATEGORIES.has(gap.category))
        .map(({ question, category }) => ({ question, category }));
      // The query excludes null keys and completion times; the column types do not say so.
      return questions.length > 0
        ? [
            {
              ...row,
              monitorKey: monitorKey!,
              lastInvestigatedAt: lastInvestigatedAt!,
              questions,
            },
          ]
        : [];
    })
    .sort((a, b) => b.investigations - a.investigations)
    .slice(0, limit);
}
