import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { loadReplayCases, scoreReplay, type ReplayCase } from '../investigation-replay-cases';

const expected: ReplayCase['expected'] = {
  outcome: 'conclusive',
  causeKeywords: ['disk', 'full'],
};

function result(summary: string, hypothesis?: string) {
  return {
    outcome: 'conclusive' as const,
    summary,
    rankedHypotheses: hypothesis ? [{ hypothesis, confidence: 80, evidence: 'logs' }] : [],
  };
}

test('outcome match and mismatch are reported separately from the cause', () => {
  expect(scoreReplay(result('Disk full'), expected)).toEqual({
    outcomeMatch: true,
    causeMatch: true,
    reviewStatus: null,
  });
  expect(
    scoreReplay({ ...result('Disk full'), outcome: 'inconclusive' }, expected).outcomeMatch,
  ).toBe(false);
});

test('every keyword is required across hypothesis and summary, ignoring case', () => {
  expect(scoreReplay(result('The DISK stalled'), expected).causeMatch).toBe(false);
  expect(scoreReplay(result('Writes failed', 'Disk FULL on node'), expected).causeMatch).toBe(true);
  expect(scoreReplay(result('The volume is full', 'disk pressure'), expected).causeMatch).toBe(
    true,
  );
  expect(scoreReplay(result('Unknown'), expected).causeMatch).toBe(false);
});

test('only the leading hypothesis counts', () => {
  const ranked = [
    { hypothesis: 'disk full', confidence: 10, evidence: '', state: 'disproven' as const },
    { hypothesis: 'network partition', confidence: 80, evidence: '', state: 'leading' as const },
  ];
  expect(scoreReplay({ ...result('Outage'), rankedHypotheses: ranked }, expected).causeMatch).toBe(
    false,
  );
  // With nothing leading, a cause the investigation ruled out still earns no credit.
  expect(
    scoreReplay({ ...result('Unknown'), rankedHypotheses: ranked.slice(0, 1) }, expected)
      .causeMatch,
  ).toBe(false);
});

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'replay-cases-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const valid: ReplayCase = {
  name: 'disk',
  incident: {
    id: 'incident',
    tenantId: 'tenant',
    service: 'checkout',
    severity: 'high',
    fingerprint: 'print',
    alertSource: 'alertmanager',
  },
  alert: null,
  evidence: [],
  expected,
};

test('a valid file loads and other files are ignored', async () => {
  await writeFile(join(directory, 'disk.json'), JSON.stringify(valid));
  await writeFile(join(directory, 'notes.txt'), 'not a case');
  expect(await loadReplayCases(directory)).toEqual([valid]);
});

test('a schema miss or broken JSON names the file', async () => {
  await writeFile(
    join(directory, 'broken.json'),
    JSON.stringify({ ...valid, expected: { ...expected, causeKeywords: [] } }),
  );
  await expect(loadReplayCases(directory)).rejects.toThrow('broken.json');
  await writeFile(join(directory, 'broken.json'), '{');
  await expect(loadReplayCases(directory)).rejects.toThrow('broken.json');
});

test('a missing directory holds no cases', async () => {
  expect(await loadReplayCases(join(directory, 'absent'))).toEqual([]);
});
