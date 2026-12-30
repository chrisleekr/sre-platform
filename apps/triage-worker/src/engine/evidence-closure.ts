import type { InvestigationGap } from '@sre/contracts';

export interface EvidenceReceipt {
  evidenceId: string;
  tool: string;
  outcome: 'complete' | 'partial' | 'unavailable';
}

export interface EvidenceClosureDecision {
  challenge: boolean;
  message: string | null;
}

/**
 * An observable question is by definition one an available tool can still answer, and drafts also
 * class a check they never ran as partial evidence by citing an unrelated attempt, then hand its
 * query to the responder. Challenge one draft that leaves either kind. The model still chooses the
 * diagnostic operations; this gate only stops an investigation ending before they are tried.
 * Callers pass canContinue false for a short check that reports a different episode: that draft is
 * discarded for a full investigation, so closing its questions is wasted work.
 */
export function evidenceClosureDecision(
  gaps: InvestigationGap[],
  options: { challengeUsed: boolean; canContinue: boolean },
): EvidenceClosureDecision {
  if (options.challengeUsed || !options.canContinue) return { challenge: false, message: null };
  const open = gaps.filter(
    (gap) => gap.category === 'observable' || gap.category === 'partial_evidence',
  );
  if (open.length === 0) return { challenge: false, message: null };

  const questions = open
    .slice(0, 8)
    .map((gap) => `- [${gap.evidenceKind ?? 'unspecified'}] ${gap.question.slice(0, 240)}`)
    .join('\n');
  return {
    challenge: true,
    message:
      'The draft leaves questions an available tool can still answer. Search the incident evidence ' +
      'ledger first, then run each check with the available provider tools and cite what it ' +
      'returned. Submit a revised report. A question that names a query, a log or a resource to ' +
      'read is a check to run now, not one to hand over. Keep a question only when its check ran ' +
      'and what it returned still leaves it open (partial_evidence, citing that attempt and saying ' +
      'what is missing), the required capability or history is unavailable, evidence conflicts, ' +
      'or a human decision is required. If the leading cause still ' +
      `rests on an unanswered question, report inconclusive.\n${questions}`,
  };
}
