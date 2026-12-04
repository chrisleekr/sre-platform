const TIME_VALUE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const HOUR = 3_600_000;

/**
 * Lookup key shared by the recorder and the in-browser fake.
 * A time value such as `from=<now - 24h>` differs on every request, so the key keeps only its
 * distance from `now`, rounded to the hour. A 7-day window then never matches a recorded 30-day one.
 * Limit: two distinct times within the same hour of each other share a key.
 */
export function requestKey(method: string, path: string, search: string, now: number): string {
  const query = new URLSearchParams();
  for (const [name, value] of new URLSearchParams(search)) {
    const offset = TIME_VALUE.test(value) ? Math.round((Date.parse(value) - now) / HOUR) : NaN;
    query.append(name, Number.isNaN(offset) ? value : `now${offset < 0 ? '' : '+'}${offset}h`);
  }
  query.sort();
  const sorted = query.toString();
  return sorted ? `${method} ${path}?${sorted}` : `${method} ${path}`;
}
