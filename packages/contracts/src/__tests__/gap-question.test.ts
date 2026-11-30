import { expect, test } from 'vitest';
import { gapQuestion } from '../investigation';

test.each([
  ['Did etcd slow down? Run the fsync query for 14:30-15:55Z.', 'Did etcd slow down?'],
  ['Is the cause DNS? Or TLS? Check the handshake logs.', 'Is the cause DNS? Or TLS?'],
  [
    'Did it follow a deploy (rollout? restart?)? Check changes.',
    'Did it follow a deploy (rollout? restart?)?',
  ],
  [
    'Does https://g.example/d?id=7 show it? Re-run the check.',
    'Does https://g.example/d?id=7 show it?',
  ],
  ['Is it still failing? run kubectl get pods', 'Is it still failing? run kubectl get pods'],
  ['Container logs for checkout-api.', 'Container logs for checkout-api.'],
])('%s shows %s', (gap, shown) => {
  expect(gapQuestion(gap)).toBe(shown);
});
