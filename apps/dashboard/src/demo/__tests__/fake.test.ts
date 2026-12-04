import { describe, expect, test, vi } from 'vitest';
import { FakeWebSocket, REFUSAL, rebase, respond, type Recording } from '../fake';
import { requestKey } from '../keys';

const recording: Recording = {
  recordedAt: '2026-01-01T00:00:00.000Z',
  pages: ['/w'],
  responses: {
    'GET /incidents?limit=20&status=open': {
      status: 200,
      contentType: 'application/json',
      body: '{"items":[{"openedAt":"2026-01-01T00:00:00.000Z"}]}',
    },
    'GET /incidents?limit=1': {
      status: 200,
      contentType: 'application/json',
      body: '{"items":[]}',
    },
    'GET /changes?from=now-24h&limit=25': {
      status: 200,
      contentType: 'application/json',
      body: '{"changes":[1,2,3]}',
    },
    'POST /ws/ticket': { status: 200, contentType: 'application/json', body: '{"ticket":"t"}' },
    'DELETE /me/session': { status: 204, contentType: 'text/plain', body: '' },
    'GET /attachments/1': {
      status: 200,
      contentType: 'image/png',
      body: btoa('\x89PNG'),
      base64: true,
    },
  },
};
const DAY = 86_400_000;

describe('demo fake API', () => {
  test('sorts query parameters into one key', () => {
    expect(requestKey('GET', '/incidents', '?status=open&limit=20', 0)).toBe(
      'GET /incidents?limit=20&status=open',
    );
  });

  test('keys a time value by its distance from now, so a later visit finds the same window', async () => {
    const now = Date.parse('2026-12-03T01:08:43.977Z');
    expect(requestKey('GET', '/changes', '?limit=25&from=2026-12-02T01%3A08%3A43.977Z', now)).toBe(
      'GET /changes?from=now-24h&limit=25',
    );
    const later = Date.parse('2027-03-02T09:00:00.000Z');
    expect(
      await respond(
        recording,
        'GET',
        '/changes',
        '?from=2027-03-01T09%3A00%3A00.000Z&limit=25',
        later,
      ).json(),
    ).toEqual({ changes: [1, 2, 3] });
  });

  test('never serves a recorded time window for a different one', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const later = Date.parse('2027-03-08T09:00:00.000Z');
    expect(
      respond(recording, 'GET', '/changes', '?from=2027-03-01T09%3A00%3A00.000Z&limit=25', later)
        .status,
    ).toBe(501);
    log.mockRestore();
  });

  test('serves the exact recording and shifts its timestamps', async () => {
    const response = respond(
      recording,
      'GET',
      '/incidents',
      '?status=open&limit=20',
      Date.parse(recording.recordedAt) + DAY,
    );
    expect(await response.json()).toEqual({ items: [{ openedAt: '2026-01-02T00:00:00.000Z' }] });
  });

  test('never serves a different query variant than the one asked for', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(respond(recording, 'GET', '/incidents', '?limit=25').status).toBe(501);
    log.mockRestore();
  });

  test('serves recorded page-load posts', async () => {
    expect(await respond(recording, 'POST', '/ws/ticket', '').json()).toEqual({ ticket: 't' });
  });

  test.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'refuses an unrecorded %s with the API error envelope',
    async (method) => {
      const response = respond(recording, method, '/incidents/1/resolve', '');
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: REFUSAL });
    },
  );

  test('answers an unrecorded read with 501 and logs it, never 401', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(respond(recording, 'GET', '/unknown', '').status).toBe(501);
    expect(log).toHaveBeenCalledWith('demo: no recorded response for GET /unknown');
    log.mockRestore();
  });

  test('returns a null body for a recorded 204', () => {
    expect(respond(recording, 'DELETE', '/me/session', '').body).toBeNull();
  });

  test('decodes binary recordings', async () => {
    const bytes = new Uint8Array(
      await respond(recording, 'GET', '/attachments/1', '').arrayBuffer(),
    );
    expect([...bytes]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('a socket closed before it connects never opens', async () => {
    const socket = new FakeWebSocket('ws://demo.test');
    const onopen = vi.fn();
    socket.onopen = onopen;
    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(onopen).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });

  test('rebase only touches quoted ISO timestamps', () => {
    expect(rebase('{"at":"2026-01-01T00:00:00Z","id":"2026-01-01"}', DAY)).toBe(
      '{"at":"2026-01-02T00:00:00.000Z","id":"2026-01-01"}',
    );
  });
});
