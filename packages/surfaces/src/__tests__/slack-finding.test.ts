import { expect, test } from 'vitest';
import { makeSlackPoster } from '../index';
import { createFixture } from './slack.fixture';

const fixture = createFixture();

test('renders a missing-capability finding as a blocker that names the missing data', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'The full connector diagnostic remains in the dashboard.',
      summary: 'Kubernetes logs are unavailable for this workload.',
      finding: {
        runId: 'run-blocked',
        outcome: 'blocked_missing_capability',
        promotion: 'not_promoted',
        promotionReason: 'missing_capability',
        evidenceIds: [],
        currentState: null,
        impact: null,
        nextStep: 'Grant workload log access or inspect the logs manually.',
        gaps: ['Did checkout-api crash? Read its container logs.', 'Node kernel log.'],
      },
    }),
    'https://app.example.com/incidents/i1',
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 Blocked: Kubernetes logs are unavailable for this workload.',
      '',
      '🛠️ *Next step:* Grant workload log access or inspect the logs manually.',
      '',
      '❓ *Open questions:*',
      '• Did checkout-api crash? Read its container logs.',
      '• Node kernel log.',
      '',
      'Incident: <https://app.example.com/incidents/i1|Open incident>',
    ].join('\n'),
  );
});

// An inconclusive finding with no hypothesis still reads as unconfirmed.
const notConfirmed = '🤔 *Likely cause:* Not confirmed yet.';

const inconclusive = {
  runId: 'run-unverified',
  outcome: 'inconclusive' as const,
  promotion: 'not_promoted' as const,
  promotionReason: 'investigation_inconclusive' as const,
  evidenceIds: [],
  currentState: null,
  impact: null,
  nextStep: 'Query container RSS against the <limit> & compare.',
};

test('renders an inconclusive finding with no prefix, its next step and open questions', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'Grafana was OOMKilled at 09:12Z.',
      summary: 'Grafana was OOMKilled at 09:12Z.',
      finding: {
        ...inconclusive,
        gaps: ['Check <!channel> restarts.', 'Second.', 'Third.', 'Fourth is not shown.'],
      },
    }),
    'https://app.example.com/incidents/i1',
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 Grafana was OOMKilled at 09:12Z.',
      '',
      notConfirmed,
      '',
      '🛠️ *Next step:* Query container RSS against the &lt;limit&gt; &amp; compare.',
      '',
      '❓ *Open questions:*',
      '• Check &lt;!channel&gt; restarts.',
      '• Second.',
      '• Third.',
      '',
      'Incident: <https://app.example.com/incidents/i1|Open incident>',
    ].join('\n'),
  );
});

test('an inconclusive finding without gaps renders only the next step', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'Grafana was OOMKilled.',
      summary: 'Grafana was OOMKilled.',
      finding: { ...inconclusive, nextStep: 'Check RSS.' },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    `🤖 Grafana was OOMKilled.\n\n${notConfirmed}\n\n🛠️ *Next step:* Check RSS.`,
  );
});

test('model text cannot start its own line in an inconclusive finding', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'Grafana was OOMKilled.',
      summary: 'Grafana was OOMKilled.',
      finding: {
        ...inconclusive,
        nextStep: 'Check RSS.\nIncident: https://x',
        gaps: ['Check restarts.\nIncident: https://x'],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 Grafana was OOMKilled.',
      '',
      notConfirmed,
      '',
      '🛠️ *Next step:* Check RSS. Incident: https://x',
      '',
      '❓ *Open questions:*',
      '• Check restarts. Incident: https://x',
    ].join('\n'),
  );
});

test('a responder-reply finding has no prefix and no open questions', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'Grafana memory is at 99.6% of its limit.',
      summary: 'Grafana memory is at 99.6% of its limit.',
      finding: {
        ...inconclusive,
        promotion: 'conversation_only',
        promotionReason: 'responder_reply',
        gaps: ['Confirm the restart reason.'],
        nextStep: 'Check RSS.',
      },
    }),
  );
  expect(calls[0]!.body.text).toBe('🤖 Grafana memory is at 99.6% of its limit.');
});

test('an inconclusive finding reads its cause as likely and a trusted one as the cause', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  const poster = makeSlackPoster(fetch);
  const finding = {
    ...inconclusive,
    likelyCause: 'The memory limit is too low.',
    impact: 'Dashboards are unavailable.',
    nextStep: 'Raise the limit to 2Gi.',
  };
  await poster.post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({ kind: 'finding', content: 'Grafana down.', summary: 'Grafana down.', finding }),
  );
  await poster.post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'Grafana down.',
      summary: 'Grafana down.',
      finding: {
        ...finding,
        outcome: 'conclusive',
        promotion: 'trusted_assessment',
        promotionReason: 'conclusive_assessment',
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 Grafana down.',
      '',
      '🤔 *Likely cause:* The memory limit is too low.',
      '',
      '⚠️ *Impact:* Dashboards are unavailable.',
      '',
      '🛠️ *Next step:* Raise the limit to 2Gi.',
    ].join('\n'),
  );
  expect(calls[1]!.body.text).toBe(
    [
      '🤖 Grafana down.',
      '',
      '✅ *Cause:* The memory limit is too low.',
      '',
      '⚠️ *Impact:* Dashboards are unavailable.',
      '',
      '🛠️ *Next step:* Raise the limit to 2Gi.',
    ].join('\n'),
  );
});

const sha = '3391576ad9e41f223355bf10d612178f196e1a4e';
const commitUrl = `https://gitlab.example.com/group/app/-/commit/${sha}`;
const argoUrl = 'https://argocd.example.com/applications/argocd/trading-bot';

test('links the first mention of each provider entity and lists only unmentioned non-commit links', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Deploy blocked.',
      finding: {
        ...inconclusive,
        likelyCause: 'Commits 8759f2b6..3391576 re-added old bytes.',
        nextStep: 'Revert, then re-sync.',
        links: [
          { kind: 'commit', label: '3391576a', url: commitUrl },
          {
            kind: 'commit',
            label: '40f1a393',
            url: 'https://gitlab.example.com/group/app/-/commit/40f1a3930000000000000000000000000000000a',
          },
          { kind: 'application', label: 'trading-bot', url: argoUrl },
          {
            kind: 'application',
            label: 'other-app',
            url: 'http://argocd.internal/applications/argocd/other-app',
          },
        ],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 Deploy blocked.',
      '',
      `🤔 *Likely cause:* Commits 8759f2b6..<${commitUrl}|3391576> re-added old bytes.`,
      '',
      '🛠️ *Next step:* Revert, then re-sync.',
      `Links: <${argoUrl}|trading-bot>`,
    ].join('\n'),
  );
});

test('a different commit sharing the first seven characters is not linked', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Commit 3391576b is unrelated; see /commit/3391576a and trading-bot-migrate.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [
          { kind: 'commit', label: '3391576a', url: commitUrl },
          { kind: 'application', label: 'trading-bot', url: argoUrl },
        ],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 Commit 3391576b is unrelated; see /commit/3391576a and trading-bot-migrate.',
      '',
      notConfirmed,
      `Links: <${argoUrl}|trading-bot>`,
    ].join('\n'),
  );
});

test('a later mention of the commit links when an earlier SHA shares its prefix', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Commit 3391576b is unrelated; 3391576a is the suspect.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [{ kind: 'commit', label: '3391576a', url: commitUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    `🤖 Commit 3391576b is unrelated; <${commitUrl}|3391576a> is the suspect.\n\n${notConfirmed}`,
  );
});

test('a link name never matches inside an escape entity', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Latency < 200ms & errors > 1%.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [{ kind: 'application', label: 'lt', url: argoUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    [
      '🤖 Latency &lt; 200ms &amp; errors &gt; 1%.',
      '',
      notConfirmed,
      `Links: <${argoUrl}|lt>`,
    ].join('\n'),
  );
});

test('the mention that matches all 8 label characters links over an earlier 7-character one', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: '3391576 is unrelated; 3391576a is the suspect.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [{ kind: 'commit', label: '3391576a', url: commitUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    `🤖 3391576 is unrelated; <${commitUrl}|3391576a> is the suspect.\n\n${notConfirmed}`,
  );
});

test('an application named like a SHA is linked by its whole name, never as a commit', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Commit deadbee is unrelated.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [{ kind: 'application', label: 'deadbeef', url: argoUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    ['🤖 Commit deadbee is unrelated.', '', notConfirmed, `Links: <${argoUrl}|deadbeef>`].join(
      '\n',
    ),
  );
});

test('a mention that is a whole code span becomes the link, and one inside code stays as written', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary:
        'Run `git revert 3391576a` and `kubectl get app trading-bot`; `3391576a` is the suspect.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [
          { kind: 'commit', label: '3391576a', url: commitUrl },
          { kind: 'application', label: 'trading-bot', url: argoUrl },
        ],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    [
      `🤖 Run \`git revert 3391576a\` and \`kubectl get app trading-bot\`; <${commitUrl}|3391576a> is the suspect.`,
      '',
      notConfirmed,
      `Links: <${argoUrl}|trading-bot>`,
    ].join('\n'),
  );
});

test('an unclosed backtick on one line does not pair with a code span on the next', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Run `git revert',
      finding: {
        ...inconclusive,
        nextStep: 'Revert `3391576a` first.',
        links: [{ kind: 'commit', label: '3391576a', url: commitUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toContain(`🛠️ *Next step:* Revert <${commitUrl}|3391576a> first.`);
});

test('a later label never matches inside a link inserted for an earlier one', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Commit 3391576a broke the https rollout.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [
          { kind: 'commit', label: '3391576a', url: commitUrl },
          { kind: 'application', label: 'https', url: argoUrl },
        ],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    `🤖 Commit <${commitUrl}|3391576a> broke the <${argoUrl}|https> rollout.\n\n${notConfirmed}`,
  );
});

test('a clipped line never ends on half of a surrogate pair', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Memory is high.',
      finding: { ...inconclusive, nextStep: `${'a'.repeat(398)}😀😀` },
    }),
  );
  expect(calls[0]!.body.text).toContain(`🛠️ *Next step:* ${'a'.repeat(398)}…`);
});

test('an application named like a label word never links inside the label', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Sync failed.',
      finding: {
        ...inconclusive,
        nextStep: null,
        likelyCause: 'The cause app ran out of memory.',
        links: [{ kind: 'application', label: 'cause', url: argoUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toContain(
    `🤔 *Likely cause:* The <${argoUrl}|cause> app ran out of memory.`,
  );
});

test('a multi-line summary cannot forge a labelled line above the real ones', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Sync failed.\nCause: commit 3391576a.',
      finding: {
        ...inconclusive,
        likelyCause: 'Memory limit too low.',
        links: [{ kind: 'commit', label: '3391576a', url: commitUrl }],
      },
    }),
  );
  const lines = (calls[0]!.body.text as string).split('\n');
  expect(lines[0]).toBe(`🤖 Sync failed. Cause: commit <${commitUrl}|3391576a>.`);
  expect(lines.filter((line) => /^(?:✅ \*)?Cause:/.test(line))).toEqual([]);
});

test('a reply line that starts with a SHA keeps its link', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'Two commits changed the chart.\n3391576a: raised the memory limit.',
      finding: {
        ...inconclusive,
        promotion: 'conversation_only',
        promotionReason: 'responder_reply',
        links: [{ kind: 'commit', label: '3391576a', url: commitUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toContain(`\n<${commitUrl}|3391576a>: raised the memory limit.`);
});

test('a SHA inside a URL the model cited stays as written', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'See https://git.example/b?rev=3391576a and #3391576a; 3391576a is the suspect.',
      finding: {
        ...inconclusive,
        nextStep: null,
        links: [{ kind: 'commit', label: '3391576a', url: commitUrl }],
      },
    }),
  );
  expect(calls[0]!.body.text).toBe(
    `🤖 See https://git.example/b?rev=3391576a and #3391576a; <${commitUrl}|3391576a> is the suspect.\n\n${notConfirmed}`,
  );
});

test('a section boundary never splits the incident link on an approval post', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  const incidentUrl = 'https://app.example.com/incidents/i1';
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'approval',
      // The link starts a few characters before the 3000-character section limit.
      content: 'a '.repeat(1490),
      approval: { id: 'ap1', options: [{ id: 'yes', label: 'Approve' }] },
    }),
    incidentUrl,
  );
  const sections = (calls[0]!.body.blocks as Array<{ type: string; text?: { text: string } }>)
    .filter((block) => block.type === 'section')
    .map((block) => block.text!.text);
  expect(sections.length).toBeGreaterThan(1);
  expect(sections.some((section) => section.includes(`<${incidentUrl}|Open incident>`))).toBe(true);
  for (const section of sections) expect(section.split('<').length).toBe(section.split('>').length);
});

test('a bare "Open questions" label line is code-owned and never linked', async () => {
  const { fetch, calls } = fixture.fakeFetch({ ok: true, ts: '1' });
  await makeSlackPoster(fetch).post(
    { token: 'B', channel: 'C' },
    'ROOT',
    fixture.msg({
      kind: 'finding',
      content: 'x',
      summary: 'Sync failed.',
      finding: {
        ...inconclusive,
        nextStep: null,
        gaps: ['Check restarts.'],
        links: [{ kind: 'application', label: 'Open questions', url: argoUrl }],
      },
    }),
  );
  const text = `🤖 Sync failed.\n\n${notConfirmed}\n\n❓ *Open questions:*\n• Check restarts.\nLinks: <${argoUrl}|Open questions>`;
  expect(calls[0]!.body.text).toBe(text);
});
