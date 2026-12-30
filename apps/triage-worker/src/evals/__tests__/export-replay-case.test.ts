// Live-infra test: the export reads a run the way an operator's database URL would.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  agentToolCalls,
  createIncident,
  incidents,
  incidentSignals,
  investigationRuns,
  makeDb,
  tenants,
  type DbHandle,
} from '@sre/db';
import { readCase } from '../export-replay-case';

let admin: DbHandle;
let app: DbHandle;
const tenantId = randomUUID();

beforeAll(async () => {
  admin = makeDb(process.env.DATABASE_URL!);
  app = makeDb(process.env.APP_DATABASE_URL!);
  await admin.db.insert(tenants).values({ id: tenantId, name: 'replay export' });
}, 30_000);

afterAll(async () => {
  await admin.db.delete(investigationRuns).where(eq(investigationRuns.tenantId, tenantId));
  await admin.db.delete(agentToolCalls).where(eq(agentToolCalls.tenantId, tenantId));
  await admin.db.delete(incidentSignals).where(eq(incidentSignals.tenantId, tenantId));
  await admin.db.delete(incidents).where(eq(incidents.tenantId, tenantId));
  await admin.db.delete(tenants).where(eq(tenants.id, tenantId));
  await admin.close();
  await app.close();
});

test('exports a run as a case holding only the evidence it cited', async () => {
  const incident = await createIncident(app.db, tenantId, {
    fingerprint: `replay-${randomUUID()}`,
    alertSource: 'alertmanager',
    service: 'checkout',
    severity: 'sev2',
    title: 'replay export',
  });
  const call = (tool: string) => ({
    tenantId,
    incidentId: incident.id,
    tool,
    input: { query: tool },
    output: { rows: 1 },
    latencyMs: 1,
    outcome: 'data',
  });
  const [cited, uncited] = await admin.db
    .insert(agentToolCalls)
    .values([call('metrics'), call('logs')])
    .returning({ id: agentToolCalls.id });
  const pruned = randomUUID();
  const [run] = await admin.db
    .insert(investigationRuns)
    .values({
      tenantId,
      incidentId: incident.id,
      operation: 'investigate',
      outcome: 'inconclusive',
      evidenceIds: [cited!.id, pruned],
      result: {},
      completedAt: new Date(),
    })
    .returning({ id: investigationRuns.id });

  const item = await readCase(admin.db, run!.id, 'case-a', ['disk']);

  expect(item.incident).toMatchObject({ id: incident.id, tenantId, service: 'checkout' });
  expect(item.expected).toEqual({ outcome: 'inconclusive', causeKeywords: ['disk'] });
  // A cited record that was pruned is skipped, and an uncited one is not exported.
  expect(item.evidence.map((record) => [record.id, record.tool])).toEqual([[cited!.id, 'metrics']]);
  expect(item.evidence.some((record) => record.id === uncited!.id)).toBe(false);
  expect(item.alert).toBeNull();

  // The job that carried the alert is pruned, so the incident's own signal stands in.
  await admin.db.insert(incidentSignals).values({
    tenantId,
    incidentId: incident.id,
    surface: 'slack',
    channel: 'test',
    externalMessageId: incident.id,
    state: 'firing',
    lastEventType: 'opened',
    summary: 'TargetDown',
    contentHash: incident.id,
    lastEventKey: incident.id,
    lastEventAt: new Date(),
    alertName: 'TargetDown',
    labels: { job: 'kube-proxy' },
  });
  const withSignal = await readCase(admin.db, run!.id, 'case-c', ['disk']);
  expect(withSignal.alert).toMatchObject({
    alertName: 'TargetDown',
    labels: { job: 'kube-proxy' },
  });

  await expect(readCase(admin.db, randomUUID(), 'case-b', ['disk'])).rejects.toThrow(
    'No tenant has that investigation run.',
  );
}, 30_000);
