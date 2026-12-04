// Budget wording shared by the Error budgets panel and the deploy list. Both surfaces render the
// same signed fraction, so re-deriving the string per surface is how one of them ends up printing an
// overage as a negative percentage while the other spells it out.

/** Formats a fraction as a one-decimal percentage. */
export function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * Formats an objective target such as 0.9995 as 99.95%. One decimal would round it to 100.0%. Fifteen
 * significant digits show a typed target exactly while dropping the float noise of `* 100`; a target
 * too close to 1 for that falls back to full double precision, so no target below 1 reads as 100%.
 * Pinned to en-US so the decimal point matches `budgetLabel` in the same row.
 */
export function formatTarget(target: number): string {
  const percent = target * 100;
  const text = percent.toLocaleString('en-US', { maximumSignificantDigits: 15 });
  return `${text === '100' && target < 1 ? percent.toLocaleString('en-US', { maximumSignificantDigits: 17 }) : text}%`;
}

/**
 * Budget headline for a signed remaining-budget fraction. An overage reads as an overage, never as
 * a negative percentage.
 *
 * @param remaining - Remaining budget as a signed fraction; negative means over budget.
 */
export function budgetLabel(remaining: number): string {
  return remaining < 0
    ? `Over budget by ${formatPercent(-remaining)}`
    : `${formatPercent(remaining)} budget left`;
}
