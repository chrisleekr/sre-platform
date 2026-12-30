import { randomUUID } from 'node:crypto';

import { admitInvestigationRun, completeInvestigationRun, createIncident } from '@sre/db';
import { expect, test } from 'vitest';

import { createFixture } from './worker.fixture';

const __fixture = createFixture();

test('only an automatic investigation is checked against another alert assessed minutes ago', async () => {
  const open = (alertSource: string) =>
    createIncident(__fixture.app.db, __fixture.tenantId, {
      fingerprint: `worker-earlier-${alertSource}-${randomUUID()}`,
      alertSource,
      service: 'checkout',
      severity: 'sev3',
    });
  const assessed = await open('alertmanager');
  const run = await admitInvestigationRun(__fixture.app.db, __fixture.tenantId, assessed.id, {
    jobId: randomUUID(),
    operation: 'investigate',
    trigger: { reason: 'new_episode', automatic: true, monitorKey: null },
    limits: {
      tenantRunLimit: 0,
      monitorRunLimit: 0,
      tenantConfiguredCostLimitUsd: 0,
      monitorConfiguredCostLimitUsd: 0,
      configuredCostReady: true,
    },
  });
  await completeInvestigationRun(__fixture.app.db, __fixture.tenantId, assessed.id, {
    id: run.id,
    provider: 'fake',
    engineModel: 'fake',
    engineSessionId: 'assessed',
    turnBudget: 1,
    outcome: 'inconclusive',
    result: { summary: 'The node is overloaded.', review: { status: 'supported' } },
    evidenceIds: [],
  });
  const earlier: (string | undefined)[] = [];
  const worker = __fixture.workerWithEngine({
    provider: 'fake',
    investigate: async (input) => {
      earlier.push(input.earlierEpisode?.incidentId);
      return {
        provider: 'fake',
        sessionId: `earlier:${input.incident.id}`,
        outcome: 'inconclusive',
        turnBudget: 1,
        summary: 'The test investigation was inconclusive.',
        confidence: 0,
        rankedHypotheses: [],
      };
    },
    resume: async () => {
      throw new Error('resume is not used');
    },
    verifyRecovery: async () => {
      throw new Error('recovery is not used');
    },
  });
  for (const alertSource of ['alertmanager', 'manual'])
    await worker.handle(
      {
        id: randomUUID(),
        tenantId: __fixture.tenantId,
        type: 'triage',
        attempts: 1,
        payload: { incidentId: (await open(alertSource)).id },
      },
      { signal: new AbortController().signal },
    );
  expect(earlier).toEqual([assessed.id, undefined]);
});
