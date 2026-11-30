import { expect, test } from 'vitest';
import type { IncidentFindingPromotionReason } from '@sre/contracts';
import { findingPromotionLabel } from '../investigationRuns';

test('a trusted finding reads as the confirmed finding', () => {
  expect(
    findingPromotionLabel({
      promotion: 'trusted_assessment',
      promotionReason: 'conclusive_assessment',
    }),
  ).toBe('Confirmed finding');
});

test.each([
  ['investigation_inconclusive', 'Not confirmed'],
  ['missing_capability', 'Blocked · data source or access needed'],
  ['stale_evidence', 'Not confirmed · evidence out of date'],
  ['state_changed', 'Not confirmed · incident changed'],
  ['investigation_failed', 'Investigation failed'],
  ['budget_exhausted', 'Stopped · automatic budget used up'],
  ['terminal_incident', 'Not added · incident already closed'],
] as const)('a not-promoted %s finding reads %s', (promotionReason, label) => {
  expect(findingPromotionLabel({ promotion: 'not_promoted', promotionReason })).toBe(label);
});

test('a reason this bundle does not know still gets a label', () => {
  expect(
    findingPromotionLabel({
      promotion: 'not_promoted',
      promotionReason: 'future_reason' as IncidentFindingPromotionReason,
    }),
  ).toBe('Not confirmed');
});
