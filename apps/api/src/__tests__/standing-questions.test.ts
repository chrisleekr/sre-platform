import { describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createIncident, investigationRuns } from '@sre/db';
import { createFixture } from './incidents.fixture';

// The route over HTTP, with a verified token per tenant: each tenant reads only its own questions.
const fx = createFixture();

async function seed(tenantId: string, question: string) {
  const incident = await createIncident(fx.app.db, tenantId, {
    fingerprint: `standing-${randomUUID()}`,
    alertSource: 'alertmanager',
    service: 'checkout',
    severity: 'sev2',
  });
  await fx.admin.db.insert(investigationRuns).values({
    tenantId,
    incidentId: incident.id,
    operation: 'investigate',
    triggerMonitorKey: `standing-${question}`,
    outcome: 'inconclusive',
    result: {
      unknowns: [
        { question, category: 'operator_decision', evidenceKind: null, attemptedEvidenceIds: [] },
      ],
    },
    completedAt: new Date(),
  });
}

const questions = async (org: string) => {
  const res = await fx.api.request('/standing-questions', fx.auth(await fx.sign(org)));
  const body = (await res.json()) as { items: Array<{ questions: Array<{ question: string }> }> };
  return body.items.flatMap((item) => item.questions.map((entry) => entry.question));
};

describe('/standing-questions', () => {
  test('refuses a request without a verified identity', async () => {
    expect((await fx.api.request('/standing-questions')).status).toBe(401);
  });

  test('lists only the caller tenant questions', async () => {
    const own = `A question ${randomUUID()}`;
    const foreign = `B question ${randomUUID()}`;
    await seed(fx.tenantA, own);
    await seed(fx.tenantB, foreign);

    expect(await questions(fx.orgA)).toContain(own);
    expect(await questions(fx.orgA)).not.toContain(foreign);
    expect(await questions(fx.orgB)).toContain(foreign);
  });
});
