import { describe, expect, it } from 'vitest';
import { isQuotaFailureMessage, splitApiKeys } from './apiKeys.ts';

describe('splitApiKeys', () => {
  it('trims comma-separated keys, preserves order, and drops empty items', () => {
    expect(splitApiKeys(' first-key , , second-key,,third-key ')).toEqual([
      'first-key',
      'second-key',
      'third-key',
    ]);
    expect(splitApiKeys(', ,')).toEqual([]);
    expect(splitApiKeys(undefined)).toEqual([]);
  });
});

describe('isQuotaFailureMessage', () => {
  it('recognizes an exceeded credits limit in either word order', () => {
    expect(
      isQuotaFailureMessage(
        'You have exceeded your credits limit. Please top up to keep using Exa at dashboard.exa.ai',
      ),
    ).toBe(true);
    expect(isQuotaFailureMessage('credit limit exceeded')).toBe(true);
  });

  it('leaves unrelated limits alone', () => {
    expect(isQuotaFailureMessage('query exceeded the length limit')).toBe(false);
    expect(isQuotaFailureMessage('rate limit exceeded')).toBe(false);
  });
});
