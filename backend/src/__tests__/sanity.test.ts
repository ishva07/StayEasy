import { describe, test, expect } from 'vitest';

describe('sanity check', () => {
  test('1 + 1 equals 2', () => {
    expect(1 + 1).toBe(2);
  });

  test('strings can be compared', () => {
    expect('StayEasy'.toLowerCase()).toBe('stayeasy');
  });
});