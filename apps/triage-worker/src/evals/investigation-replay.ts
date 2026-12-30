import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { eq } from 'drizzle-orm';
import { makeDb, makePlatformSecretStore, tenants, llmInvocations } from '@sre/db';
import { runMigrations } from '../../../../packages/db/src/migrate';
import { PlatformSettings, llmRuntimeFingerprint } from '@sre/platform-settings';
import { DEFAULT_MAX_PROCESSING_MS } from '@sre/queue';
import { makeLlmRuntimeManager } from '../llm-runtime';
import type { InvestigationEvidence, TriageRuntime } from '../engine/types';
import { withEvaluationReport } from './evaluation-report';
import {
  loadReplayCases,
  replayCaseDirectory,
  scoreReplay,
  type ReplayCase,
} from './investigation-replay-cases';

/** No connector tools, so the model concludes from recorded evidence alone. */
function replayRuntime(item: ReplayCase, signal: AbortSignal): TriageRuntime {
  const records = new Map<string, InvestigationEvidence>(
    item.evidence.map((record) => [record.id, record]),
  );
  return {
    tools: [],
    signal,
    // Page reads are kept so a conclusion that cites one can still be reviewed.
    readEvidence: async (id) => records.get(id) ?? null,
    ctx: {
      tenantId: item.incident.tenantId,
      incidentId: item.incident.id,
      service: item.incident.service,
      resolveConnectors: async () => [],
      audit: {
        async record(entry) {
          const id = randomUUID();
          records.set(id, {
            id,
            tool: entry.tool,
            input: entry.input,
            output: entry.output,
            createdAt: new Date(),
            outcome: entry.outcome,
          });
          return id;
        },
      },
    },
    onStep: async () => undefined,
  };
}

/** Replay recorded investigations with the selected model and disposable telemetry storage. */
async function main(): Promise<void> {
  if (!process.argv.includes('--run'))
    throw new Error('Pass --run to authorize model calls for replay evaluation.');
  const sourceUrl = process.env.DATABASE_URL;
  if (!sourceUrl || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(sourceUrl).hostname))
    throw new Error('Evaluation configuration must come from a loopback development database.');
  const directory = replayCaseDirectory();
  const cases = await loadReplayCases(directory);
  if (!cases.length) throw new Error(`No replay cases in ${directory}`);
  const source = makeDb(sourceUrl);
  const redis = new Redis(process.env.VALKEY_URL ?? 'redis://localhost:6379', {
    lazyConnect: true,
  });
  const selected = await new PlatformSettings(source.db, redis, { env: process.env }).llmRuntime();
  const fingerprint = llmRuntimeFingerprint(selected.config);
  const secrets = makePlatformSecretStore(source.db, process.env.SECRETS_MASTER_KEY!);
  const pg = await new PostgreSqlContainer('pgvector/pgvector:pg16')
    .withDatabase('sre_platform')
    .withUsername('sre')
    .withPassword('sre')
    .start();
  const evaluation = makeDb(pg.getConnectionUri());
  const tenantId = randomUUID();
  const state = {
    passed: 0,
    failed: 0,
    currentCase: null as string | null,
    cases: cases.length,
    outcomeMatches: 0,
    causeMatches: 0,
    reviewsSupported: 0,
  };
  try {
    await runMigrations(pg.getConnectionUri());
    await evaluation.db.insert(tenants).values({ id: tenantId, name: 'Investigation replay' });
    const manager = makeLlmRuntimeManager({
      db: evaluation.db,
      settings: { llmRuntime: async () => selected },
      secrets,
    });
    await withEvaluationReport(
      state,
      async () => {
        console.log(
          JSON.stringify({
            event: 'configuration',
            model: selected.config.model,
            provider: selected.config.provider,
            runtime: selected.config.runtime,
            fingerprint,
          }),
        );
        for (const item of cases) {
          state.currentCase = item.name;
          const signal = AbortSignal.timeout(DEFAULT_MAX_PROCESSING_MS);
          const deadlineAt = Date.now() + DEFAULT_MAX_PROCESSING_MS;
          // The managed engine is already the reviewed one.
          const result = await manager.execute(
            { tenantId, operation: 'investigate', signal },
            ({ engine }) =>
              engine.investigate(
                { incident: item.incident, alert: item.alert, evidence: item.evidence },
                { ...replayRuntime(item, signal), deadlineAt },
              ),
          );
          const score = scoreReplay(result, item.expected);
          if (score.outcomeMatch && score.causeMatch) state.passed += 1;
          else state.failed += 1;
          if (score.outcomeMatch) state.outcomeMatches += 1;
          if (score.causeMatch) state.causeMatches += 1;
          if (score.reviewStatus === 'supported') state.reviewsSupported += 1;
          console.log(
            JSON.stringify({ event: 'case', name: item.name, outcome: result.outcome, ...score }),
          );
        }
        state.currentCase = null;
      },
      () =>
        evaluation.db
          .select({
            operation: llmInvocations.operation,
            requests: llmInvocations.requestCount,
            input: llmInvocations.inputTokens,
            output: llmInvocations.outputTokens,
            configuredCostUsd: llmInvocations.configuredCostUsd,
          })
          .from(llmInvocations)
          .where(eq(llmInvocations.tenantId, tenantId)),
      (record) => console.log(JSON.stringify(record)),
    );
  } finally {
    await evaluation.close();
    await pg.stop();
    await source.close();
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      event: 'evaluation_stopped',
      error: error instanceof Error ? error.name : 'UnknownError',
      // Messages raised before any model call are code-owned and name the bad input.
      ...(error instanceof Error && /replay|loopback|--run/i.test(error.message)
        ? { message: error.message }
        : {}),
    }),
  );
  process.exitCode = 1;
});
