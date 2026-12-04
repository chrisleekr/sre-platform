import { describe, expect, test } from 'vitest';
import { findLeaks } from '../leaks';

describe('published demo leak scan', () => {
  test('passes synthetic data on reserved domains', () => {
    expect(findLeaks('{"email":"dev@example.test","owner":"ops@example.com"}', {})).toEqual([]);
  });

  test('names, never prints, secrets the run created', () => {
    expect(findLeaks('{"token":"run-secret"}', { 'session token': 'run-secret' })).toEqual([
      'session token',
    ]);
  });

  test.each([
    ['Slack token', 'xoxb-123-abc'],
    ['GitLab token', 'glpat-abcdefghijklmnop'],
    ['provider API key', 'sk-abcdefghijklmnopqrst'],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----'],
  ])('flags a %s', (name, value) => {
    expect(findLeaks(`{"v":"${value}"}`, {})).toEqual([name]);
  });

  test('flags an email on a real domain', () => {
    expect(findLeaks('{"email":"someone@gmail.com"}', {})).toEqual(['email on gmail.com']);
  });
});
