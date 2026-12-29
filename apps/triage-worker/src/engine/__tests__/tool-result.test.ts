import { describe, expect, test } from 'vitest';
import { encodeForModel } from '../toon';
import { cutForModel, renderModelToolResult, toolResultMaxChars } from '../tool-result';

describe('renderModelToolResult', () => {
  test('keeps complete data unchanged when it fits', () => {
    const result = renderModelToolResult(
      'metrics',
      {
        available: true,
        evidenceId: '11111111-1111-4111-8111-111111111111',
        data: { value: 42 },
      },
      6_000,
    );
    expect(result.content).toContain('value: 42');
    expect(result.receipt.outcome).toBe('complete');
  });

  test('marks an oversized result as partial instead of silently cutting it', () => {
    const result = renderModelToolResult(
      'logs',
      {
        available: true,
        evidenceId: '11111111-1111-4111-8111-111111111111',
        data: { lines: 'x'.repeat(10_000) },
      },
      600,
    );
    expect(result.content.length).toBeLessThanOrEqual(600);
    expect(result.content).toContain('completeness: truncated');
    expect(result.content).toContain('narrow the query');
    expect(result.receipt.outcome).toBe('partial');
  });

  test('C7 reports the TRUE encoded total on a truncated result, not the emitted length', () => {
    // The model narrows its query off this number, so it must describe the whole payload it did not
    // receive. Measuring it in the same encoding the seam emits keeps that honest.
    const evidenceId = '11111111-1111-4111-8111-111111111111';
    const data = { rows: Array.from({ length: 200 }, (_, i) => ({ i, level: 'error', msg: 'x' })) };
    const result = renderModelToolResult('logs', { available: true, evidenceId, data }, 600);

    expect(result.receipt.outcome).toBe('partial');
    const expected = encodeForModel({ evidenceId, data }).length;
    expect(result.content).toContain(`totalCharacters: ${expected}`);
  });

  test('records a safe unavailable receipt without exposing an error', () => {
    const result = renderModelToolResult(
      'logs',
      {
        available: false,
        reason: 'error',
        evidenceId: '11111111-1111-4111-8111-111111111111',
      },
      600,
    );
    expect(result.content).toBe(
      'error: tool failed; evidenceId: 11111111-1111-4111-8111-111111111111',
    );
    expect(result.receipt.outcome).toBe('unavailable');
  });

  test.each([
    ['permission_denied', 'Do not repeat this call unchanged; record a missing_capability unknown'],
    [
      'not_found',
      'check the name and type, or record its absence under that name and type as evidence. Do not repeat this call unchanged',
    ],
    ['target_not_allowed', 'Do not repeat this call unchanged'],
    ['invalid_request', 'correct the arguments or query and call again'],
    ['timeout', 'retry later or use another check'],
    ['rate_limited', 'retry later or use another check'],
    ['unreachable', 'retry later or use another check'],
    ['provider_error', 'retry later or use another check'],
  ] as const)('names a %s failure and how to proceed', (failure, guidance) => {
    const result = renderModelToolResult(
      'k8s',
      {
        available: false,
        reason: 'error',
        failure,
        evidenceId: '11111111-1111-4111-8111-111111111111',
      },
      600,
    );
    expect(result.content).toMatch(
      new RegExp(`^error: ${failure}\\. .*; evidenceId: 11111111-1111-4111-8111-111111111111$`),
    );
    expect(result.content).toContain(guidance);
    // The renderer appends "; evidenceId:", so guidance carries no closing period of its own.
    expect(result.content).not.toContain('.;');
    // An absent target is not a missing tool.
    if (failure === 'not_found') expect(result.content).not.toContain('missing_capability');
    expect(result).toMatchObject({ isError: true, receipt: { outcome: 'unavailable' } });
  });

  test('shows why a request was refused beside its class', () => {
    const result = renderModelToolResult(
      'prometheus_query',
      {
        available: false,
        reason: 'error',
        failure: 'invalid_request',
        detail: 'vector cannot contain metrics with the same labelset',
        evidenceId: '11111111-1111-4111-8111-111111111111',
      },
      600,
    );
    expect(result.content).toMatch(
      /^error: invalid_request \(vector cannot contain metrics with the same labelset\)\. The source refused/,
    );
    expect(result).toMatchObject({ isError: true, receipt: { outcome: 'unavailable' } });
  });
});

describe('what a cut result keeps', () => {
  const evidenceId = '11111111-1111-4111-8111-111111111111';
  const render = (tool: string, data: unknown) =>
    renderModelToolResult(tool, { available: true, evidenceId, data }, 6_000);
  const log = Array.from({ length: 2_000 }, (_, i) => `line ${i} "quoted"`).join('\n');

  test.each([
    ['kubernetes_abc_get_pod_logs', { log }],
    ['argocd_abc_get_application_logs', { log }],
    ['gitlab_abc_get_job_trace', { text: log, truncated: true }],
    ['github_abc_get_job_logs', log],
  ])('%s keeps the newest lines', (tool, data) => {
    const { content, receipt } = render(tool, data);
    expect(receipt.outcome).toBe('partial');
    expect(content.length).toBeLessThanOrEqual(6_000);
    expect(content.length).toBeGreaterThan(5_900);
    expect(content).toContain('line 1999');
    expect(content).not.toContain('line 0 ');
    expect(content).toMatch(/\[\d+ characters cut\]/);
  });

  test('search_runbooks shows every hit, and short ones whole', () => {
    const hit = (title: string, size: number) => ({
      title,
      content: `${title} ${'x'.repeat(size)}`,
    });
    const { content } = render('search_runbooks', [
      hit('A', 80_000),
      hit('B', 300),
      hit('C', 9_000),
    ]);
    expect(content.length).toBeLessThanOrEqual(6_000);
    expect(content).toContain(`B ${'x'.repeat(300)}`);
    for (const title of ['A', 'C']) expect(content).toContain(`${title} ${'x'.repeat(2_000)}`);
  });

  test('a cut through an emoji never fails the result', () => {
    // Many lengths, because a single one can miss the middle of a pair by luck.
    for (let extra = 0; extra < 40; extra++) {
      const text = `${'🚀'.repeat(4_000)}${'x'.repeat(extra)}`;
      for (const { content, receipt } of [
        render('kubernetes_abc_get_pod_logs', { log: text }),
        render('search_runbooks', [
          { title: 'A', content: `${'x'.repeat(extra)}${text}` },
          { title: 'B', content: text },
        ]),
      ]) {
        expect(receipt.outcome).toBe('partial');
        expect(content.length).toBeLessThanOrEqual(6_000);
        expect(content).toContain('🚀');
      }
    }
  });

  test('text that arrives with half an emoji is still shown', () => {
    const { content } = render('github_abc_get_job_logs', { body: '\uDE80 deployed 🚀' });
    expect(content).toContain('\uFFFD deployed 🚀');
  });

  test('other results, and hits too many to share the space, keep the start', () => {
    const rows = Array.from({ length: 2_000 }, (_, i) => ({ title: `row-${i}`, content: 'c' }));
    for (const tool of ['list_resources', 'search_runbooks'])
      expect(cutForModel(tool, rows, 600)).toBe(encodeForModel(rows).slice(0, 600));
  });
});

describe('the tool-result cap has one owner', () => {
  test('both engine runtimes read the cap from this module, not their own constant', async () => {
    // A source scan, not a value comparison: two independently defined constants that happen to
    // agree would pass any assertion on the number. What must hold is that neither runtime can
    // define its own, since a divergence would change what one engine shows the model and not the
    // other, silently.
    const { readFile } = await import('node:fs/promises');
    const sources = ['../loop.ts', '../agent-sdk/tools.ts'];
    for (const relative of sources) {
      const source = await readFile(new URL(relative, import.meta.url), 'utf8');
      // The NAMED import, not just the module path: both runtimes already imported
      // renderModelToolResult from here before the cap moved, so a path-only match was true of the
      // very code this guards against and could never fail for it.
      expect(source).toMatch(
        /import\s*\{[^}]*\btoolResultMaxChars\b[^}]*\}\s*from\s*'\.{1,2}\/tool-result'/,
      );
      expect(source).toMatch(/\btoolResultMaxChars\(\)/);
      // Any identifier CONTAINING the stem. `\b` is wrong here: `_` is a word character, so there
      // is no boundary inside DEFAULT_TOOL_RESULT_MAX and a boundary-anchored pattern silently
      // misses the loop.ts spelling, which is one of the two duplicates this exists to catch.
      expect(source).not.toMatch(/\w*TOOL_RESULT_MAX\w*\s*=[^=]/);
      expect(source).not.toMatch(/process\.env\.TOOL_RESULT_MAX_CHARS/);
    }
  });

  test('a non-numeric or non-positive override falls back instead of yielding NaN', () => {
    const original = process.env.TOOL_RESULT_MAX_CHARS;
    try {
      // NaN would make `encoded.length <= max` false for every payload, sending complete results
      // down the truncation branch. Zero and a negative would truncate everything to nothing.
      for (const value of ['not-a-number', '0', '-1', '']) {
        process.env.TOOL_RESULT_MAX_CHARS = value;
        expect(toolResultMaxChars()).toBe(6000);
      }
      process.env.TOOL_RESULT_MAX_CHARS = '12000';
      expect(toolResultMaxChars()).toBe(12000);
    } finally {
      if (original === undefined) delete process.env.TOOL_RESULT_MAX_CHARS;
      else process.env.TOOL_RESULT_MAX_CHARS = original;
    }
  });
});
