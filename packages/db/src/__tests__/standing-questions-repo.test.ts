// Live-infra test: the repo runs as app_user so RLS binds.
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  createIncident,
  incidents,
  investigationRuns,
  listStandingQuestions,
  makeDb,
  tenants,
  type DbHandle,
} from '../index';

let admin: DbHandle;
let app: DbHandle;
const tenantA = randomUUID();
const tenantB = randomUUID();

beforeAll(async () => {
  admin = makeDb(process.env.DATABASE_URL!);
  app = makeDb(process.env.APP_DATABASE_URL!);
  await admin.db.insert(tenants).values([
    { id: tenantA, name: 'standing A' },
    { id: tenantB, name: 'standing B' },
  ]);
}, 30_000);

afterAll(async () => {
  await admin.db.delete(investigationRuns).where(eq(investigationRuns.tenantId, tenantA));
  await admin.db.delete(incidents).where(eq(incidents.tenantId, tenantA));
  await admin.db.delete(tenants).where(sql`id in (${tenantA}, ${tenantB})`);
  await admin.close();
  await app.close();
});

const ask = (question: string, category = 'operator_decision') => ({
  question,
  category,
  evidenceKind: null,
  attemptedEvidenceIds: [],
});

async function seedRun(
  monitorKey: string,
  minutesAgo: number,
  result: Record<string, unknown>,
  admissionDenied = false,
  extra: Partial<typeof investigationRuns.$inferInsert> = {},
): Promise<string> {
  const incident = await createIncident(app.db, tenantA, {
    fingerprint: `standing-${randomUUID()}`,
    alertSource: 'alertmanager',
    service: 'checkout',
    severity: 'sev2',
    title: `${monitorKey} ${minutesAgo}`,
  });
  const at = new Date(Date.now() - minutesAgo * 60_000);
  await admin.db.insert(investigationRuns).values({
    tenantId: tenantA,
    incidentId: incident.id,
    operation: 'investigate',
    triggerMonitorKey: monitorKey,
    admissionDenied,
    outcome: 'inconclusive',
    result,
    startedAt: at,
    completedAt: at,
    ...extra,
  });
  return incident.id;
}

test('lists the latest human questions per monitor, most investigated first', async () => {
  await seedRun('often', 300, { unknowns: [ask('Superseded?')] });
  await seedRun('often', 200, { unknowns: [] });
  const latest = await seedRun('often', 100, {
    unknowns: [
      ask('Restart it?'),
      ask('Which connector?', 'missing_capability'),
      ask('What happened then?', 'historical_gap'),
      ask('Check the logs', 'observable'),
    ],
  });
  // None of these newer or older runs may count or replace the latest one.
  await seedRun('often', 30, { unknowns: [ask('Withheld?')], review: { status: 'failed' } });
  await seedRun('often', 20, { unknowns: [ask('Denied?')] }, true);
  await seedRun('often', 10, { summary: 'Compared 2 incidents.', decisions: 1 }, false, {
    operation: 'reassess',
    outcome: 'conclusive',
  });
  await seedRun('often', 15 * 24 * 60, { unknowns: [ask('Too old?')] });
  await seedRun('once', 50, { unknowns: [ask('Who owns it?')] });
  // The latest run asks a person nothing, so the older question is settled.
  await seedRun('settled', 90, { unknowns: [ask('Answered?')] });
  await seedRun('settled', 10, { unknowns: [ask('Partial', 'partial_evidence')] });

  const items = await listStandingQuestions(app.db, tenantA);

  expect(items.map((item) => [item.monitorKey, item.investigations])).toEqual([
    ['often', 3],
    ['once', 1],
  ]);
  expect(items[0]).toMatchObject({ incidentId: latest, incidentTitle: 'often 100' });
  expect(items[0]!.lastInvestigatedAt).toBeInstanceOf(Date);
  expect(items[0]!.questions).toEqual([
    { question: 'Restart it?', category: 'operator_decision' },
    { question: 'Which connector?', category: 'missing_capability' },
    { question: 'What happened then?', category: 'historical_gap' },
  ]);
  expect(await listStandingQuestions(app.db, tenantA, { limit: 1 })).toHaveLength(1);
  expect(await listStandingQuestions(app.db, tenantB)).toEqual([]);
});

test('a reassessment of several alerts counts for each and replaces their older questions', async () => {
  await seedRun('pair-a', 60, { unknowns: [ask('Old?')] });
  await seedRun('pair', 5, { unknowns: [ask('New?')] }, false, {
    operation: 'reassess',
    triggerMonitorKey: null,
    triggerMonitorKeys: ['pair-a', 'pair-b'],
  });

  const items = await listStandingQuestions(app.db, tenantA);
  const pair = items.filter((item) => item.monitorKey.startsWith('pair'));

  expect(
    pair.map((item) => [item.monitorKey, item.investigations, item.questions[0]!.question]).sort(),
  ).toEqual([
    ['pair-a', 2, 'New?'],
    ['pair-b', 1, 'New?'],
  ]);
});

test('leaves out an alert whose latest incident is archived, but still counts archived runs', async () => {
  const archive = (id: string) =>
    admin.db.update(incidents).set({ archivedAt: new Date() }).where(eq(incidents.id, id));
  await archive(await seedRun('gone', 40, { unknowns: [ask('Unreachable?')] }));
  await archive(await seedRun('back', 40, { unknowns: [ask('Before?')] }));
  await seedRun('back', 4, { unknowns: [ask('Now?')] });

  const items = await listStandingQuestions(app.db, tenantA);

  expect(items.find((item) => item.monitorKey === 'gone')).toBeUndefined();
  expect(items.find((item) => item.monitorKey === 'back')).toMatchObject({
    investigations: 2,
    questions: [{ question: 'Now?' }],
  });
});
