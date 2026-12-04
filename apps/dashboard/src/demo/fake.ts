import { requestKey } from './keys';

export interface RecordedResponse {
  status: number;
  contentType: string;
  body: string;
  base64?: boolean;
}

export interface Recording {
  recordedAt: string;
  pages: string[];
  /** Keyed by `requestKey`. */
  responses: Record<string, RecordedResponse>;
}

export const REFUSAL = 'This action is disabled in the demo.';
const ISO = /"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)"/g;
const NULL_BODY = new Set([101, 204, 205, 304]);

/** Shifts recorded ISO timestamps so relative times stay as fresh as when recorded. */
export function rebase(text: string, shiftMs: number): string {
  return text.replace(ISO, (_, iso: string) =>
    JSON.stringify(new Date(Date.parse(iso) + shiftMs).toISOString()),
  );
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Answers one API request from the recording.
 * Never returns 401: authenticatedFetch treats it as a lost session and signs the visitor out.
 */
export function respond(
  recording: Recording,
  method: string,
  path: string,
  search: string,
  now = Date.now(),
): Response {
  const key = requestKey(method, path, search, now);
  // No fallback to another query variant: showing different data than asked for is worse than none.
  const hit = recording.responses[key];
  if (!hit) {
    if (method !== 'GET' && method !== 'HEAD') return json(403, { error: REFUSAL });
    console.error(`demo: no recorded response for ${key}`);
    return json(501, { error: 'Not available in the demo.' });
  }
  const headers = { 'content-type': hit.contentType };
  if (NULL_BODY.has(hit.status)) return new Response(null, { status: hit.status, headers });
  const body = hit.base64
    ? Uint8Array.from(atob(hit.body), (char) => char.charCodeAt(0))
    : hit.contentType.includes('json')
      ? rebase(hit.body, now - Date.parse(recording.recordedAt))
      : hit.body;
  return new Response(body, { status: hit.status, headers });
}

/** Incident stream stand-in. History loads over REST, so an idle socket still shows conversations. */
export class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState: number = FakeWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(readonly url: string) {
    super();
    setTimeout(() => {
      // close() may have run first, and a closed socket must not open.
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    });
  }

  // The API refuses a post with an error frame, not a close; mirror that.
  send(): void {
    const frame = { type: 'error', code: 'internal_error', message: REFUSAL };
    setTimeout(() =>
      this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) })),
    );
  }

  close(code = 1000): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.(new CloseEvent('close', { code }));
  }
}
