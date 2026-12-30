import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  claimSurfaceDelivery,
  createIncident,
  enqueueConnectedSurfaceDeliveriesTx,
  finishSurfaceDelivery,
  listBindingStatusMessages,
  listQueuedSurfaceMessagesSystem,
  makeDb,
  recordSurfaceBinding,
  upsertSurfaceConfig,
  withTenant,
  type DbHandle,
} from '../index';
import {
  incidentMessages,
  incidents,
  surfaceBindings,
  surfaceConfigs,
  surfaceDeliveries,
  tenants,
} from '../schema';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://sre:sre@localhost:5432/sre_platform';
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://app_user:app@localhost:5432/sre_platform';

let admin: DbHandle;
let app: DbHandle;
const tenantA = randomUUID();
const tenantB = randomUUID();

beforeAll(async () => {
  admin = makeDb(ADMIN_URL);
  app = makeDb(APP_URL);
  await admin.db.insert(tenants).values([
    { id: tenantA, name: 'status-list-a' },
    { id: tenantB, name: 'status-list-b' },
  ]);
  await upsertSurfaceConfig(app.db, tenantA, { surface: 'slack' });
}, 30_000);

afterAll(async () => {
  if (admin) {
    for (const table of [
      surfaceDeliveries,
      incidentMessages,
      surfaceBindings,
      surfaceConfigs,
      incidents,
    ])
      await admin.db.delete(table).where(eq(table.tenantId, tenantA));
    await admin.db.delete(tenants).where(eq(tenants.id, tenantA));
    await admin.db.delete(tenants).where(eq(tenants.id, tenantB));
    await admin.close();
  }
  if (app) await app.close();
});

/** An incident bound to its own thread. */
async function open(): Promise<{ incidentId: string; bindingId: string }> {
  const incidentId = (
    await createIncident(app.db, tenantA, {
      fingerprint: randomUUID(),
      alertSource: 'slack',
      service: 'checkout',
      severity: 'sev2',
    })
  ).id;
  const binding = await recordSurfaceBinding(app.db, tenantA, {
    incidentId,
    surface: 'slack',
    channel: 'C-LIST',
    threadId: randomUUID(),
  });
  return { incidentId, bindingId: binding.id };
}

async function append(
  incidentId: string,
  kind: string,
  extra: { originMessageId?: string; finding?: never } = {},
): Promise<string> {
  return withTenant(app.db, tenantA, async (tx) => {
    const [message] = await tx
      .insert(incidentMessages)
      .values({
        tenantId: tenantA,
        incidentId,
        author: 'system',
        kind,
        content: randomUUID(),
        ...extra,
      })
      .returning();
    await enqueueConnectedSurfaceDeliveriesTx(tx, tenantA, incidentId, message!.id, kind);
    return message!.id;
  });
}

test('lists one thread and incident of lifecycle and finding rows, newest first', async () => {
  const one = await open();
  const other = await open();
  const first = await append(one.incidentId, 'lifecycle');
  const source = await recordSurfaceBinding(app.db, tenantA, {
    incidentId: one.incidentId,
    surface: 'slack',
    channel: 'C-LIST',
    threadId: randomUUID(),
    role: 'source',
  });
  const next = await append(one.incidentId, 'lifecycle');
  const second = await append(one.incidentId, 'finding');
  await append(one.incidentId, 'reply');
  await append(other.incidentId, 'finding');
  await claimSurfaceDelivery(app.db, tenantA, 'slack', one.bindingId, first);
  await finishSurfaceDelivery(app.db, tenantA, 'slack', one.bindingId, first, {
    state: 'accepted',
    operation: 'post',
    remoteMessageId: 'status-1',
  });

  const list = async (tenantId: string, bindingId: string, incidentId: string) =>
    (await listBindingStatusMessages(app.db, tenantId, bindingId, incidentId)).map((row) => [
      row.message.id,
      row.remoteMessageId,
    ]);
  expect(await list(tenantA, one.bindingId, one.incidentId)).toEqual([
    [second, null],
    [next, null],
    [first, 'status-1'],
  ]);
  // A status-only source thread is sent lifecycle rows, never the finding.
  expect((await list(tenantA, source.id, one.incidentId)).map(([id]) => id)).toEqual([next]);
  expect(await list(tenantA, other.bindingId, one.incidentId)).toEqual([]);
  expect(await list(tenantA, one.bindingId, other.incidentId)).toEqual([]);
  expect(await list(tenantB, one.bindingId, one.incidentId)).toEqual([]);
});

test('many later failures do not push out the status or an earlier better finding', async () => {
  const { incidentId, bindingId } = await open();
  const status = await append(incidentId, 'lifecycle');
  const trusted = await append(incidentId, 'finding', {
    finding: { promotion: 'trusted_assessment' } as never,
  });
  const result = (promotionReason: string) => ({
    finding: { promotion: 'not_promoted', promotionReason } as never,
  });
  const usable = await append(incidentId, 'finding', result('investigation_inconclusive'));
  for (let i = 0; i < 55; i++) await append(incidentId, 'finding', result('investigation_failed'));

  const ids = (await listBindingStatusMessages(app.db, tenantA, bindingId, incidentId)).map(
    (row) => row.message.id,
  );
  expect(ids).toHaveLength(23);
  expect(ids.slice(-3)).toEqual([usable, trusted, status]);
});

test('leaves out a row the thread never showed', async () => {
  const { incidentId, bindingId } = await open();
  const skipped = await append(incidentId, 'lifecycle');
  await claimSurfaceDelivery(app.db, tenantA, 'slack', bindingId, skipped);
  await finishSurfaceDelivery(app.db, tenantA, 'slack', bindingId, skipped, {
    state: 'skipped',
    operation: 'update',
    reasonCode: 'stale_lifecycle_version',
  });
  expect(await listBindingStatusMessages(app.db, tenantA, bindingId, incidentId)).toEqual([]);
});

test('outbox recovery retains what marks a finding as an assessment', async () => {
  const { incidentId } = await open();
  const originMessageId = `triage-assessment:${randomUUID()}`;
  const messageId = await append(incidentId, 'finding', {
    originMessageId,
    finding: { withheld: true } as never,
  });

  const queued = await listQueuedSurfaceMessagesSystem(admin.db, 100);
  expect(queued.find((item) => item.message.id === messageId)?.message).toMatchObject({
    originMessageId,
    finding: { withheld: true },
  });
});
