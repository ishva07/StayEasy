import { describe, test, expect } from 'vitest';

describe('test environment', () => {
  test('uses the sandbox database', () => {
    expect(process.env.DATABASE_URL).toContain('5435');
    expect(process.env.DATABASE_URL).toContain('stayeasy_test');
  });

  test('uses the sandbox redis', () => {
    expect(process.env.REDIS_PORT).toBe('6380');
  });

  test('rate limiter is disabled for tests', () => {
    expect(process.env.DISABLE_GLOBAL_LIMITER).toBe('true');
  });
});