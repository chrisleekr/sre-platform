import { describe, expect, test, vi } from 'vitest';

import type { HubMessage } from '@sre/hub';
import { SlackApiError, SurfaceRegistry, type OutboundMessage } from '@sre/surfaces';

import { fanoutHubMessage, type FanoutDeps } from '../fanout';

import { createFixture } from './fanout.fixture';

const __fixture = createFixture();

type Finding = NonNullable<HubMessage['finding']>;

let clock = 0;
const nextTime = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString();

const lifecycle = (version: number, to: string, over: Partial<HubMessage> = {}): HubMessage =>
  __fixture.msg({
    id: `lifecycle-${version}`,
    author: 'system',
    kind: 'lifecycle',
    content: `Incident ${to}.`,
    lifecycleFrom: version === 0 ? null : 'open',
    lifecycleTo: to,
    lifecycleVersion: version,
    createdAt: nextTime(),
    ...over,
  });

const finding = (
  id: string,
  payload: Partial<Finding> = {},
  over: Partial<HubMessage> = {},
): HubMessage =>
  __fixture.msg({
    id,
    kind: 'finding',
    content: id,
    originMessageId: `triage-assessment:${id}`,
    finding: { promotionReason: 'conclusive_assessment', ...payload } as Finding,
    createdAt: nextTime(),
    ...over,
  });

/** A live thread whose outbox rows and delivery receipts persist across fan-outs. */
function thread(over: Partial<FanoutDeps> = {}) {
  const fake = __fixture.fakePoster('slack');
  const registry = new SurfaceRegistry();
  registry.register(fake.poster);
  const outbox: HubMessage[] = [];
  const receipts = new Map<string, string | null>();
  const advance = vi.fn();
  const base = __fixture.liveDeps(registry);
  const deps: FanoutDeps = {
    ...base,
    finishDelivery: async (_t, _s, _b, messageId, result) => {
      receipts.set(messageId, result.remoteMessageId ?? null);
      return true;
    },
    listStatusMessages: async (_t, _b, incidentId) =>
      outbox
        .filter((m) => m.incidentId === incidentId)
        .map((m) => ({ ...m, remoteMessageId: receipts.get(m.id) ?? null }))
        .reverse(),
    advanceStatusPost: async (...args) => {
      advance(...args);
      return base.advanceStatusPost(...args);
    },
    ...over,
  };
  const send = async (msg: HubMessage): Promise<void> => {
    outbox.push(msg);
    await fanoutHubMessage(deps, msg);
  };
  const shown = (): string | undefined =>
    (fake.updates.at(-1)?.msg as OutboundMessage | undefined)?.assessment?.id;
  return { ...fake, send, shown, advance, receipts, deps };
}

describe('assessment findings on the status post', () => {
  test('the opener then a finding is one post and one edit of it', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('f1'));

    expect(t.posts).toHaveLength(1);
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0]).toMatchObject({ id: 'ts1', msg: { id: 'lifecycle-0' } });
    expect(t.shown()).toBe('f1');
    expect(t.receipts.get('f1')).toBe('ts1');
  });

  test('a later transition keeps the finding and advances the version', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('f1'));
    await t.send(lifecycle(1, 'resolved'));

    expect(t.updates.at(-1)).toMatchObject({ id: 'ts1', msg: { id: 'lifecycle-1' } });
    expect(t.shown()).toBe('f1');
    expect(t.advance).toHaveBeenLastCalledWith('t1', 'slack', 'binding-1', 'i1', 0, 'ts1', 1);
  });

  test('a finding after resolution keeps the resolved status and does not move the version', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(lifecycle(1, 'resolved'));
    t.advance.mockClear();
    await t.send(finding('f1'));

    expect(t.updates.at(-1)?.msg.lifecycleTo).toBe('resolved');
    expect(t.shown()).toBe('f1');
    expect(t.advance).not.toHaveBeenCalled();
  });

  test.each([
    { withheld: true as const },
    { promotionReason: 'investigation_failed' as const },
    { promotionReason: 'budget_exhausted' as const },
    { promotionReason: 'stale_evidence' as const, outcome: 'failed' as const },
  ])('a later result %o does not erase an earlier good finding', async (payload) => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('good'));
    await t.send(finding('empty', payload));

    expect(t.posts).toHaveLength(1);
    expect(t.shown()).toBe('good');
    expect(t.receipts.get('empty')).toBe('ts1');
  });

  test.each(['investigation_inconclusive', 'missing_capability'] as const)(
    'a trusted assessment outlasts a later %s result and replaces an earlier one',
    async (promotionReason) => {
      const t = thread();
      await t.send(lifecycle(0, 'open'));
      await t.send(finding('early', { promotion: 'not_promoted', promotionReason }));
      expect(t.shown()).toBe('early');
      await t.send(finding('trusted', { promotion: 'trusted_assessment' }));
      expect(t.shown()).toBe('trusted');
      await t.send(finding('late', { promotion: 'not_promoted', promotionReason }));
      expect(t.shown()).toBe('trusted');
      await t.send(finding('newer', { promotion: 'trusted_assessment' }));
      expect(t.shown()).toBe('newer');
    },
  );

  test('a good finding replaces a withheld one', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('withheld', { withheld: true }));
    expect(t.shown()).toBe('withheld');
    await t.send(finding('good'));
    expect(t.shown()).toBe('good');
  });

  test('a failed run alone shows the failure and drops the dangling working post', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.deps.setWorkingPost('t1', 'binding-1', 'working');
    await t.send(
      finding('failed', { promotionReason: 'investigation_failed' }, { author: 'system' }),
    );

    expect(t.deletes.map((d) => d.id)).toEqual(['working']);
    expect(t.posts).toHaveLength(1);
    expect(t.shown()).toBe('failed');
  });

  test('without a status post the finding is posted, and is not repeated later', async () => {
    const t = thread();
    await t.send(finding('f1'));
    await t.send(lifecycle(0, 'open'));
    await t.send(lifecycle(1, 'resolved'));

    expect(t.posts.map((p) => p.msg.id)).toEqual(['f1', 'lifecycle-0']);
    expect(t.shown()).toBeUndefined();
  });

  test('a failed run does not stand in for a trusted finding that has its own post', async () => {
    const t = thread();
    await t.send(finding('trusted', { promotion: 'trusted_assessment' }));
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('failed', { promotionReason: 'investigation_failed' }));

    expect(t.posts.map((p) => p.msg.id)).toEqual(['trusted', 'lifecycle-0']);
    expect(t.shown()).toBeUndefined();
  });

  test.each(['signal', 'relation'])('a %s assessment is edited in too', async (source) => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('f1', {}, { originMessageId: `${source}-assessment:job-1` }));

    expect(t.posts).toHaveLength(1);
    expect(t.shown()).toBe('f1');
  });

  test('posts the finding while the opener is still undelivered', async () => {
    const t = thread({ claimDelivery: async (_t, _s, _b, id) => id !== 'lifecycle-0' });
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('f1'));

    expect(t.updates).toHaveLength(0);
    expect(t.posts.map((p) => p.msg.id)).toEqual(['f1']);
  });

  test.each(['message_not_found', 'cant_update_message', 'edit_window_closed', 'msg_too_long'])(
    'posts the finding when Slack refuses the edit with %s',
    async (code) => {
      const t = thread();
      await t.send(lifecycle(0, 'open'));
      t.poster.update = async () => {
        throw new SlackApiError('rejected', code, code);
      };
      await t.send(finding('f1'));

      expect(t.posts.map((p) => p.msg.id)).toEqual(['lifecycle-0', 'f1']);
      expect(t.receipts.get('f1')).toBe('ts2');
    },
  );

  test('a status change still lands when the finding makes the edit too long', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('f1'));
    const update = t.poster.update;
    t.poster.update = async (target, id, msg, link) => {
      if ((msg as OutboundMessage).assessment)
        throw new SlackApiError('rejected', 'msg_too_long', 'msg_too_long');
      return update(target, id, msg, link);
    };
    await t.send(lifecycle(1, 'resolved'));

    expect(t.updates.at(-1)).toMatchObject({ id: 'ts1', msg: { id: 'lifecycle-1' } });
    expect(t.shown()).toBeUndefined();
    expect(t.advance).toHaveBeenLastCalledWith('t1', 'slack', 'binding-1', 'i1', 0, 'ts1', 1);
    expect(t.posts).toHaveLength(1);
  });

  test('a finding too long to edit in also clears the one it replaces', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('old'));
    const update = t.poster.update;
    t.poster.update = async (target, id, msg, link) => {
      if ((msg as OutboundMessage).assessment)
        throw new SlackApiError('rejected', 'msg_too_long', 'msg_too_long');
      return update(target, id, msg, link);
    };
    await t.send(finding('new'));

    expect(t.updates.at(-1)).toMatchObject({ id: 'ts1', msg: { id: 'lifecycle-0' } });
    expect(t.shown()).toBeUndefined();
    expect(t.posts.map((p) => p.msg.id)).toEqual(['lifecycle-0', 'new']);
  });

  test('a finding too long to edit in is still posted when clearing the old one fails', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('old'));
    t.poster.update = async (_target, _id, msg) => {
      if ((msg as OutboundMessage).assessment)
        throw new SlackApiError('rejected', 'msg_too_long', 'msg_too_long');
      throw new SlackApiError('uncertain', 'http_failure', 'timeout');
    };
    await t.send(finding('new'));

    expect(t.posts.map((p) => p.msg.id)).toEqual(['lifecycle-0', 'new']);
  });

  test('a weaker finding is not posted when the trusted one is what no longer fits', async () => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('trusted', { promotion: 'trusted_assessment' }));
    t.poster.update = async (_target, _id, msg) => {
      if ((msg as OutboundMessage).assessment)
        throw new SlackApiError('rejected', 'msg_too_long', 'msg_too_long');
    };
    await t.send(lifecycle(1, 'resolved'));
    await t.send(finding('weaker', { promotionReason: 'investigation_inconclusive' }));

    expect(t.posts.map((p) => p.msg.id)).toEqual(['lifecycle-0']);
    expect(t.receipts.get('weaker')).toBe('ts1');
  });

  test('a rate-limited edit is retried, never posted', async () => {
    const scheduleDeliveryRetry = vi.fn(async () => true);
    const t = thread({ scheduleDeliveryRetry });
    await t.send(lifecycle(0, 'open'));
    t.poster.update = async () => {
      throw new SlackApiError('retryable', 'rate_limited', 'slow down', 1_000);
    };
    await t.send(finding('f1'));

    expect(t.posts).toHaveLength(1);
    expect(scheduleDeliveryRetry).toHaveBeenCalledOnce();
  });

  test.each([
    { incidentId: 'other', assignmentVersion: 0 },
    { incidentId: 'i1', assignmentVersion: 1 },
  ])('posts the finding when the status post belongs to %o', async (owner) => {
    const t = thread({
      getStatusPost: async () => ({ messageId: 'theirs', version: 0, ...owner }),
    });
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('f1'));

    expect(t.updates).toHaveLength(0);
    expect(t.posts.map((p) => p.msg.id)).toEqual(['f1']);
  });

  test.each([
    ['a responder answer', { originMessageId: 'run-result:r1' }],
    [
      'a recovery report',
      { recovery: { recovered: true, checks: [], unknowns: [], nextStep: null } },
    ],
  ])('%s keeps its own post', async (_name, over) => {
    const t = thread();
    await t.send(lifecycle(0, 'open'));
    await t.send(finding('own', {}, over));

    expect(t.updates).toHaveLength(0);
    expect(t.posts).toHaveLength(2);
  });
});
