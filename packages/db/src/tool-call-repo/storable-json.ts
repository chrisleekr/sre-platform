const repairText = (text: string): string =>
  text.replaceAll('\0', '\uFFFD').replace(/\p{Surrogate}/gu, '\uFFFD');

/**
 * Postgres jsonb rejects NUL and unpaired surrogates, so one in a log line would lose the whole
 * result. Returns the JSON form of a value with each of them replaced by U+FFFD, keys included.
 *
 * @param value - Tool input or output about to be stored; undefined stays undefined.
 */
export function storableJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value), (_key, item: unknown) => {
    if (typeof item === 'string') return repairText(item);
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [repairText(key), child]));
  });
}
