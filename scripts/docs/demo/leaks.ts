const PATTERNS: [string, RegExp][] = [
  ['Slack token', /xox[abpr]-[A-Za-z0-9-]+/],
  ['GitLab token', /glpat-[A-Za-z0-9_-]+/],
  ['provider API key', /\bsk-[A-Za-z0-9]{16,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
// RFC 2606 and RFC 6761 reserve these, so they can never name a real mailbox.
const RESERVED = /(^|\.)(test|example|invalid|localhost|example\.(com|net|org))$/i;

/**
 * Names, never values, of anything in published demo data that looks secret or personal.
 * @param text - Serialised recording.
 * @param known - Exact secrets the recording run itself created.
 */
export function findLeaks(text: string, known: Record<string, string>): string[] {
  const hits = Object.entries(known)
    .filter(([, value]) => value && text.includes(value))
    .map(([name]) => name);
  for (const [name, pattern] of PATTERNS) if (pattern.test(text)) hits.push(name);
  for (const match of text.matchAll(EMAIL))
    if (!RESERVED.test(match[1]!)) hits.push(`email on ${match[1]}`);
  return [...new Set(hits)];
}
