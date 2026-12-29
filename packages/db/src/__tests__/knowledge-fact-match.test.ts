import { describe, expect, it } from 'vitest';
import { restatesFact } from '../knowledge-fact-match';

describe('restatesFact', () => {
  const existing = 'clsrv-v2-worker-01 has 4 cores and 8.2 GB memory';

  it('accepts a restatement and a statement the existing fact covers', () => {
    expect(restatesFact('CLSRV-V2-WORKER-01 has (4 cores).', 'clsrv-v2-worker-01: 4 CPUs')).toBe(
      true,
    );
    expect(restatesFact('clsrv-v2-worker-01 has 4 cores', existing)).toBe(true);
  });

  it('rejects a new identifier or another node', () => {
    expect(restatesFact(existing, 'clsrv-v2-worker-01 has 4 cores')).toBe(false);
    expect(restatesFact('clsrv-v2-worker-02 has 4 cores', existing)).toBe(false);
  });

  it('rejects a statement without identifiers', () => {
    expect(restatesFact('the node is busy', 'the node is busy')).toBe(false);
  });

  it('ignores the basis line', () => {
    expect(restatesFact('4 cores\nBasis: observed; source: run 9f1c2', '4 cores')).toBe(true);
    expect(restatesFact('9f1c2', 'none\nBasis: observed; source: run 9f1c2')).toBe(false);
  });
});
