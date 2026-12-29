import { earlierEpisodeTx, withTenant, type Db } from '@sre/db';
import type { EarlierEpisode } from '../engine/types';

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is Record<string, unknown> => typeof item === 'object' && item !== null,
      )
    : [];

/**
 * A stored result is model-written JSON, so every field is read defensively and bounded before it
 * reaches another prompt. Returns undefined when it holds no usable summary.
 * @param row - The earlier run found for this episode.
 */
export function toEarlierEpisode(
  row: NonNullable<Awaited<ReturnType<typeof earlierEpisodeTx>>>,
): EarlierEpisode | undefined {
  const result = (row.result ?? {}) as Record<string, unknown>;
  const summary = text(result.summary, 1_000);
  if (!summary) return undefined;
  return {
    incidentId: row.incidentId,
    relation: row.relation,
    episodes: row.episodes,
    assessment: {
      outcome: row.outcome,
      summary,
      confidence: typeof result.confidence === 'number' ? result.confidence : null,
      currentState: text(result.currentState, 500),
      impact: text(result.impact, 1_000),
      hypotheses: list(result.rankedHypotheses)
        .slice(0, 3)
        .flatMap((item) => {
          const hypothesis = text(item.hypothesis, 1_000);
          return hypothesis
            ? [
                {
                  hypothesis,
                  confidence: typeof item.confidence === 'number' ? item.confidence : 0,
                  ...(typeof item.state === 'string' ? { state: item.state } : {}),
                  evidence: text(item.evidence, 1_500) ?? '',
                },
              ]
            : [];
        }),
      unknowns: list(result.unknowns)
        .slice(0, 8)
        .flatMap((item) => {
          const question = text(item.question, 600);
          return question
            ? [{ question, category: typeof item.category === 'string' ? item.category : '' }]
            : [];
        }),
      nextStep: text(result.nextStep, 1_000),
    },
  };
}

/**
 * A lookup failure must not block triage, so it degrades to a full investigation.
 * @param db - RLS-scoped connection.
 * @param tenantId - Workspace that owns the incident.
 * @param incidentId - The new episode.
 * @param monitorKeys - Monitors of the new episode.
 */
export async function loadEarlierEpisode(
  db: Db,
  tenantId: string,
  incidentId: string,
  monitorKeys: readonly string[],
): Promise<EarlierEpisode | undefined> {
  try {
    const row = await withTenant(db, tenantId, (tx) =>
      earlierEpisodeTx(tx, incidentId, monitorKeys),
    );
    return row ? toEarlierEpisode(row) : undefined;
  } catch {
    return undefined;
  }
}
