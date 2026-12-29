import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { makeFakeEngine, makeFakeGenerator } from '../fake';
import { reviewInvestigation } from '../evidence-review';
import { reviewedEngine } from '../reviewed-engine';
import { renderModelToolResult, toolResultMaxChars } from '../tool-result';
import type {
  InvestigationEvidence,
  StructuredGenerator,
  TriageInput,
  TriageResult,
  TriageRuntime,
} from '../types';

const citedId = randomUUID();
const cited: InvestigationEvidence = {
  id: citedId,
  tool: 'metrics',
  input: {},
  output: 'error rate 12% at 10:02, 0.1% at 10:20',
  createdAt: new Date(),
};
const uncited = (size: number): InvestigationEvidence => ({
  id: randomUUID(),
  tool: 'logs',
  input: {},
  output: 'x'.repeat(size),
  createdAt: new Date(),
});
const candidate: TriageResult = {
  provider: 'fake',
  sessionId: 'fake',
  outcome: 'conclusive',
  disposition: 'rca',
  turnBudget: 1,
  summary: 'A bad deploy raised the error rate.',
  confidence: 80,
  evidenceIds: [citedId],
  evidenceReceipts: [{ evidenceId: citedId, tool: 'metrics', outcome: 'complete' }],
};

function recording(answer: (input: Record<string, unknown>) => unknown) {
  const prompts: Record<string, unknown>[] = [];
  const generator: StructuredGenerator = makeFakeGenerator((prompt) => {
    const input = JSON.parse(prompt) as Record<string, unknown>;
    prompts.push(input);
    return answer(input);
  });
  return { generator, prompts };
}

const supported = { supported: true, summary: 'Checked', evidenceIds: [citedId] };
const signal = () => new AbortController().signal;

type Shown = InvestigationEvidence & { truncated?: true; totalCharacters?: number };

/** The records of the only prompt sent, by id. */
function shown(prompts: Record<string, unknown>[]): Map<string, Shown> {
  expect(prompts).toHaveLength(1);
  expect(JSON.stringify(prompts[0]).length).toBeLessThanOrEqual(160_000);
  return new Map((prompts[0]!.evidence as Shown[]).map((record) => [record.id!, record]));
}

const task: TriageInput = {
  incident: {
    id: 'incident',
    tenantId: 'tenant',
    service: 'api',
    severity: 'sev2',
    fingerprint: 'api',
    alertSource: 'slack',
  },
};

test('an over-length reviewer field is trimmed instead of failing the review', async () => {
  const { generator } = recording(() => ({ ...supported, summary: 's'.repeat(2_000) }));
  const result = await reviewInvestigation(generator, candidate, [cited], signal());
  expect(result).toEqual({
    ...candidate,
    review: expect.objectContaining({ status: 'supported' }),
  });
});

test('one huge listing is reviewed from its start, past what the investigator saw of it', async () => {
  const { generator, prompts } = recording(() => supported);
  const pods = Array.from({ length: 6_000 }, (_, index) => ({ name: `pod-${index}`, phase: 'Up' }));
  const listing = { ...uncited(0), output: { pods } };
  const cites = { ...candidate, evidenceIds: [citedId, listing.id!] };
  const result = await reviewInvestigation(generator, cites, [cited, listing], signal());
  expect(result).toEqual({
    ...cites,
    review: {
      status: 'supported',
      coverage: 'excerpts',
      candidate: { outcome: 'conclusive', confidence: 80 },
    },
  });
  const records = shown(prompts);
  expect(records.get(citedId)!.output).toBe(cited.output);
  const excerpt = records.get(listing.id!)!;
  expect(excerpt.truncated).toBe(true);
  expect(excerpt.totalCharacters).toBeGreaterThan(48_000);
  // The last pod the investigator could read is in the excerpt too.
  const seen = renderModelToolResult(
    'list',
    { available: true, data: listing.output, evidenceId: listing.id! },
    toolResultMaxChars(),
  ).content;
  const lastSeen = [...seen.matchAll(/pod-\d+,/g)].at(-1)![0];
  expect(excerpt.output).toContain(lastSeen);
  expect(prompts[0]!.coverage).toContain('A cut is not itself a reason to reject');
});

test('a long log is reviewed from its end, where the investigator read it', async () => {
  const { generator, prompts } = recording(() => supported);
  const log = Array.from({ length: 20_000 }, (_, index) => `line ${index}`).join('\n');
  const record = { ...uncited(0), tool: 'kubernetes_abc_get_pod_logs', output: { log } };
  await reviewInvestigation(generator, candidate, [cited, record], signal());
  const { output } = shown(prompts).get(record.id!)!;
  expect(output).toContain('line 19999');
  expect(output).not.toContain('line 0\\n');
});

test('cited records keep the investigator view while uncited ones are cut further and named', async () => {
  const { generator, prompts } = recording(() => supported);
  const relied = uncited(50_000);
  const rest = Array.from({ length: 40 }, () => uncited(50_000));
  const result = await reviewInvestigation(
    generator,
    { ...candidate, evidenceIds: [citedId, relied.id!] },
    [cited, relied, ...rest],
    signal(),
  );
  const records = shown(prompts);
  expect(records.size).toBe(42);
  expect(String(records.get(relied.id!)!.output)).toHaveLength(toolResultMaxChars());
  for (const record of rest)
    expect(String(records.get(record.id!)!.output).length).toBeLessThan(toolResultMaxChars());
  expect(result.outcome).toBe('conclusive');
  expect(result.unknowns).toEqual([
    {
      question:
        'Evidence review read less of 40 large records than the investigation did; they may contradict this conclusion.',
      category: 'partial_evidence',
      evidenceKind: null,
      attemptedEvidenceIds: rest.slice(0, 20).map((record) => record.id!),
    },
  ]);
});

test('causal finding and contradicting hypothesis citations count as cited', async () => {
  const causal = uncited(50_000);
  const hypothesis = uncited(50_000);
  const { generator, prompts } = recording(() => supported);
  await reviewInvestigation(
    generator,
    {
      ...candidate,
      causalFindings: [
        {
          candidateRef: 1,
          direction: 'candidate_caused_this',
          rationale: 'r',
          confidence: 60,
          evidenceIds: [causal.id!],
        },
      ],
      rankedHypotheses: [
        {
          hypothesis: 'h',
          confidence: 60,
          evidence: 'e',
          contradictingEvidenceIds: [hypothesis.id!],
        },
      ],
    },
    [cited, causal, hypothesis, ...Array.from({ length: 40 }, () => uncited(50_000))],
    signal(),
  );
  const records = shown(prompts);
  for (const { id } of [causal, hypothesis])
    expect(String(records.get(id!)!.output)).toHaveLength(toolResultMaxChars());
});

test('a page the investigator opened is cut after other uncited records', async () => {
  const { generator, prompts } = recording(() => supported);
  const page = { ...uncited(50_000), tool: 'read_recorded_evidence' };
  const rest = Array.from({ length: 40 }, () => uncited(50_000));
  await reviewInvestigation(generator, candidate, [cited, page, ...rest], signal());
  expect(String(shown(prompts).get(page.id!)!.output)).toHaveLength(toolResultMaxChars());
});

test('uncited records are blanked before cited ones shrink, and both are named', async () => {
  const { generator, prompts } = recording(() => supported);
  const relied = Array.from({ length: 30 }, () => uncited(50_000));
  const other = uncited(50_000);
  const result = await reviewInvestigation(
    generator,
    { ...candidate, evidenceIds: [citedId, ...relied.map((record) => record.id!)] },
    [cited, ...relied, other],
    signal(),
  );
  const records = shown(prompts);
  expect(records.get(other.id!)).toMatchObject({ output: '', truncated: true });
  expect(String(records.get(relied[0]!.id!)!.output)).toHaveLength(toolResultMaxChars() / 2);
  expect(result.unknowns?.[0]?.question).toContain('31 large records');
});

test('a verdict that cites a blanked record fails the review', async () => {
  const hidden = uncited(50_000);
  const { generator } = recording(() => ({ ...supported, evidenceIds: [hidden.id!] }));
  const relied = Array.from({ length: 30 }, () => uncited(50_000));
  const result = await reviewInvestigation(
    generator,
    { ...candidate, evidenceIds: relied.map((record) => record.id!) },
    [...relied, hidden],
    signal(),
  );
  expect(result.outcome).toBe('inconclusive');
  expect(result.review).toMatchObject({ status: 'failed', failureKind: 'validation' });
});

test('a conclusion that cites nothing is never reviewed against blanked records', async () => {
  const { generator, prompts } = recording(() => supported);
  const result = await reviewInvestigation(
    generator,
    { ...candidate, evidenceIds: [] },
    Array.from({ length: 120 }, () => uncited(50_000)),
    signal(),
  );
  expect(prompts).toHaveLength(0);
  expect(result.review).toMatchObject({ status: 'failed', failureKind: 'budget' });
});

test('supplied evidence too large to keep whole is shortened and named', async () => {
  const { generator, prompts } = recording(() => supported);
  const supplied = uncited(200_000);
  const result = await reviewInvestigation(generator, candidate, [cited, supplied], signal(), {
    ...task,
    evidence: [supplied],
  });
  expect(shown(prompts).get(supplied.id!)!.truncated).toBe(true);
  expect(result.outcome).toBe('conclusive');
  expect(result.unknowns?.[0]?.attemptedEvidenceIds).toEqual([supplied.id]);
});

test('evidence supplied with the task stays whole while other records can give way', async () => {
  const { generator, prompts } = recording(() => supported);
  const supplied = uncited(20_000);
  await reviewInvestigation(
    generator,
    candidate,
    [cited, supplied, ...Array.from({ length: 40 }, () => uncited(50_000))],
    signal(),
    { ...task, evidence: [supplied] },
  );
  const record = shown(prompts).get(supplied.id!)!;
  expect(record.output).toBe(supplied.output);
  expect(record.truncated).toBeUndefined();
});

test.each(['rca', 'recovery'] as const)(
  'a page read from a long record reaches the reviewer of an assessment only: %s',
  async (disposition) => {
    const { generator, prompts } = recording(() => supported);
    const pageId = randomUUID();
    const page = { ...cited, id: pageId, tool: 'read_recorded_evidence', output: 'page two' };
    const engine = reviewedEngine(
      {
        ...makeFakeEngine(),
        investigate: async () => ({
          ...candidate,
          disposition,
          evidenceReceipts: [
            ...candidate.evidenceReceipts!,
            { evidenceId: pageId, tool: 'read_recorded_evidence', outcome: 'complete' },
          ],
        }),
      },
      generator,
    );
    await engine.investigate(task, {
      tools: [],
      ctx: { audit: { record: async () => randomUUID() } },
      readEvidence: async (id: string) => (id === pageId ? page : id === citedId ? cited : null),
      signal: signal(),
    } as unknown as TriageRuntime);
    expect([...shown(prompts).keys()]).toEqual(
      disposition === 'rca' ? [citedId, pageId] : [citedId],
    );
  },
);

test('when no excerpt fits the run keeps the reason', async () => {
  const { generator, prompts } = recording(() => supported);
  const result = await reviewInvestigation(
    generator,
    { ...candidate, detail: 'x'.repeat(160_000) },
    [cited, uncited(250_000)],
    signal(),
  );
  expect(prompts).toHaveLength(0);
  expect(result.outcome).toBe('inconclusive');
  const reason = 'Evidence review input budget exceeded; coverage is incomplete.';
  expect(result.summary).toBe('Could not double-check this result, so it is not shown.');
  expect(result.unknowns?.at(-1)?.question).toBe(reason);
  expect(result.review).toMatchObject({ status: 'failed', failureReason: reason });
  expect(result.reviewGaps).toEqual([reason]);
});

test('a recovery budget failure never falls back to excerpts and needs a human', async () => {
  const { generator, prompts } = recording(() => supported);
  const recovery: TriageResult = {
    ...candidate,
    disposition: 'recovery',
    recovery: {
      outcome: 'recovered',
      recovered: true,
      evidence: [],
      evidenceIds: [citedId],
      unknowns: [],
      nextStep: null,
    },
  };
  const result = await reviewInvestigation(
    generator,
    recovery,
    [{ ...cited, outcome: 'data' }, uncited(250_000), uncited(250_000)],
    signal(),
  );
  expect(prompts).toHaveLength(0);
  expect(result.outcome).toBe('inconclusive');
  expect(result.recovery).toMatchObject({ outcome: 'needs_human', recovered: false });
  expect(result.recovery?.questions?.[0]).toMatchObject({
    question: 'Evidence review input budget exceeded; coverage is incomplete.',
    resolutionRelevance: 'blocking',
  });
});

test('a genuine reviewer rejection keeps the reviewer summary as the answer, not a question', async () => {
  const { generator } = recording(() => ({
    supported: false,
    rejection: 'insufficient_evidence',
    summary: 'The deploy is not linked to the error rate change.',
    evidenceIds: [citedId],
  }));
  const result = await reviewInvestigation(generator, candidate, [cited], signal());
  expect(result.outcome).toBe('inconclusive');
  expect(result.summary).toBe('The deploy is not linked to the error rate change.');
  expect(result.unknowns?.at(-1)?.question).toBe(
    'Evidence review found the conclusion unsupported but named no specific missing proof.',
  );
});
