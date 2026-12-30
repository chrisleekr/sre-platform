import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import { evidenceSliceSchema, reviewRecoverySchema } from '../evidence-review-contracts';
import { evidenceReviewSchema } from '../evidence-review';
import { parseWithLengthRepair, SINGLE_LINE_MESSAGE } from '../structured-repair';

const note = (text: string, evidenceIds = [crypto.randomUUID()]) => ({
  kind: 'observation' as const,
  text,
  evidenceIds,
});

describe('parseWithLengthRepair', () => {
  test('returns valid output unchanged', () => {
    const value = { complete: true, notes: [note('fine')] };
    expect(parseWithLengthRepair(evidenceSliceSchema, value)).toEqual(value);
  });

  test('trims an over-length nested string to the maximum with an ellipsis', () => {
    const raw = { complete: true, notes: [note('ok'), note('x'.repeat(900))] };
    const parsed = parseWithLengthRepair(evidenceSliceSchema, raw);
    expect(parsed.notes[1]!.text).toHaveLength(400);
    expect(parsed.notes[1]!.text.endsWith('…')).toBe(true);
    expect(parsed.notes[0]!.text).toBe('ok');
    // The caller's value is never mutated; only the parsed copy is trimmed.
    expect(raw.notes[1]!.text).toHaveLength(900);
  });

  test.each([400, 1_000])('drops a character split by a trim to %i', (max) => {
    // Repaired text is stored as jsonb, which rejects a lone surrogate.
    const kept = 'x'.repeat(max - 2);
    expect(
      parseWithLengthRepair(z.object({ text: z.string().max(max) }), { text: `${kept}😀 more` }),
    ).toEqual({ text: `${kept}…` });
  });

  test('never trims an over-long array, because dropping items drops findings', () => {
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    const raw = {
      complete: true,
      notes: Array.from({ length: 8 }, () => note('y'.repeat(401), ids)),
    };
    expect(() => parseWithLengthRepair(evidenceSliceSchema, raw)).toThrow(z.ZodError);
    const oneTooMany = { complete: true, notes: Array.from({ length: 7 }, () => note('ok')) };
    expect(() => parseWithLengthRepair(evidenceSliceSchema, oneTooMany)).toThrow(z.ZodError);
  });

  test('repairs a field inside a discriminated union branch', () => {
    const base = reviewRecoverySchema.parse({
      outcome: 'recovered',
      recovered: true,
      summary: 'Error rate returned to baseline.',
      evidence: [{ name: 'error rate', before: '12%', now: '0.1%' }],
      evidenceIds: [crypto.randomUUID()],
      unknowns: [],
      nextStep: 'Watch the next deploy.',
      recheckAfterMinutes: null,
      scheduleReason: null,
      questions: [],
    });
    const long = { ...base, nextStep: 'z'.repeat(5_000) };
    expect(() => reviewRecoverySchema.parse(long)).toThrow();
    const parsed = parseWithLengthRepair(reviewRecoverySchema, long);
    expect(parsed.nextStep?.endsWith('…')).toBe(true);
    expect(reviewRecoverySchema.parse(parsed)).toEqual(parsed);
  });

  test('throws the original error when any issue is not an over-length value', () => {
    const raw = { complete: 'yes', notes: [note('x'.repeat(900))] };
    const original = evidenceSliceSchema.safeParse(raw);
    expect(original.success).toBe(false);
    const error = (() => {
      try {
        parseWithLengthRepair(evidenceSliceSchema, raw);
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(z.ZodError);
    expect((error as z.ZodError).issues).toEqual(original.error!.issues);
  });

  test('cuts at the last sentence end within the limit and adds no ellipsis', () => {
    const schema = z.object({ summary: z.string().max(100) });
    const first = `${'a'.repeat(40)}. ${'b'.repeat(30)}!`;
    const parsed = parseWithLengthRepair(schema, { summary: `${first} ${'c'.repeat(80)}.` });
    expect(parsed.summary).toBe(first);
  });

  test('cuts at a newline boundary', () => {
    const schema = z.object({ summary: z.string().max(100) });
    const first = `${'a'.repeat(70)}`;
    const parsed = parseWithLengthRepair(schema, { summary: `${first}\n${'b'.repeat(80)}` });
    expect(parsed.summary).toBe(first);
  });

  test('falls back to a hard cut with an ellipsis when the sentence end keeps under 60%', () => {
    const schema = z.object({ summary: z.string().max(100) });
    const parsed = parseWithLengthRepair(schema, {
      summary: `${'a'.repeat(50)}. ${'b'.repeat(120)}`,
    });
    expect(parsed.summary).toHaveLength(100);
    expect(parsed.summary).toBe(`${'a'.repeat(50)}. ${'b'.repeat(47)}…`);
  });

  test('keeps a sentence end exactly at 60% of the limit and hard-cuts one below it', () => {
    const schema = z.object({ summary: z.string().max(100) });
    const kept = `${'a'.repeat(59)}.`;
    expect(parseWithLengthRepair(schema, { summary: `${kept} ${'b'.repeat(80)}` }).summary).toBe(
      kept,
    );
    const below = parseWithLengthRepair(schema, {
      summary: `${'a'.repeat(58)}. ${'b'.repeat(80)}`,
    });
    expect(below.summary).toHaveLength(100);
    expect(below.summary.endsWith('…')).toBe(true);
  });

  test('a limit above 400 always hard-cuts with an ellipsis, even after a sentence end', () => {
    const schema = z.object({ detail: z.string().max(1000) });
    const parsed = parseWithLengthRepair(schema, {
      detail: `${'a'.repeat(899)}. ${'b'.repeat(600)}`,
    });
    expect(parsed.detail).toHaveLength(1000);
    expect(parsed.detail.endsWith('…')).toBe(true);
  });

  test('ignores a period without following whitespace, such as a version or hostname', () => {
    const schema = z.object({ summary: z.string().max(100) });
    const parsed = parseWithLengthRepair(schema, { summary: `v1.2.3 ${'x'.repeat(200)}` });
    expect(parsed.summary.endsWith('…')).toBe(true);
    expect(parsed.summary).toHaveLength(100);
  });

  test("cuts a long review next step at a sentence, so Slack's next step never clips it mid-sentence", () => {
    const step = `${'Scale the deployment back to two replicas. '.repeat(15)}Then watch latency.`;
    const parsed = parseWithLengthRepair(evidenceReviewSchema, {
      supported: false,
      summary: 'Checkout latency is still high.',
      nextStep: step,
      evidenceIds: [],
    });
    expect(parsed.nextStep!.length).toBeLessThanOrEqual(400);
    expect(parsed.nextStep!.endsWith('replicas.')).toBe(true);
  });

  // The shape that failed live: a multi-line recovery step blocked the length repair of the gaps.
  test('flattens a multi-line single-line field and trims over-length gaps in the same review', () => {
    const recovery = {
      outcome: 'recovered',
      recovered: true,
      summary: 'The gateway 5xx rate is back to zero.',
      evidence: [{ name: '5xx rate', before: '21%', now: '0%' }],
      evidenceIds: [crypto.randomUUID()],
      unknowns: [],
      nextStep: '1. Check the node.\n2. Move the pods.',
      recheckAfterMinutes: null,
      scheduleReason: null,
      questions: [],
    };
    const raw = {
      supported: false,
      rejection: 'insufficient_evidence',
      summary: 'The bot returned 5xx while its node restarted.',
      gaps: [`What restarted kubelet? ${'Check the host journal. '.repeat(20)}`],
      nextStep: `1. Check the node.\n2. ${'Move the pods. '.repeat(40)}`,
      correctedRecovery: recovery,
      evidenceIds: [],
    };
    expect(evidenceReviewSchema.safeParse(raw).success).toBe(false);
    const parsed = parseWithLengthRepair(evidenceReviewSchema, raw);
    expect(parsed.correctedRecovery?.nextStep).toBe('1. Check the node. 2. Move the pods.');
    expect(parsed.gaps![0]!.length).toBeLessThanOrEqual(240);
    expect(parsed.gaps![0]!.startsWith('What restarted kubelet?')).toBe(true);
    expect(parsed.nextStep!.length).toBeLessThanOrEqual(400);
  });

  test('a field that fits once flattened is not cut', () => {
    const schema = z.object({
      step: z
        .string()
        .trim()
        .max(100)
        .refine((value) => !/[\r\n]/u.test(value), SINGLE_LINE_MESSAGE),
    });
    const parsed = parseWithLengthRepair(schema, {
      step: `${'Check the node now.\n    '.repeat(4)}Undo it.`,
    });
    expect(parsed.step).toBe(`${'Check the node now. '.repeat(4)}Undo it.`);
  });

  test('a multi-line value failing some other custom check is not flattened', () => {
    const schema = z.object({ query: z.string().refine((value) => !value.startsWith('#'), 'bad') });
    expect(() => parseWithLengthRepair(schema, { query: '#a\nb' })).toThrow(z.ZodError);
  });

  test('a custom check on a value without a line break is not repaired', () => {
    const schema = z.object({ name: z.string().refine((value) => value !== 'bad') });
    expect(() => parseWithLengthRepair(schema, { name: 'bad' })).toThrow(z.ZodError);
  });

  test('does not repair numeric limits', () => {
    const schema = z.object({ confidence: z.number().max(100) });
    expect(() => parseWithLengthRepair(schema, { confidence: 250 })).toThrow(z.ZodError);
  });
});
