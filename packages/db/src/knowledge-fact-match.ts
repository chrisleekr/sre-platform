// Embedding similarity scores "worker-01 has 4 cores" close to "worker-02 has 8 cores", so merging
// two facts also requires their identifiers to agree.

/** Matches the basis line of a fact that was observed or stated by a responder. */
export const CONFIRMED_BASIS = /\nBasis: (?:observed|responder)(?:;|$)/;

/**
 * The identifiers in a text: every token with a digit, such as an address, host, count or version.
 *
 * @param text - Statement or stored fact content; its basis line is ignored.
 */
export function identifierTokens(text: string): Set<string> {
  return new Set(
    text
      // The basis line names the source, whose ids say nothing about the fact.
      .replace(/\nBasis: .*$/, '')
      .toLowerCase()
      .split(/[\s,;]+/)
      // The lookbehind keeps a long punctuation run from backtracking quadratically.
      .map((token) => token.replace(/^\(+/, '').replace(/(?<![.:)])[.:)]+$/, ''))
      .filter((token) => /\d/.test(token)),
  );
}

/**
 * Whether every identifier in a statement, at least one, also appears in an existing fact.
 *
 * @param statement - Newer or duplicate text.
 * @param existing - Text of the fact it may merge into.
 */
export function restatesFact(statement: string, existing: string): boolean {
  const wanted = identifierTokens(statement);
  const known = identifierTokens(existing);
  return wanted.size > 0 && [...wanted].every((token) => known.has(token));
}
