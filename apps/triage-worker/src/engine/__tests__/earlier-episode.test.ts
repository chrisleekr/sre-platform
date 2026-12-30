import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { toEarlierEpisode } from '../../worker/earlier-episode';
import { makeFakeEngine, makeFakeGenerator } from '../fake';
import { earlierEpisodeInput, reviewedEngine } from '../reviewed-engine';
import {
  ProviderRateLimitError,
  type EarlierEpisode,
  type InvestigationEvidence,
  type TriageInput,
  type TriageResult,
  type TriageRuntime,
} from '../types';

const evidenceId = randomUUID();
const record: InvestigationEvidence = {
  id: evidenceId,
  tool: 'metrics',
  input: {},
  output: 'load 4.1 per core, idle CPU 48%',
  createdAt: new Date(),
};
const earlierEpisode: EarlierEpisode = {
  incidentId: 'earlier',
  relation: 'recurrence',
  episodes: 12,
  assessment: {
    outcome: 'inconclusive',
    summary: 'Load is high but the node is not short of CPU.',
    confidence: 60,
    currentState: null,
    impact: null,
    hypotheses: [
      { hypothesis: 'The load figure overcounts.', confidence: 60, evidence: 'Idle CPU.' },
    ],
    unknowns: [{ question: 'Which tasks are counted?', category: 'missing_capability' }],
    nextStep: null,
  },
};
const input: TriageInput = {
  incident: {
    id: 'i',
    tenantId: 't',
    service: 's',
    severity: 'sev3',
    fingerprint: 'f',
    alertSource: 'alertmanager',
  },
  alert: { title: 'Load per core is very high' },
  context: 'Blast radius: one node.',
  earlierEpisode,
};
const result = (fields: Partial<TriageResult>): TriageResult => ({
  provider: 'fake',
  sessionId: 'short',
  outcome: 'inconclusive',
  turnBudget: 4,
  summary: 'Episode 13 of the known load pattern.',
  confidence: 60,
  rankedHypotheses: [],
  evidenceIds: [evidenceId],
  evidenceReceipts: [{ evidenceId, tool: 'metrics', outcome: 'complete' }],
  ...fields,
});
const runtime = (): TriageRuntime =>
  ({
    tools: [],
    ctx: { audit: { record: vi.fn() } },
    readEvidence: async (id: string) => (id === evidenceId ? record : null),
    onExecutionMetadata: vi.fn(),
    signal: new AbortController().signal,
  }) as unknown as TriageRuntime;
const supported = () =>
  makeFakeGenerator(() => ({ supported: true, summary: 'Supported.', evidenceIds: [evidenceId] }));
const engineWith = (
  investigate: (task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>,
) => ({ ...makeFakeEngine(), investigate });

test('a matching episode ends after the short check, with no full investigation', async () => {
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockResolvedValueOnce(result({ sameAsEarlierEpisode: true }));
  const reviewed = await reviewedEngine(engineWith(investigate), supported()).investigate(
    input,
    runtime(),
  );

  expect(investigate).toHaveBeenCalledTimes(1);
  const [short] = investigate.mock.calls[0]!;
  expect(short).toMatchObject({
    mode: 'focused',
    alert: { alert: input.alert, earlierEpisode: earlierEpisode.assessment },
  });
  expect(short.context).toContain('episode 13 in 30 days');
  expect(short.context).toContain('Blast radius: one node.');
  expect(reviewed.review).toMatchObject({
    status: 'supported',
    earlierEpisode: 'matched',
    earlierEpisodeOf: {
      incidentId: input.earlierEpisode!.incidentId,
      relation: 'recurrence',
      episodes: input.earlierEpisode!.episodes,
    },
  });
  // A supported review keeps the investigation's own wording.
  expect(reviewed.summary).toBe('Episode 13 of the known load pattern.');
});

const accepts = { supported: true, summary: 'Supported.', evidenceIds: [evidenceId] };
const rejects = {
  supported: false,
  rejection: 'insufficient_evidence',
  summary: 'Unproven.',
  evidenceIds: [],
  gaps: [],
};

test.each([
  // Only a claimed match is reviewed: any other short result is discarded unread.
  ['the engine says it differs', result({ sameAsEarlierEpisode: false }), accepts, 'differs', 1],
  ['the engine gives no answer', result({}), accepts, 'unanswered', 1],
  [
    'the reviewer rejects the match',
    result({ sameAsEarlierEpisode: true }),
    rejects,
    'rejected',
    2,
  ],
  ['the review itself fails', result({ sameAsEarlierEpisode: true }), {}, 'failed', 2],
])('a full investigation follows when %s', async (_name, short, firstReview, miss, calls) => {
  const full = result({ sessionId: 'full', turnBudget: 20, summary: 'A new cause.' });
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockResolvedValueOnce(short)
    .mockResolvedValueOnce(full);
  let reviews = 0;
  const generator = makeFakeGenerator(() => {
    reviews += 1;
    return reviews === 1 ? firstReview : accepts;
  });
  const reviewed = await reviewedEngine(engineWith(investigate), generator).investigate(
    input,
    runtime(),
  );

  expect(investigate).toHaveBeenCalledTimes(2);
  expect(investigate.mock.calls[1]![0]).toBe(input);
  expect(investigate.mock.calls.map(([, bound]) => bound.shortCheck)).toEqual([true, undefined]);
  expect(reviewed.sessionId).toBe('full');
  expect(reviewed.review).toMatchObject({
    status: 'supported',
    earlierEpisode: 'not_matched',
    earlierEpisodeOf: { relation: 'recurrence' },
    earlierEpisodeMiss: miss,
  });
  expect(reviews).toBe(calls);
});

test('a failed short check falls through to the full investigation, a rate limit does not', async () => {
  const full = result({ sessionId: 'full', turnBudget: 20 });
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockRejectedValueOnce(new Error('boom'))
    .mockResolvedValueOnce(full);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const reviewed = await reviewedEngine(engineWith(investigate), supported()).investigate(
    input,
    runtime(),
  );
  expect(reviewed.sessionId).toBe('full');
  expect(reviewed.review).toMatchObject({ earlierEpisodeMiss: 'failed' });
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();

  const limited = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockRejectedValueOnce(new ProviderRateLimitError());
  await expect(
    reviewedEngine(engineWith(limited), supported()).investigate(input, runtime()),
  ).rejects.toBeInstanceOf(ProviderRateLimitError);
  expect(limited).toHaveBeenCalledTimes(1);
});

test('no short check runs without an earlier episode, and a concurrent one names the other incident', () => {
  expect(earlierEpisodeInput({ ...input, earlierEpisode: undefined })).toBeNull();
  const concurrent = earlierEpisodeInput({
    ...input,
    earlierEpisode: { ...earlierEpisode, relation: 'concurrent', episodes: 0 },
  });
  expect(concurrent?.context).toContain('shares its cause with incident earlier');
  expect(concurrent?.context).not.toContain('episode 1 in 30 days');
});

test('a stored result is bounded and a result without a summary is not used', () => {
  const row = {
    incidentId: 'earlier',
    relation: 'recurrence' as const,
    episodes: 3,
    outcome: 'inconclusive',
    result: {
      summary: 's'.repeat(5_000),
      confidence: 62,
      rankedHypotheses: [
        { hypothesis: 'h1', confidence: 62, state: 'leading', evidence: 'e', extra: 'dropped' },
        'not an object',
        { confidence: 10 },
        { hypothesis: 'h2', confidence: 20, evidence: 'e' },
        { hypothesis: 'h3', confidence: 10, evidence: 'e' },
      ],
      unknowns: [{ question: 'q', category: 'missing_capability', attemptedEvidenceIds: ['x'] }],
      nextStep: 7,
    },
  };
  const mapped = toEarlierEpisode(row);
  expect(mapped?.assessment.summary).toHaveLength(1_000);
  expect(mapped?.assessment.hypotheses).toEqual([
    { hypothesis: 'h1', confidence: 62, state: 'leading', evidence: 'e' },
    { hypothesis: 'h2', confidence: 20, evidence: 'e' },
  ]);
  expect(mapped?.assessment.unknowns).toEqual([{ question: 'q', category: 'missing_capability' }]);
  expect(mapped?.assessment.nextStep).toBeNull();
  expect(toEarlierEpisode({ ...row, result: { summary: '  ' } })).toBeUndefined();
});
