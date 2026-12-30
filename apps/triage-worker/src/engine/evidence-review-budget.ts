import { ZodError, type infer as Infer, type ZodType } from 'zod';
import { ProviderRateLimitError } from './types';
import { parseWithLengthRepair } from './structured-repair';
import {
  evidenceSliceSchema,
  EVIDENCE_SLICE_INSTRUCTION,
  EvidenceReviewFailure,
  reviewValidationFailure,
  type ReviewStage,
} from './evidence-review-contracts';
export { EvidenceReviewFailure } from './evidence-review-contracts';
import type { reportRecoverySchema } from './report-recovery';
import type {
  InvestigationEvidence,
  ResumeInput,
  StructuredGenerator,
  TriageInput,
  TriageResult,
} from './types';
import { RECORDED_EVIDENCE_TOOL } from './recorded-evidence';
import { cutForModel, toolResultMaxChars } from './tool-result';
import { encodeForModel } from './toon';
import { ELISION_MARKER, transcriptBudgetChars } from '../worker/transcript';

interface Review {
  correctedRecovery?: Infer<typeof reportRecoverySchema>;
  supported: boolean;
  rejection?: 'insufficient_evidence' | 'contradictory_evidence' | 'missing_capability';
  summary: string;
  detail?: string;
  gaps?: string[];
  nextStep?: string;
  evidenceIds: string[];
}

interface Slice {
  evidenceId: string;
  offset: number;
  endOffset: number;
  totalLength: number;
  content: string;
}

/** Evidence the candidate relies on, including records its hypotheses say contradict it. */
export function citedEvidenceIds(candidate: TriageResult): Set<string> {
  return new Set([
    ...(candidate.evidenceIds ?? []),
    ...(candidate.recovery?.evidenceIds ?? []),
    ...(candidate.causalFindings ?? []).flatMap((finding) => finding.evidenceIds),
    ...(candidate.rankedHypotheses ?? []).flatMap((hypothesis) => [
      ...(hypothesis.supportingEvidenceIds ?? []),
      ...(hypothesis.contradictingEvidenceIds ?? []),
    ]),
  ]);
}

// The history is repeated in every 96,000-character chunk prompt, so an operator-raised transcript
// budget must not crowd out the records.
const REVIEWER_PRIOR_MAX_CHARS = 32_000;

/**
 * The reviewer judges the admitted records, so the tool steps that produced them are dropped rather
 * than repeated in every chunk, and older messages give way to the newest within the transcript budget.
 */
function reviewerPrior(prior: ResumeInput['prior']): ResumeInput['prior'] {
  const isMarker = (message: ResumeInput['prior'][number]) =>
    message.author === ELISION_MARKER.author && message.content === ELISION_MARKER.content;
  const messages = prior.filter((message) => message.kind !== 'tool_step');
  // splitResumeInput pins the opener ahead of its marker; the opener survives the trim and an existing
  // marker is neither charged to the budget nor repeated.
  const pinned =
    messages.length > 1 && !isMarker(messages[0]!) && isMarker(messages[1]!) ? [messages[0]!] : [];
  const rest = messages.slice(pinned.length).filter((message) => !isMarker(message));
  let remaining =
    Math.min(transcriptBudgetChars(), REVIEWER_PRIOR_MAX_CHARS) - (pinned[0]?.content.length ?? 0);
  let start = rest.length;
  while (start > 0 && rest[start - 1]!.content.length <= remaining)
    remaining -= rest[--start]!.content.length;
  const elided = start > 0 || messages.length > pinned.length + rest.length;
  return [...pinned, ...(elided ? [{ ...ELISION_MARKER }] : []), ...rest.slice(start)];
}

const PROMPT_MAX_CHARS = 160_000;

const EXCERPT_COVERAGE =
  'A record marked truncated shows only part of a longer output, the end for logs; totalCharacters is its full size. A cut is not itself a reason to reject: judge whether the shown text supports the conclusion. Never treat something as absent because a truncated record does not show it, and a conclusion that needs such an absence is unsupported. An empty output on a truncated record was not shown and proves nothing.';

/** Excerpt sizes from most to least detail, as characters per [cited, uncited] record. */
function excerptSizes(view: number): [cited: number, uncited: number][] {
  return [
    ...[48_000, 24_000, 12_000]
      .filter((size) => size > view)
      .map((size): [number, number] => [size, size]),
    [view, view],
    [view, Math.floor(view / 4)],
    [view, 0],
    [Math.floor(view / 2), 0],
    [Math.floor(view / 4), 0],
  ];
}

/**
 * One oversized listing can exceed the whole prompt while the investigator only ever saw its first
 * characters, so holding the reviewer to the full record fails reviews over text nobody relied on.
 * Returns the most detailed cut of the records that `fits`, or null when none does.
 */
function excerptEvidence(
  candidate: TriageResult,
  evidence: InvestigationEvidence[],
  task: TriageInput | undefined,
  fits: (records: unknown[]) => boolean,
): { records: unknown[]; underReadIds: string[]; hiddenIds: Set<string> } | null {
  const view = toolResultMaxChars();
  const cited = citedEvidenceIds(candidate);
  // Supplied evidence reaches the investigator uncut, so it is cut only when nothing else fits.
  const seenWhole = new Set((task?.evidence ?? []).map((record) => record.id));
  const rendered = evidence.map((record) => ({ record, text: encodeForModel(record.output) }));
  // A page the investigator opened from a longer record is evidence it chose to rely on.
  const relied = (record: InvestigationEvidence) =>
    cited.has(record.id!) || record.tool === RECORDED_EVIDENCE_TOOL;
  const reliesOnAny = evidence.some(relied);
  const attempts = [true, false].flatMap((keepSupplied) =>
    excerptSizes(view).map((sizes) => ({ keepSupplied, sizes })),
  );
  for (const { keepSupplied, sizes } of attempts) {
    const [citedSize, uncitedSize] = sizes;
    // Blanking the rest would leave the reviewer nothing to judge a conclusion that cites nothing.
    if (uncitedSize === 0 && !reliesOnAny) continue;
    const underReadIds: string[] = [];
    const hiddenIds = new Set<string>();
    const records = rendered.map(({ record, text }) => {
      const size = relied(record) ? citedSize : uncitedSize;
      const supplied = seenWhole.has(record.id);
      if (text.length <= size || (keepSupplied && supplied)) return record;
      if (size < view || supplied) underReadIds.push(record.id!);
      if (size === 0) hiddenIds.add(record.id!);
      return {
        ...record,
        output: size ? cutForModel(record.tool, record.output, size) : '',
        truncated: true,
        totalCharacters: text.length,
      };
    });
    if (fits(records)) return { records, underReadIds, hiddenIds };
  }
  return null;
}

export interface BoundedReview {
  review: Review;
  /** Oversized records were cut to an excerpt so one call could weigh all of them together. */
  excerpted: boolean;
  /** Records shown to the reviewer in less detail than the investigator saw. */
  underReadIds: string[];
}

/** Review the candidate against its evidence within the prompt budget. Evidence that fits is sent
 * whole. Otherwise recovery is reviewed slice by slice, because partial coverage must never authorize
 * resolution, and every other answer is reviewed once against an excerpt of each oversized record.
 * @param generator - Existing structured provider boundary.
 * @param schema - Review response contract.
 * @param instruction - Evidence and temporal safety instructions.
 * @param candidate - Answer awaiting review.
 * @param evidence - Admitted durable evidence.
 * @param signal - Shared investigation deadline.
 * @param task - Original responder request.
 */
export async function boundedEvidenceReview(
  generator: StructuredGenerator,
  schema: ZodType<Review>,
  instruction: string,
  candidate: TriageResult,
  evidence: InvestigationEvidence[],
  signal: AbortSignal,
  task?: TriageInput,
): Promise<BoundedReview> {
  if (evidence.some((record) => !record.id))
    throw new EvidenceReviewFailure(
      'Evidence review record is missing an id; coverage is incomplete.',
    );
  const context = {
    task: task
      ? {
          ...task,
          evidence: undefined,
          ...('prior' in task && Array.isArray(task.prior)
            ? { prior: reviewerPrior(task.prior) }
            : {}),
        }
      : undefined,
    candidate,
  };
  const allowed = new Set(evidence.flatMap((record) => (record.id ? [record.id] : [])));
  const generate = async <T>(
    value: unknown,
    cap: number,
    stage: ReviewStage,
    responseSchema: ZodType<T>,
  ): Promise<T> => {
    signal.throwIfAborted();
    const prompt = JSON.stringify(value);
    if (prompt.length > cap)
      throw new EvidenceReviewFailure(
        `Evidence review ${stage} input budget exceeded (${prompt.length} > ${cap}); coverage is incomplete.`,
      );
    try {
      // A reviewer note or corrected field longer than its limit is trimmed, not treated as a failed
      // review: the length says nothing about whether the evidence supports the conclusion.
      const review = parseWithLengthRepair(
        responseSchema,
        await generator.generate(prompt, responseSchema, {
          signal,
          system: stage === 'slice' ? EVIDENCE_SLICE_INSTRUCTION : instruction,
          repairOverlength: true,
        }),
      );
      signal.throwIfAborted();
      return review;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof ProviderRateLimitError) throw error;
      if (error instanceof ZodError) throw reviewValidationFailure(error, stage);
      throw new EvidenceReviewFailure(
        error instanceof Error && error.name === 'TimeoutError'
          ? `Evidence review ${stage} timed out; coverage is incomplete.`
          : `Evidence review ${stage} provider was unavailable; coverage is incomplete.`,
        'provider',
      );
    }
  };
  const finalReview = async (value: unknown, cap: number, stage: 'single' | 'synthesis') => {
    const review = await generate(value, cap, stage, schema);
    if (
      [
        ...review.evidenceIds,
        ...(review.correctedRecovery?.evidenceIds ?? []),
        ...(review.correctedRecovery?.questions.flatMap(
          (question) => question.attemptedEvidenceIds,
        ) ?? []),
      ].some((id) => !allowed.has(id))
    )
      throw new EvidenceReviewFailure(
        `Evidence review ${stage} cited foreign or unadmitted evidence.`,
        'validation',
      );
    return review;
  };
  const single = {
    ...context,
    evidence,
    coverage: 'Bounded records, not proof of historical absence',
  };
  const fitsPrompt = (value: unknown) => JSON.stringify(value).length <= PROMPT_MAX_CHARS;
  if (fitsPrompt(single))
    return {
      review: await finalReview(single, PROMPT_MAX_CHARS, 'single'),
      excerpted: false,
      underReadIds: [],
    };
  if (candidate.disposition !== 'recovery') {
    const input = (shown: unknown[]) => ({
      ...single,
      evidence: shown,
      coverage: `${EXCERPT_COVERAGE} ${single.coverage}`,
    });
    const excerpts = excerptEvidence(candidate, evidence, task, (shown) =>
      fitsPrompt(input(shown)),
    );
    if (!excerpts)
      throw new EvidenceReviewFailure(
        'Evidence review input budget exceeded; coverage is incomplete.',
      );
    const review = await finalReview(input(excerpts.records), PROMPT_MAX_CHARS, 'single');
    if (review.supported && review.evidenceIds.some((id) => excerpts.hiddenIds.has(id)))
      throw new EvidenceReviewFailure(
        'Evidence review single cited a record it was not shown.',
        'validation',
      );
    return { review, excerpted: true, underReadIds: excerpts.underReadIds };
  }

  const records = evidence.map((record) => ({
    id: record.id,
    content: JSON.stringify(record),
  }));
  if (records.reduce((total, record) => total + record.content.length, 0) > 480_000)
    throw new EvidenceReviewFailure(
      'Evidence review input budget exceeded; coverage is incomplete.',
    );
  const chunkInput = (slices: Slice[]) => ({
    ...context,
    evidenceSlices: slices,
    coverage: 'Partial record slices; offsets are half-open serialized-record character ranges.',
  });
  const fits = (slices: Slice[]) => JSON.stringify(chunkInput(slices)).length <= 96_000;
  if (!fits([]))
    throw new EvidenceReviewFailure('Evidence review context exceeds the chunk input budget.');
  const chunks: Slice[][] = [];
  let chunk: Slice[] = [];
  for (const record of records) {
    for (let offset = 0; offset < record.content.length;) {
      signal.throwIfAborted();
      if (chunks.length === 6)
        throw new EvidenceReviewFailure(
          `Evidence review chunk budget exceeded; repeated context uses ${JSON.stringify(context).length} characters of each 96,000-character prompt. Coverage is incomplete.`,
        );
      const slice = (endOffset: number): Slice => ({
        evidenceId: record.id!,
        offset,
        endOffset,
        totalLength: record.content.length,
        content: record.content.slice(offset, endOffset),
      });
      // Measure the actual prompt, including repeated context, range metadata and JSON escaping.
      let endOffset = Math.min(record.content.length, offset + 80_000);
      if (!fits([...chunk, slice(endOffset)])) {
        let low = offset;
        let high = endOffset - 1;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (fits([...chunk, slice(middle)])) low = middle;
          else high = middle - 1;
        }
        endOffset = low;
      }
      if (endOffset === offset) {
        if (!chunk.length)
          throw new EvidenceReviewFailure(
            'Evidence review context leaves no evidence slice budget.',
          );
        chunks.push(chunk);
        chunk = [];
        continue;
      }
      chunk.push(slice(endOffset));
      offset = endOffset;
      if (offset < record.content.length) {
        chunks.push(chunk);
        chunk = [];
      }
    }
  }
  if (chunk.length) chunks.push(chunk);
  const ranges = (slices: Slice[]) => slices.map(({ content: _content, ...range }) => range);
  const synthesisInput = (reviewedEvidence: unknown) => ({
    ...context,
    reviewedEvidence,
    coverage:
      'All admitted serialized records were covered. Synthesize the source-linked reviews, reconcile differing observation times and conflicting claims; complete coverage does not prove the candidate.',
  });
  // Reserve the maximum permitted review output before spending any provider calls.
  const reserved = chunks.map((slices) => ({ slices: ranges(slices), review: 'x'.repeat(4_000) }));
  if (JSON.stringify(synthesisInput(reserved)).length > 96_000)
    throw new EvidenceReviewFailure(
      'Evidence review context leaves insufficient synthesis budget.',
    );
  const reviewed: {
    slices: Omit<Slice, 'content'>[];
    review: Infer<typeof evidenceSliceSchema>;
  }[] = [];
  const covered = new Map<string, number>();
  for (const slices of chunks) {
    const review = await generate(chunkInput(slices), 96_000, 'slice', evidenceSliceSchema);
    const serializedLength = JSON.stringify(review).length;
    if (serializedLength > 4_000)
      throw new EvidenceReviewFailure(
        `Evidence review slice output budget exceeded (${serializedLength} > 4000); coverage is incomplete.`,
      );
    // The slice reviewer ran out of its own output bounds; that is a budget limit, not a finding.
    if (!review.complete)
      throw new EvidenceReviewFailure('Evidence review slice coverage is incomplete.', 'budget');
    // A note must rest on a record this chunk read; it may relate that record to another admitted one.
    const read = new Set(slices.map((slice) => slice.evidenceId));
    if (
      review.notes.some(
        (note) =>
          !note.evidenceIds.some((id) => read.has(id)) ||
          note.evidenceIds.some((id) => !allowed.has(id)),
      )
    )
      throw new EvidenceReviewFailure(
        'Evidence review slice cited foreign or unadmitted evidence.',
        'validation',
      );
    for (const slice of slices) {
      if ((covered.get(slice.evidenceId) ?? 0) !== slice.offset)
        throw new EvidenceReviewFailure('Evidence review coverage contains a gap or overlap.');
      covered.set(slice.evidenceId, slice.endOffset);
    }
    reviewed.push({ slices: ranges(slices), review });
  }
  if (records.some((record) => covered.get(record.id!) !== record.content.length))
    throw new EvidenceReviewFailure('Evidence review coverage is incomplete.');
  return {
    review: await finalReview(synthesisInput(reviewed), 96_000, 'synthesis'),
    excerpted: false,
    underReadIds: [],
  };
}
