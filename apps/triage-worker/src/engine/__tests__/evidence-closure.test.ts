import { describe, expect, test } from 'vitest';
import { evidenceClosureDecision } from '../evidence-closure';

const observable = (attemptedEvidenceIds: string[] = []) => ({
  question: 'Which configuration is active?',
  category: 'observable' as const,
  evidenceKind: 'runtime_configuration' as const,
  attemptedEvidenceIds,
});

describe('evidenceClosureDecision', () => {
  test('challenges an unattempted observable question once', () => {
    const decision = evidenceClosureDecision([observable()], {
      challengeUsed: false,
      canContinue: true,
    });
    expect(decision.challenge).toBe(true);
    expect(decision.message).toContain('runtime_configuration');
  });

  test('challenges a partial answer once even when it cites an attempt', () => {
    const partial = {
      ...observable(['11111111-1111-4111-8111-111111111111']),
      category: 'partial_evidence' as const,
    };
    const first = evidenceClosureDecision([partial], { challengeUsed: false, canContinue: true });
    expect(first.challenge).toBe(true);
    expect(first.message).toContain('a check to run now');
    expect(evidenceClosureDecision([partial], { challengeUsed: true, canContinue: true })).toEqual({
      challenge: false,
      message: null,
    });
  });

  test('challenges an observable question even when it cites a record', () => {
    const evidenceId = '11111111-1111-4111-8111-111111111111';
    const decision = evidenceClosureDecision([observable([evidenceId])], {
      challengeUsed: false,
      canContinue: true,
    });
    expect(decision.challenge).toBe(true);
    expect(decision.message).toContain('Which configuration is active?');
    expect(decision.message).toContain('report inconclusive');
  });

  test('never challenges human decisions or an exhausted closure budget', () => {
    const operatorDecision = {
      ...observable(),
      category: 'operator_decision' as const,
      evidenceKind: null,
    };
    expect(
      evidenceClosureDecision([operatorDecision], {
        challengeUsed: false,
        canContinue: true,
      }).challenge,
    ).toBe(false);
    expect(
      evidenceClosureDecision([observable()], {
        challengeUsed: true,
        canContinue: true,
      }).challenge,
    ).toBe(false);
  });
});
