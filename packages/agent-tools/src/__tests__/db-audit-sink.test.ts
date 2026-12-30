// Live-infra test (mirrors knowledge-repo.test.ts / incident-repo.test.ts): the admin (superuser)
// role seeds the control-plane tenant + incident and cleans up; the sink runs as app_user so FORCE
// ROW LEVEL SECURITY binds. Proves the DB-backed audit sink persists an unredacted, tenant-scoped row,
// that RLS isolates reads bidirectionally, that the WITH CHECK policy rejects a forged insert, and that
// output holding a NUL byte or half of a surrogate pair is still stored, because jsonb rejects both.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  makeDb,
  tenants,
  incidents,
  agentToolCalls,
  createIncident,
  withTenant,
  type DbHandle,
} from '@sre/db';
import { makeArgoCdConnector } from '@sre/connectors';
import { connectorTools } from '../connector-tools';
import { makeDbAuditSink } from '../db-audit-sink';
import { runTool } from '../dispatch';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://sre:sre@localhost:5432/sre_platform';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://app_user:app@localhost:5432/sre_platform';

let admin: DbHandle;
let app: DbHandle;
let tenantA: string;
let tenantB: string;
let incidentA: string;
let incidentB: string;

beforeAll(async () => {
  admin = makeDb(ADMIN_URL);
  app = makeDb(APP_URL);
  tenantA = randomUUID();
  tenantB = randomUUID();
  await admin.db.insert(tenants).values([
    { id: tenantA, name: 'A' },
    { id: tenantB, name: 'B' },
  ]);
  incidentA = (
    await createIncident(app.db, tenantA, {
      fingerprint: `fp-${randomUUID()}`,
      alertSource: 'datadog',
      service: 'checkout',
      severity: 'sev2',
    })
  ).id;
  incidentB = (
    await createIncident(app.db, tenantB, {
      fingerprint: `fp-${randomUUID()}`,
      alertSource: 'prometheus',
      service: 'billing',
      severity: 'sev3',
    })
  ).id;
}, 30_000);

afterAll(async () => {
  if (admin) {
    await admin.db.delete(agentToolCalls).where(sql`tenant_id in (${tenantA}, ${tenantB})`);
    await admin.db.delete(incidents).where(sql`tenant_id in (${tenantA}, ${tenantB})`);
    await admin.db.delete(tenants).where(sql`id in (${tenantA}, ${tenantB})`);
    await admin.close();
  }
  if (app) await app.close();
});

describe('makeDbAuditSink persistence + RLS', () => {
  it('persists the row as given and isolates reads in both directions (RLS)', async () => {
    const sink = makeDbAuditSink({ db: app.db });
    const evidenceId = await sink.record({
      tool: 'datadog_search',
      tenantId: tenantA,
      incidentId: incidentA,
      input: { service: 'checkout', windowMinutes: 15, token: 'sk-secret-123' },
      latencyMs: 42,
      outcome: 'data',
    });

    // Before tenantB has a row of its own, RLS already hides tenantA's row from it.
    const rowsBEmpty = await withTenant(app.db, tenantB, (tx) => tx.select().from(agentToolCalls));
    expect(rowsBEmpty).toEqual([]);

    // tenantA reads its own row under RLS.
    const rowsA = await withTenant(app.db, tenantA, (tx) => tx.select().from(agentToolCalls));
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]!.id).toBe(evidenceId);
    expect(rowsA[0]!.tool).toBe('datadog_search');
    expect(rowsA[0]!.incidentId).toBe(incidentA);
    expect(rowsA[0]!.latencyMs).toBe(42);
    expect(rowsA[0]!.outcome).toBe('data');
    // Input is stored as given, without redaction.
    expect(rowsA[0]!.input).toEqual({
      service: 'checkout',
      windowMinutes: 15,
      token: 'sk-secret-123',
    });

    // Seed a tenantB row, then assert isolation holds in BOTH directions.
    await sink.record({
      tool: 'datadog_query_metrics',
      tenantId: tenantB,
      incidentId: incidentB,
      input: { service: 'billing', windowMinutes: 5 },
      latencyMs: 7,
      outcome: 'error',
    });

    // tenantB sees only its own row, never tenantA's.
    const rowsB = await withTenant(app.db, tenantB, (tx) => tx.select().from(agentToolCalls));
    expect(rowsB).toHaveLength(1);
    expect(rowsB[0]!.tool).toBe('datadog_query_metrics');
    expect(rowsB[0]!.incidentId).toBe(incidentB);

    // tenantA still sees only its own row, never tenantB's (the other direction).
    const rowsA2 = await withTenant(app.db, tenantA, (tx) => tx.select().from(agentToolCalls));
    expect(rowsA2).toHaveLength(1);
    expect(rowsA2[0]!.incidentId).toBe(incidentA);
  });

  it('rejects a forged cross-tenant insert via the WITH CHECK policy (write isolation)', async () => {
    // Raw insert, not the sink (which stamps the session tenant): under tenantA's session, forge
    // tenantB's id. app_user holds INSERT and both FKs are satisfied (tenantB and incidentA exist),
    // so the rejection is the tenant_isolation WITH CHECK policy, not a privilege or FK error.
    await expect(
      withTenant(app.db, tenantA, (tx) =>
        tx.insert(agentToolCalls).values({
          tenantId: tenantB,
          incidentId: incidentA,
          tool: 'datadog_search',
          input: { forged: true },
          latencyMs: 1,
          outcome: 'data',
        }),
      ),
    ).rejects.toThrow();
  });

  it('stores a log tail whose cut lands inside a character', async () => {
    // A split character would be stored as a replacement character, so the cut must drop it.
    const kept = 'x'.repeat(64 * 1024 - 1);
    const fetchImpl = (async (url: string | URL | Request) =>
      new URL(String(url)).pathname.endsWith('/logs')
        ? new Response(JSON.stringify({ result: { content: `😀${kept}` } }))
        : Response.json({
            metadata: { name: 'api', namespace: 'argocd', uid: 'uid-api' },
            spec: { project: 'default' },
            status: {},
          })) as typeof fetch;
    const connector = makeArgoCdConnector(
      {
        id: randomUUID(),
        name: 'Argo CD',
        tenantId: tenantA,
        type: 'argocd',
        settings: {
          account: 'sre-platform',
          baseUrl: 'https://argocd.example.com',
          applicationsInAnyNamespace: false,
          applications: [{ project: 'default', name: 'api' }],
        },
        getCredential: async () => 'token-abc',
      },
      fetchImpl,
      async () => ['93.184.216.34'],
    );
    const tool = connectorTools(connector).find((t) => t.name.endsWith('get_application_logs'))!;

    const result = await runTool(
      tool,
      {
        tenantId: tenantA,
        incidentId: incidentA,
        service: 'checkout',
        resolveConnectors: async () => [connector],
        audit: makeDbAuditSink({ db: app.db }),
      },
      { name: 'api' },
    );

    const [row] = await withTenant(app.db, tenantA, (tx) =>
      tx
        .select()
        .from(agentToolCalls)
        .where(sql`id = ${result.evidenceId}`),
    );
    expect((row!.output as { log: string }).log === kept).toBe(true);
  });

  it.each([
    ['a NUL byte', 'before\u0000after'],
    ['half of a surrogate pair', 'before\ud83dafter'],
  ])('stores a tool result that arrives with %s', async (_name, line) => {
    const evidenceId = await makeDbAuditSink({ db: app.db }).record({
      tool: 'kubernetes_get_pod_logs',
      tenantId: tenantA,
      incidentId: incidentA,
      input: { query: line },
      latencyMs: 1,
      outcome: 'data',
      // The whole emoji and the literal backslash text are valid and must survive unchanged.
      output: { lines: [line, '😀 \\u0000'], labels: { [line]: null } },
    });

    const [row] = await withTenant(app.db, tenantA, (tx) =>
      tx
        .select()
        .from(agentToolCalls)
        .where(sql`id = ${evidenceId}`),
    );
    expect(row).toMatchObject({
      input: { query: 'before\ufffdafter' },
      output: {
        lines: ['before\ufffdafter', '😀 \\u0000'],
        labels: { 'before\ufffdafter': null },
      },
    });
  });
});
