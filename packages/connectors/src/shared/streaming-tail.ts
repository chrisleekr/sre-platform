/**
 * Read a response to its end while holding only its last bytes. Logs run oldest to newest, so a limit
 * counted from the start would drop the lines nearest a failure.
 * @param response - Provider response to drain.
 * @param maxBytes - Most bytes to keep.
 */
export async function readStreamingTail(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  let tail = new Uint8Array(0);
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      return {
        text: new TextDecoder().decode(tail),
        truncated: total > maxBytes,
      };
    }
    total += value.byteLength;
    if (value.byteLength >= maxBytes) {
      tail = value.slice(value.byteLength - maxBytes);
      continue;
    }
    const keepFromExisting = Math.min(tail.byteLength, maxBytes - value.byteLength);
    const next = new Uint8Array(keepFromExisting + value.byteLength);
    next.set(tail.subarray(tail.byteLength - keepFromExisting));
    next.set(value, keepFromExisting);
    tail = next;
  }
}
