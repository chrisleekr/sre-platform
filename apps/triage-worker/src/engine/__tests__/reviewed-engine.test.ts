import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { makeFakeEngine, makeFakeGenerator } from '../fake';
import { reviewedEngine } from '../reviewed-engine';
import {
  ProviderRateLimitError,
  type InvestigationEvidence,
  type TriageInput,
  type TriageResult,
  type TriageRuntime,
} from '../types';

const firstId = randomUUID();
const secondId = randomUUID();
const records = new Map<string, InvestigationEvidence>([
  [
    firstId,
    { id: firstId, tool: 'metrics', input: {}, output: 'disk busy', createdAt: new Date() },
  ],
  [
    secondId,
    { id: secondId, tool: 'logs', input: {}, output: 'backup wrote', createdAt: new Date() },
  ],
]);
const input: TriageInput = {
  incident: {
    id: 'i',
    tenantId: 't',
    service: 's',
    severity: 'sev3',
    fingerprint: 'f',
    alertSource: 'alertmanager',
  },
  alert: { title: 'Disk is saturated' },
  context: 'Blast radius: one node.',
};
const draft: TriageResult = {
  provider: 'fake',
  sessionId: 'first',
  outcome: 'conclusive',
  disposition: 'rca',
  turnBudget: 20,
  summary: 'The backup saturates the disk.',
  confidence: 85,
  rankedHypotheses: [
    { hypothesis: 'The backup fills the disk.', confidence: 85, evidence: 'Same time window.' },
  ],
  evidenceIds: [firstId],
  evidenceReceipts: [{ evidenceId: firstId, tool: 'metrics', outcome: 'complete' }],
};
const rejection = {
  supported: false,
  rejection: 'insufficient_evidence',
  summary: 'The disk has been saturated since 01:00.',
  gaps: ['Did the backup write to this disk? Read the backup pod log.'],
  evidenceIds: [firstId],
};
const runtime = (): TriageRuntime =>
  ({
    tools: [],
    ctx: { audit: { record: vi.fn() } },
    readEvidence: async (id: string) => records.get(id) ?? null,
    onExecutionMetadata: vi.fn(),
    signal: new AbortController().signal,
  }) as unknown as TriageRuntime;

test('a rejected conclusion gets one focused pass over the open checks, then a second review', async () => {
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({
      ...draft,
      sessionId: 'second',
      turnBudget: 4,
      summary: 'The backup wrote to the saturated disk.',
      evidenceIds: [firstId, secondId],
      evidenceReceipts: [{ evidenceId: secondId, tool: 'logs', outcome: 'complete' }],
    });
  const reviewed: string[][] = [];
  const generator = makeFakeGenerator((prompt) => {
    reviewed.push(JSON.parse(prompt).evidence.map((record: { id: string }) => record.id));
    return reviewed.length === 1
      ? rejection
      : { supported: true, summary: 'Supported.', evidenceIds: [secondId] };
  });
  const bound = runtime();
  const result = await reviewedEngine({ ...makeFakeEngine(), investigate }, generator).investigate(
    input,
    bound,
  );

  expect(investigate).toHaveBeenCalledTimes(2);
  const [followUp, followRuntime] = investigate.mock.calls[1]!;
  expect(followUp).toMatchObject({
    incident: input.incident,
    mode: 'focused',
    alert: {
      alert: input.alert,
      priorAssessment: { summary: draft.summary, confidence: 85, evidenceIds: [firstId] },
      openChecks: rejection.gaps,
    },
  });
  expect(followUp.context).toContain('follow-up pass');
  expect(followUp.context).toContain('Blast radius: one node.');
  // The run keeps the session and budget recorded for its first pass.
  expect(followRuntime.onExecutionMetadata).toBeUndefined();
  // The second review weighs the new record together with the first pass's evidence.
  expect(reviewed).toEqual([[firstId], [firstId, secondId]]);
  expect(result).toMatchObject({
    outcome: 'conclusive',
    summary: 'The backup wrote to the saturated disk.',
    sessionId: 'first',
    turnBudget: 20,
    review: { status: 'supported', followedUp: true },
  });
});

test.each([
  ['a supported conclusion', { supported: true, summary: 'Supported.', evidenceIds: [firstId] }],
  ['proof no connected system holds', { ...rejection, rejection: 'missing_capability' }],
  ['a rejection that names no check', { ...rejection, gaps: [] }],
])('%s gets no follow-up pass', async (_name, review) => {
  const investigate = vi.fn(async () => draft);
  const engine = reviewedEngine(
    { ...makeFakeEngine(), investigate },
    makeFakeGenerator(() => review),
  );
  await engine.investigate(input, runtime());
  expect(investigate).toHaveBeenCalledOnce();
});

test('a human reply is answered once, without a follow-up pass', async () => {
  const resume = vi.fn(async () => draft);
  const engine = reviewedEngine(
    { ...makeFakeEngine(), resume },
    makeFakeGenerator(() => rejection),
  );
  const result = await engine.resume({ ...input, humanMessage: 'why?', prior: [] }, runtime());
  expect(resume).toHaveBeenCalledOnce();
  expect(result.review).toMatchObject({ status: 'rejected' });
});

test.each([
  ['throws', () => Promise.reject(new Error('provider down'))],
  [
    'ends without a conclusion',
    () =>
      Promise.resolve({ ...draft, outcome: 'budget_exhausted' as const, disposition: undefined }),
  ],
])('the first reviewed result stands when the follow-up %s', async (_name, second) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockResolvedValueOnce(draft)
    .mockImplementationOnce(second);
  const engine = reviewedEngine(
    { ...makeFakeEngine(), investigate },
    makeFakeGenerator(() => rejection),
  );
  const result = await engine.investigate(input, runtime());
  warn.mockRestore();
  expect(investigate).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    outcome: 'inconclusive',
    summary: rejection.summary,
    reviewGaps: rejection.gaps,
    review: { status: 'rejected', rejection: 'insufficient_evidence' },
  });
  expect(result.review?.followedUp).toBeUndefined();
});

test('a rate limit during the follow-up still redelivers the job', async () => {
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockResolvedValueOnce(draft)
    .mockRejectedValueOnce(new ProviderRateLimitError());
  const engine = reviewedEngine(
    { ...makeFakeEngine(), investigate },
    makeFakeGenerator(() => rejection),
  );
  await expect(engine.investigate(input, runtime())).rejects.toBeInstanceOf(ProviderRateLimitError);
});
