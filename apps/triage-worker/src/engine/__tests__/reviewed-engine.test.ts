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
  ['records that contradict each other', { ...rejection, rejection: 'contradictory_evidence' }],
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
  ['is rate limited', () => Promise.reject(new ProviderRateLimitError())],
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

test('a follow-up stops in time to save the first result', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockResolvedValueOnce(draft)
    .mockImplementationOnce(async (_task, bound) => {
      limit.abort(new DOMException('Too slow.', 'TimeoutError'));
      // Both the engine and its tools must see the shorter limit.
      expect(bound.ctx.signal?.aborted).toBe(true);
      throw bound.signal.reason;
    });
  const engine = reviewedEngine(
    { ...makeFakeEngine(), investigate },
    makeFakeGenerator(() => rejection),
  );
  const deadlineAt = Date.now() + 10 * 60_000;
  const result = await engine.investigate(input, { ...runtime(), deadlineAt });
  const [limitMs] = timeout.mock.calls[0]!;
  timeout.mockRestore();
  warn.mockRestore();
  expect(limitMs).toBeGreaterThan(7 * 60_000);
  expect(limitMs).toBeLessThanOrEqual(8 * 60_000);
  expect(result).toMatchObject({ summary: rejection.summary, review: { status: 'rejected' } });
});

test('a follow-up is skipped when no time is left for it', async () => {
  const investigate = vi.fn(async () => draft);
  const engine = reviewedEngine(
    { ...makeFakeEngine(), investigate },
    makeFakeGenerator(() => rejection),
  );
  const deadlineAt = Date.now() + 60_000;
  const result = await engine.investigate(input, { ...runtime(), deadlineAt });
  expect(investigate).toHaveBeenCalledOnce();
  expect(result.review).toMatchObject({ status: 'rejected' });
});

test('the job deadline during a follow-up still ends the run', async () => {
  const job = new AbortController();
  const investigate = vi
    .fn<(task: TriageInput, bound: TriageRuntime) => Promise<TriageResult>>()
    .mockResolvedValueOnce(draft)
    .mockImplementationOnce(async (_task, bound) => {
      job.abort(new Error('job deadline'));
      throw bound.signal.reason;
    });
  const engine = reviewedEngine(
    { ...makeFakeEngine(), investigate },
    makeFakeGenerator(() => rejection),
  );
  await expect(engine.investigate(input, { ...runtime(), signal: job.signal })).rejects.toThrow(
    'job deadline',
  );
});
