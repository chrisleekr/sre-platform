import { expect, test } from 'vitest';
import { makeSlackPoster } from '../index';
import { createFixture } from './slack.fixture';

const fixture = createFixture();

const inconclusive = {
  runId: 'run-repeat',
  outcome: 'inconclusive' as const,
  promotion: 'not_promoted' as const,
  promotionReason: 'investigation_inconclusive' as const,
  evidenceIds: [],
  currentState: null,
  impact: null,
  nextStep: 'Leave the node running.',
};

async function posted(repeatOf: unknown, overrides: object = {}): Promise<string> {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'Node load is high.',
      summary: 'Node load is high.',
      finding: { ...inconclusive, repeatOf: repeatOf as never, ...overrides },
    }),
  );
  return String(calls[0]!.body.text);
}

const recurrence = { relation: 'recurrence', episodes: 74 };
const repeatLine =
  '🔁 *Known repeat:* episode 75 of this alert in 30 days, same pattern as the last full investigation.';

test.each([
  ['a repeating alert', recurrence, repeatLine],
  [
    'an alert that shares a cause with another',
    { relation: 'concurrent', episodes: 0 },
    '🔁 *Known repeat:* same cause as another alert assessed minutes ago.',
  ],
])('a matched short check says so first for %s', async (_name, repeatOf, line) => {
  expect(await posted(repeatOf)).toBe(
    [
      '🤖 Node load is high.',
      '',
      line,
      '',
      '🤔 *Likely cause:* Not confirmed yet.',
      '',
      '🛠️ *Next step:* Leave the node running.',
    ].join('\n'),
  );
});

test.each([
  ['no marker', undefined],
  // Stored JSON is not type-checked on read, so a missing count renders nothing.
  ['a marker without a count', { relation: 'recurrence' }],
  ['a marker with no earlier episode', { relation: 'recurrence', episodes: 0 }],
])('a finding with %s renders no repeat line', async (_name, repeatOf) => {
  expect(await posted(repeatOf)).not.toContain('Known repeat');
});

test('the repeat line comes before the cause of a trusted finding', async () => {
  const lines = (
    await posted(recurrence, {
      outcome: 'conclusive',
      promotion: 'trusted_assessment',
      promotionReason: 'conclusive_assessment',
      likelyCause: 'A nightly backup saturates the disk.',
    })
  ).split('\n');
  expect(lines[2]).toBe(repeatLine);
  expect(lines[4]).toBe('✅ *Cause:* A nightly backup saturates the disk.');
});

test('a responder reply gets no repeat line', async () => {
  expect(
    await posted(recurrence, {
      promotion: 'conversation_only',
      promotionReason: 'responder_reply',
    }),
  ).not.toContain('Known repeat');
});

test('a link label that is a word of the repeat line is not linked inside it', async () => {
  const links = [
    { kind: 'application', label: 'alert', url: 'https://argo.example/applications/alert' },
  ];
  expect(await posted(recurrence, { links })).toContain(`\n${repeatLine}\n`);
});
