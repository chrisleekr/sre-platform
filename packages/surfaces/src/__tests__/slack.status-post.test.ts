import { describe, expect, test } from 'vitest';

import { makeSlackPoster } from '../index';
import type { OutboundMessage } from '../index';

import { createFixture } from './slack.fixture';

const __fixture = createFixture();

const assessment = __fixture.msg({ kind: 'finding', content: 'Pool exhausted.' });
const link = 'https://app.example.com/w/incidents/i1';

async function send(msg: OutboundMessage) {
  const { fetch, calls } = __fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).update({ token: 'B', channel: 'C' }, '1.1', msg, link);
  return calls[0]!.body as { text: string; blocks?: Array<Record<string, unknown>> };
}

const resolved = __fixture.msg({
  author: 'system',
  kind: 'lifecycle',
  content: 'Incident resolved.',
  lifecycleFrom: 'open',
  lifecycleTo: 'resolved',
  lifecycleVersion: 3,
});

describe('status post with an assessment', () => {
  test('the opener renders just the assessment with one incident link and no blocks', async () => {
    const opening = { ...resolved, lifecycleFrom: null, lifecycleTo: 'open' };
    const body = await send({ ...opening, assessment });
    expect(body.text).toBe((await send(assessment)).text);
    expect(body.text.match(/Open incident/g)).toHaveLength(1);
    expect(body.blocks).toBeUndefined();
  });

  test('a transition renders status then assessment, keeps its buttons and expands', async () => {
    const body = await send({ ...resolved, assessment });
    expect(body.text).toBe(`ℹ️ Incident resolved.\n\n${(await send(assessment)).text}`);
    expect(body.text.match(/Open incident/g)).toHaveLength(1);
    expect(body.blocks![0]).toMatchObject({ type: 'section', expand: true });
    expect(JSON.stringify(body.blocks!.at(-1))).toContain('\\"expectedVersion\\":3');
  });

  test('a long reason is shortened so it leaves room for the assessment', async () => {
    const body = await send({ ...resolved, content: 'word '.repeat(400), assessment });
    expect(body.text.split('\n\n')[0]!.length).toBeLessThanOrEqual(310);
    expect(body.text).toContain('Pool exhausted.');
  });

  test('a transition without an assessment is unchanged', async () => {
    const body = await send(resolved);
    expect(body.text).toBe(`ℹ️ Incident resolved.\nIncident: <${link}|Open incident>`);
    expect(body.blocks![0]).toEqual({ type: 'section', text: { type: 'mrkdwn', text: body.text } });
  });
});
