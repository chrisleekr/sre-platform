import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  agentToolCalls,
  incidents,
  incidentSignals,
  investigationRuns,
  jobs,
  listTenants,
  makeDb,
  withTenant,
  type Db,
} from '@sre/db';
import {
  replayCaseDirectory,
  replayCaseSchema,
  type ReplayCase,
} from './investigation-replay-cases';

/** Find the run under each tenant's own scope, because a run id alone does not name its tenant. */
export async function readCase(
  db: Db,
  runId: string,
  name: string,
  causeKeywords: string[],
): Promise<ReplayCase> {
  for (const { id: tenantId } of await listTenants(db)) {
    const found = await db.transaction(async (tx) => {
      await tx.execute(sql`set transaction read only`);
      return withTenant(tx, tenantId, async () => {
        // Explicit tenant filters: the jobs table has no row policy and a superuser URL skips them.
        const [run] = await tx
          .select()
          .from(investigationRuns)
          .where(and(eq(investigationRuns.tenantId, tenantId), eq(investigationRuns.id, runId)));
        if (!run) return null;
        const [incident] = await tx
          .select()
          .from(incidents)
          .where(and(eq(incidents.tenantId, tenantId), eq(incidents.id, run.incidentId)));
        if (!incident) throw new Error('The run has no incident.');
        const rows = run.evidenceIds.length
          ? await tx
              .select()
              .from(agentToolCalls)
              .where(
                and(
                  eq(agentToolCalls.tenantId, tenantId),
                  eq(agentToolCalls.incidentId, run.incidentId),
                  inArray(agentToolCalls.id, run.evidenceIds),
                ),
              )
          : [];
        const [job] = run.jobId
          ? await tx
              .select({ payload: jobs.payload })
              .from(jobs)
              .where(and(eq(jobs.tenantId, tenantId), eq(jobs.id, run.jobId)))
          : [];
        // Finished jobs are pruned, so an older run falls back to the alert its incident kept.
        const [signal] = await tx
          .select({
            provider: incidentSignals.provider,
            alertName: incidentSignals.alertName,
            labels: incidentSignals.labels,
            annotations: incidentSignals.annotations,
            startsAt: incidentSignals.startsAt,
            summary: incidentSignals.summary,
          })
          .from(incidentSignals)
          .where(
            and(
              eq(incidentSignals.tenantId, tenantId),
              eq(incidentSignals.incidentId, run.incidentId),
            ),
          )
          .orderBy(asc(incidentSignals.firstSeenAt))
          .limit(1);
        const alert = (job?.payload as { alert?: unknown })?.alert ?? signal ?? null;
        return { run, incident, rows, alert };
      });
    });
    if (!found) continue;

    const { run, incident, rows, alert } = found;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const evidence = run.evidenceIds.flatMap((id) => {
      const row = byId.get(id);
      return row
        ? [
            {
              id: row.id,
              tool: row.tool,
              input: row.input,
              output: row.output,
              createdAt: row.createdAt.toISOString(),
              outcome: row.outcome,
            },
          ]
        : [];
    });
    console.log(
      JSON.stringify({
        event: 'records_read',
        evidence: evidence.length,
        missingEvidence: run.evidenceIds.length - evidence.length,
        alert: alert !== null,
      }),
    );
    return replayCaseSchema.parse({
      name,
      incident: {
        id: incident.id,
        tenantId,
        service: incident.service,
        severity: incident.severity,
        fingerprint: incident.fingerprint,
        alertSource: incident.alertSource,
      },
      alert,
      evidence,
      // Throws for a pending, failed or budget-exhausted run, which has no outcome to expect.
      expected: { outcome: run.outcome, causeKeywords },
    });
  }
  throw new Error('No tenant has that investigation run.');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      run: { type: 'string' },
      name: { type: 'string' },
      cause: { type: 'string', multiple: true },
    },
  });
  const url = process.env.DATABASE_URL;
  if (!url || !values.run || !values.name || !values.cause?.length)
    throw new Error(
      'Set DATABASE_URL and pass --run <id> --name <case-name> --cause <keyword> [--cause ...].',
    );
  if (!/^[\w-]+$/.test(values.name))
    throw new Error('--name may hold only letters, digits, underscores and hyphens.');
  const source = makeDb(url);
  try {
    const item = await readCase(
      source.db,
      values.run,
      values.name,
      values.cause.map((keyword) => keyword.toLowerCase()),
    );
    const directory = replayCaseDirectory();
    await mkdir(directory, { recursive: true });
    const file = join(directory, `${values.name}.json`);
    // Exclusive create, so a repeat export cannot overwrite a human-corrected expectation.
    await writeFile(file, `${JSON.stringify(item, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(file);
  } finally {
    await source.close();
  }
}

// Guarded so a test can import readCase without running the export.
if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'UnknownError');
    process.exitCode = 1;
  });
