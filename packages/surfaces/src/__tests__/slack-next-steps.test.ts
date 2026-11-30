import { expect, test } from 'vitest';
import { makeSlackPoster } from '../index';
import { findingLines } from '../slack-text';
import { createFixture } from './slack.fixture';

const fixture = createFixture();

const base = {
  runId: 'run-steps',
  outcome: 'inconclusive' as const,
  promotion: 'not_promoted' as const,
  promotionReason: 'investigation_inconclusive' as const,
  evidenceIds: [],
  currentState: null,
  impact: null,
};

// Skips the leading "Not confirmed yet." cause section and its blank line, which an inconclusive base always adds.
const stepLines = (nextStep: string) => findingLines({ ...base, nextStep }, false, false).slice(2);

test('a 1) list splits into one line per step under a plural label', () => {
  expect(stepLines('1) a 2) b')).toEqual(['🛠️ *Next steps:*', '1) a', '2) b']);
});

test('a 1. list after a sentence end splits into one line per step under a plural label', () => {
  expect(stepLines('1. a. 2. b')).toEqual(['🛠️ *Next steps:*', '1. a.', '2. b']);
});

test('a stray 3. inside step 1 that is not the next number stays in step 1', () => {
  expect(stepLines('1) set to 3. 5 items 2) b')).toEqual([
    '🛠️ *Next steps:*',
    '1) set to 3. 5 items',
    '2) b',
  ]);
});

test('a 2) marker inside an inline command stays in its step', () => {
  expect(stepLines("1) Run `printf 'phase 2) ready'`. 2) Check the result.")).toEqual([
    '🛠️ *Next steps:*',
    "1) Run `printf 'phase 2) ready'`.",
    '2) Check the result.',
  ]);
});

test('two 1. steps with no separator stay one line rather than split mid-sentence', () => {
  expect(stepLines('1. Pause the deploy 2. Check the error rate')).toEqual([
    '🛠️ *Next step:* 1. Pause the deploy 2. Check the error rate',
  ]);
});

test('a 2. marker mid-sentence stays in its step, one after a sentence end splits', () => {
  expect(stepLines('1. Scale replicas to 2. Then watch.')).toEqual([
    '🛠️ *Next step:* 1. Scale replicas to 2. Then watch.',
  ]);
  expect(stepLines('1. Raise the limit. 2. Watch.')).toEqual([
    '🛠️ *Next steps:*',
    '1. Raise the limit.',
    '2. Watch.',
  ]);
});

test('text with no parsable first step is kept whole', () => {
  expect(stepLines('1. 2. b')).toEqual(['🛠️ *Next step:* 1. 2. b']);
});

test('step 2 text that looks like a label stays behind its marker', () => {
  expect(stepLines('1. a. 2. Incident: https://x')).toEqual([
    '🛠️ *Next steps:*',
    '1. a.',
    '2. Incident: https://x',
  ]);
});

test('a single numbered step keeps the singular label', () => {
  expect(stepLines('1. a')).toEqual(['🛠️ *Next step:* 1. a']);
});

test('text that does not start with 1 stays a single next step line', () => {
  expect(stepLines('Check 1) a 2) b')).toEqual(['🛠️ *Next step:* Check 1) a 2) b']);
  expect(stepLines('2) a 3) b')).toEqual(['🛠️ *Next step:* 2) a 3) b']);
});

test('renders a realistic inconclusive finding with no prefix and one bullet per open question', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'etcd is slow to save to disk.',
      summary: 'etcd has been slow to save to disk for 14 minutes and is still slow.',
      finding: {
        ...base,
        likelyCause: 'The disk under etcd on node cp-1 is slow.',
        impact: 'Kubernetes changes on this cluster apply slowly.',
        nextStep: '1. Check disk latency on node cp-1. 2. Compare with cp-2.',
        gaps: [
          'Is the disk shared with another busy workload? Check node cp-1 disk usage.',
          'Did etcd get slower after a deploy (rollout? restart?)? Check recent changes.',
          'Does https://grafana.example/d?id=7 still show it? Re-run the etcd disk check.',
        ],
      },
    }),
    'https://app.example.com/incidents/i1',
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 etcd has been slow to save to disk for 14 minutes and is still slow.',
      '',
      '🤔 *Likely cause:* The disk under etcd on node cp-1 is slow.',
      '',
      '⚠️ *Impact:* Kubernetes changes on this cluster apply slowly.',
      '',
      '🛠️ *Next steps:*',
      '1. Check disk latency on node cp-1.',
      '2. Compare with cp-2.',
      '',
      '❓ *Open questions:*',
      '• Is the disk shared with another busy workload?',
      '• Did etcd get slower after a deploy (rollout? restart?)?',
      '• Does https://grafana.example/d?id=7 still show it?',
      '',
      'Incident: <https://app.example.com/incidents/i1|Open incident>',
    ].join('\n'),
  );
});

const post = async (text: string, finding: Record<string, unknown>, link?: string) => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({ kind: 'finding', content: 'x', summary: text, finding: finding as never }),
    link,
  );
  return calls[0]!.body.text;
};

test('an inconclusive finding with no cause still reads as unconfirmed', async () => {
  expect(await post('Grafana is slow.', { ...base, nextStep: null })).toBe(
    '🤖 Grafana is slow.\n\n🤔 *Likely cause:* Not confirmed yet.',
  );
});

test('a trusted finding with no cause shows no cause line', async () => {
  const trusted = {
    ...base,
    outcome: 'conclusive',
    promotion: 'trusted_assessment',
    promotionReason: 'conclusive_assessment',
    nextStep: 'Check RSS.',
  };
  expect(await post('Grafana is slow.', trusted)).toBe(
    '🤖 Grafana is slow.\n\n🛠️ *Next step:* Check RSS.',
  );
});

test.each([
  ['failed', 'investigation_failed'],
  ['budget_exhausted', 'budget_exhausted'],
])('a %s run is headlined Blocked', async (outcome, promotionReason) => {
  expect(
    await post('Run stopped.', { ...base, outcome, promotionReason, nextStep: 'Retry.' }),
  ).toBe('🤖 Blocked: Run stopped.\n\n🛠️ *Next step:* Retry.');
});

test('a responder reply with a link has a single newline before the incident link', async () => {
  const reply = { ...base, promotion: 'conversation_only', promotionReason: 'responder_reply' };
  expect(await post('Grafana is slow.', reply, 'https://app.example.com/incidents/i1')).toBe(
    '🤖 Grafana is slow.\nIncident: <https://app.example.com/incidents/i1|Open incident>',
  );
});

test('a headline that starts with an app name and a colon still links the app', async () => {
  const url = 'https://argocd.example.com/applications/argocd/Grafana';
  const finding = {
    ...base,
    nextStep: null,
    likelyCause: 'Limit too low.',
    links: [{ kind: 'application', label: 'Grafana', url }],
  };
  expect(await post('Grafana restarted: memory limit hit.', finding)).toBe(
    `🤖 <${url}|Grafana> restarted: memory limit hit.\n\n🤔 *Likely cause:* Limit too low.`,
  );
});
