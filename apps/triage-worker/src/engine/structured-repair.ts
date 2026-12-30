import type { ZodType } from 'zod';
import type { StructuredGenerationOptions } from './types';

/** Message of the single-line check, the only custom check this repair may satisfy by flattening. */
export const SINGLE_LINE_MESSAGE = 'must be a single line';

/** Arrays and objects share property-key access, so one record view covers both containers on the path. */
function container(value: unknown): Record<PropertyKey, unknown> | null {
  return value !== null && typeof value === 'object'
    ? (value as Record<PropertyKey, unknown>)
    : null;
}

/** Longest limit treated as a short responder-facing field, such as a summary, gap or next step. */
const SENTENCE_CUT_MAX = 400;

/**
 * Cuts text to at most `max` characters. For a short field (`max` of at most 400) it prefers the
 * last complete sentence (ending in ". ", "! ", "? " or a newline) when that keeps at least 60% of
 * `max`, because a responder-facing line cut mid-sentence reads as a broken claim. Longer fields,
 * and short ones without such a boundary, cut hard and mark the cut with an ellipsis so it is
 * visible.
 */
function trimToLength(value: string, max: number): string {
  // A value flattened to one line can already fit; cutting it would drop its last sentence.
  if (value.length <= max) return value;
  // Postgres jsonb rejects a lone surrogate, so a pair split by the cut is dropped.
  const hardCut = `${value.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/u, '')}…`;
  if (max > SENTENCE_CUT_MAX) return hardCut;
  const window = value.slice(0, max + 1);
  let end = -1;
  for (const match of window.matchAll(/[.!?](?=\s)|\n/g)) {
    const cut = match[0] === '\n' ? match.index : match.index + 1;
    if (cut <= max) end = cut;
  }
  if (end >= Math.ceil(max * 0.6)) return value.slice(0, end).trimEnd();
  return hardCut;
}

/**
 * Parses provider output, repairing only string formatting: over-length strings and line breaks.
 *
 * Providers do not enforce length or single-line rules (strict tools drop them), and neither says
 * anything about whether a conclusion holds. A string that fails the single-line check is flattened
 * to one line; an over-length string is then trimmed to the schema maximum. For
 * limits of at most 400 characters a trim keeps whole sentences when the last sentence end within
 * the limit keeps at least 60% of it; otherwise it cuts hard with a trailing ellipsis. Over-length
 * arrays are never trimmed: dropping items silently drops findings such as a contradiction note.
 * Any other issue, or a value that still fails after repair, throws the original validation error.
 *
 * @param schema - Caller's zod schema, the only authority on the accepted shape.
 * @param raw - Untrusted provider output.
 */
export function parseWithLengthRepair<T>(schema: ZodType<T>, raw: unknown): T {
  const first = schema.safeParse(raw);
  if (first.success) return first.data;
  const copy: unknown = structuredClone(raw);
  const parentOf = (path: readonly PropertyKey[]) => {
    let parent = container(copy);
    for (const key of path.slice(0, -1)) parent = container(parent?.[key]);
    return parent;
  };
  const flattens: (readonly PropertyKey[])[] = [];
  const trims: { path: readonly PropertyKey[]; max: number }[] = [];
  for (const issue of first.error.issues) {
    const value = issue.path.length > 0 ? parentOf(issue.path)?.[issue.path.at(-1)!] : undefined;
    if (
      issue.code === 'too_big' &&
      issue.origin === 'string' &&
      typeof issue.maximum === 'number' &&
      issue.path.length > 0
    )
      trims.push({ path: issue.path, max: issue.maximum });
    else if (
      issue.code === 'custom' &&
      issue.message === SINGLE_LINE_MESSAGE &&
      typeof value === 'string' &&
      /[\r\n]/u.test(value)
    )
      flattens.push(issue.path);
    else throw first.error;
  }
  // Flatten before trimming, so a field that broke both rules is cut on its one-line form.
  for (const path of flattens) {
    const parent = parentOf(path)!;
    parent[path.at(-1)!] = (parent[path.at(-1)!] as string).replace(/\s+/g, ' ').trim();
  }
  for (const { path, max } of trims) {
    const parent = parentOf(path);
    const value = parent?.[path.at(-1)!];
    if (typeof value === 'string') parent![path.at(-1)!] = trimToLength(value, max);
  }
  const repaired = schema.safeParse(copy);
  if (repaired.success) return repaired.data;
  throw first.error;
}

/**
 * Parses generator output, trimming over-length strings only when the caller opted in.
 *
 * @param schema - Caller's zod schema.
 * @param raw - Untrusted provider output.
 * @param options - Generation options; `repairOverlength` selects the repairing parse.
 */
export function parseStructuredOutput<T>(
  schema: ZodType<T>,
  raw: unknown,
  options?: StructuredGenerationOptions,
): T {
  return options?.repairOverlength ? parseWithLengthRepair(schema, raw) : schema.parse(raw);
}
