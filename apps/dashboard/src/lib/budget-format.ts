// Budget wording shared by the Error budgets panel and the deploy list. Both surfaces render the
// same signed fraction, so re-deriving the string per surface is how one of them ends up printing an
// overage as a negative percentage while the other spells it out.

/** Formats a fraction as a one-decimal percentage. */
export function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * Formats an objective target such as 0.9995 as 99.95%. One decimal would round it to 100.0%, and ten
 * digits keep targets such as 0.99999999 below 100% while dropping float noise. Pinned to en-US so the
 * decimal point matches `budgetLabel` in the same row.
 */
export function formatTarget(target: number): string {
  return `${(target * 100).toLocaleString('en-US', { maximumFractionDigits: 10 })}%`;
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
