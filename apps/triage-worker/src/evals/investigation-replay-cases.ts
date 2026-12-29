import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod';
import type { TriageResult } from '../engine/types';

export const replayCaseSchema = z.object({
  name: z.string().min(1),
  incident: z.object({
    id: z.string(),
    tenantId: z.string(),
    service: z.string(),
    severity: z.string(),
    fingerprint: z.string(),
    alertSource: z.string(),
  }),
  alert: z.unknown(),
  evidence: z.array(
    z.object({
      // The recorded evidence reader only accepts UUIDs.
      id: z.uuid(),
      tool: z.string(),
      input: z.unknown(),
      output: z.unknown(),
      createdAt: z.string(),
      outcome: z.string().optional(),
    }),
  ),
  expected: z.object({
    outcome: z.enum(['conclusive', 'inconclusive', 'blocked_missing_capability']),
    // An empty list would count every result as a cause match.
    causeKeywords: z.array(z.string().min(1)).min(1),
  }),
});

export type ReplayCase = z.infer<typeof replayCaseSchema>;

/** Cases hold production data, so the default directory is ignored by git.
 * @param env - Source of the directory override.
 */
export function replayCaseDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.INVESTIGATION_REPLAY_CASES || fileURLToPath(new URL('../../.replay-cases', import.meta.url))
  );
}

/** Read every JSON case in name order; a missing directory holds no cases.
 * @param directory - Folder of case files.
 */
export async function loadReplayCases(directory: string): Promise<ReplayCase[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const cases: ReplayCase[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const text = await readFile(join(directory, name), 'utf8');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // The parser message quotes file content, which is production data.
      throw new Error(`Invalid replay case ${name}: not valid JSON`);
    }
    const parsed = replayCaseSchema.safeParse(json);
    if (!parsed.success)
      throw new Error(`Invalid replay case ${name}: ${z.prettifyError(parsed.error)}`);
    cases.push(parsed.data);
  }
  return cases;
}

/** Compare one replayed conclusion with the human-reviewed expectation.
 * @param result - Reviewed engine result.
 * @param expected - Outcome and cause keywords from the case.
 */
export function scoreReplay(
  result: Pick<TriageResult, 'outcome' | 'summary' | 'rankedHypotheses' | 'review'>,
  expected: ReplayCase['expected'],
): { outcomeMatch: boolean; causeMatch: boolean; reviewStatus: string | null } {
  const hypotheses = result.rankedHypotheses ?? [];
  const leading = hypotheses.find((item) => item.state === 'leading') ?? hypotheses[0];
  const text = `${leading?.hypothesis ?? ''}\n${result.summary}`.toLowerCase();
  return {
    outcomeMatch: result.outcome === expected.outcome,
    causeMatch: expected.causeKeywords.every((keyword) => text.includes(keyword.toLowerCase())),
    reviewStatus: result.review?.status ?? null,
  };
}
