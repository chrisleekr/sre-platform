import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';

import {
  admitInvestigationRun,
  completeInvestigationRun,
  createIncident,
  earlierEpisodeTx,
  incidents,
  investigationRuns,
  latestMonitorRunSummaryTx,
  makeDb,
  tenants,
  withTenant,
  type DbHandle,
} from '..';

let admin: DbHandle;
let app: DbHandle;
const tenantIds: string[] = [];

beforeAll(async () => {
  admin = makeDb(process.env.DATABASE_URL!);
  app = makeDb(process.env.APP_DATABASE_URL!);
});

afterAll(async () => {
  if (admin) {
    for (const tenantId of tenantIds) {
      await admin.db.delete(investigationRuns).where(eq(investigationRuns.tenantId, tenantId));
      await admin.db.delete(incidents).where(eq(incidents.tenantId, tenantId));
      await admin.db.delete(tenants).where(eq(tenants.id, tenantId));
    }
    await admin.close();
  }
  if (app) await app.close();
});

const limits = {
  tenantRunLimit: 0,
  monitorRunLimit: 0,
  tenantConfiguredCostLimitUsd: 0,
  monitorConfiguredCostLimitUsd: 0,
  configuredCostReady: true,
};

async function makeTenant(name: string): Promise<string> {
  const tenantId = randomUUID();
  tenantIds.push(tenantId);
  await admin.db.insert(tenants).values({ id: tenantId, name });
  return tenantId;
}

const openIncident = (tenantId: string) =>
  createIncident(app.db, tenantId, {
    fingerprint: `latest-finding-${randomUUID()}`,
    alertSource: 'alertmanager',
    service: 'checkout',
    severity: 'sev2',
  });

test('a capped episode reads the newest concluded finding of the same monitor', async () => {
  const tenantId = await makeTenant('Latest monitor finding');
  const monitorKey = `latest-finding-${randomUUID()}`;
  const finish = async (
    key: string,
    outcome: 'conclusive' | 'inconclusive' | 'failed',
    result: Record<string, unknown>,
    operation: 'investigate' | 'verify-recovery' = 'investigate',
  ) => {
    const incident = await openIncident(tenantId);
    const run = await admitInvestigationRun(app.db, tenantId, incident.id, {
      jobId: randomUUID(),
      operation,
      trigger: {
        reason: operation === 'investigate' ? 'new_episode' : 'recovery_verification',
        automatic: true,
        monitorKey: key,
      },
      limits,
    });
    await completeInvestigationRun(app.db, tenantId, incident.id, {
      id: run.id,
      provider: 'fake',
      engineModel: 'fake',
      engineSessionId: 'latest-finding',
      turnBudget: 8,
      outcome,
      result,
      evidenceIds: [],
    });
    return incident.id;
  };
  await finish(monitorKey, 'inconclusive', { summary: 'An older finding.' });
  const newest = await finish(monitorKey, 'conclusive', { summary: 'The backup fills the disk.' });
  // Neither a withheld or withdrawn result, a failed run, a recovery check nor another alert's
  // finding may be quoted.
  await finish(monitorKey, 'inconclusive', {
    summary: 'Could not double-check this result.',
    review: { status: 'failed' },
  });
  await finish(monitorKey, 'inconclusive', {
    summary: 'New responder context arrived during investigation.',
    review: { status: 'supported', withdrawn: true },
  });
  await finish(monitorKey, 'failed', { summary: 'Investigation failed.' });
  await finish(monitorKey, 'conclusive', { summary: 'The alert cleared.' }, 'verify-recovery');
  await finish(`other-${randomUUID()}`, 'conclusive', { summary: 'A different alert.' });

  const latest = (keys: string[]) =>
    withTenant(app.db, tenantId, (tx) => latestMonitorRunSummaryTx(tx, keys));
  expect(await latest([`unused-${randomUUID()}`, monitorKey])).toEqual({
    incidentId: newest,
    summary: 'The backup fills the disk.',
  });
  expect(await latest([`unused-${randomUUID()}`])).toBeNull();
  expect(await latest([])).toBeNull();
});

test('a new episode is checked against the newest supported full investigation', async () => {
  const tenantId = await makeTenant('Earlier episode');
  const monitorKey = `earlier-episode-${randomUUID()}`;
  const finish = async (summary: string, review: Record<string, unknown>) => {
    const incident = await openIncident(tenantId);
    const run = await admitInvestigationRun(app.db, tenantId, incident.id, {
      jobId: randomUUID(),
      operation: 'investigate',
      trigger: { reason: 'new_episode', automatic: true, monitorKey },
      limits,
    });
    await completeInvestigationRun(app.db, tenantId, incident.id, {
      id: run.id,
      provider: 'fake',
      engineModel: 'fake',
      engineSessionId: 'earlier-episode',
      turnBudget: 8,
      outcome: 'inconclusive',
      result: { summary, review },
      evidenceIds: [],
    });
    return incident.id;
  };
  const older = await finish('An older full investigation.', { status: 'supported' });
  const newest = await finish('The newest full investigation.', { status: 'supported' });
  // A short check must not become the next episode's reference, nor a result the review rejected or
  // a responder's message withdrew.
  await finish('A short check.', { status: 'supported', earlierEpisode: 'matched' });
  await finish('A rejected result.', { status: 'rejected' });
  await finish('A withdrawn result.', { status: 'supported', withdrawn: true });
  const episode = (await openIncident(tenantId)).id;

  const earlier = (incidentId: string, keys: string[], tenant = tenantId) =>
    withTenant(app.db, tenant, (tx) => earlierEpisodeTx(tx, incidentId, keys));
  expect(await earlier(episode, [monitorKey])).toMatchObject({
    incidentId: newest,
    relation: 'recurrence',
    episodes: 5,
    outcome: 'inconclusive',
    result: { summary: 'The newest full investigation.' },
  });
  expect(await earlier(newest, [monitorKey])).toMatchObject({ incidentId: older });
  // Another alert has no history, so it gets the result finished minutes ago.
  expect(await earlier(episode, [`other-${randomUUID()}`])).toMatchObject({
    incidentId: newest,
    relation: 'concurrent',
    episodes: 0,
  });
  expect(await earlier(episode, [])).toMatchObject({ relation: 'concurrent' });
  const otherTenant = await makeTenant('Earlier episode, other workspace');
  expect(await earlier(randomUUID(), [monitorKey], otherTenant)).toBeNull();
});
