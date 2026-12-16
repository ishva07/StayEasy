import { describe, test, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import redisClient from '../config/redis';
import { acquireBookingHold, releaseBookingHold } from '../modules/booking/bookingHold';

const ROOM = 'room-test-1';
const date = (s: string) => new Date(s); 

beforeAll(async () => {
  await redisClient.connect(); 
});

beforeEach(async () => {
  await redisClient.flushdb(); 
});

afterAll(async () => {
  await redisClient.quit(); 
});

describe('acquireBookingHold', () => {
  test('holds a free room: creates one key per night with an expiry', async () => {
    const result = await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user1');

    expect(result.acquired).toBe(true);

    // 2 nights (Jan 10 and Jan 11), check-out day is not held
    const night1 = `hold:${ROOM}:2030-01-10`;
    const night2 = `hold:${ROOM}:2030-01-11`;
    expect(await redisClient.get(night1)).toBe(result.holdId);
    expect(await redisClient.get(night2)).toBe(result.holdId);
    expect(await redisClient.exists(`hold:${ROOM}:2030-01-12`)).toBe(0);

    const ttl = await redisClient.ttl(night1);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600);
  });

  test('second user cannot hold the same room and dates', async () => {
    const first = await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user1');
    const second = await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user2');

    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(false);
  });

  test('partial overlap is rejected and leaves no half-hold behind', async () => {
    // user1 holds nights Jan 10 and 11
    await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user1');

    // user2 wants nights Jan 9 and 10: Jan 9 is free but Jan 10 is taken
    const second = await acquireBookingHold(ROOM, date('2030-01-09'), date('2030-01-11'), 'user2');

    expect(second.acquired).toBe(false);
    // the rollback must have deleted the Jan 9 key that user2 grabbed first
    expect(await redisClient.exists(`hold:${ROOM}:2030-01-09`)).toBe(0);
  });

  test('back-to-back stays are both allowed (check-out day is not held)', async () => {
    const first = await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user1');
    const second = await acquireBookingHold(ROOM, date('2030-01-12'), date('2030-01-14'), 'user2');

    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(true);
  });

  test('10 parallel requests for the same room: exactly one wins', async () => {
    const attempts = Array.from({ length: 10 }, (_, i) =>
      acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), `user${i}`)
    );

    const results = await Promise.all(attempts); // all 10 start at the same time

    const winners = results.filter((r) => r.acquired);
    expect(winners).toHaveLength(1);

    // the keys in Redis belong to the winner
    const stored = await redisClient.get(`hold:${ROOM}:2030-01-10`);
    expect(stored).toBe(winners[0].holdId);
  });

  test('release frees the room so someone else can hold it', async () => {
    await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user1');
    await releaseBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'));

    const second = await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user2');
    expect(second.acquired).toBe(true);
  });

  test('hold expires on its own and the room becomes available again', async () => {
    await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user1');

    // Fast-forward: instead of waiting 10 minutes, shorten the TTL to 1 second
    await redisClient.expire(`hold:${ROOM}:2030-01-10`, 1);
    await redisClient.expire(`hold:${ROOM}:2030-01-11`, 1);
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const second = await acquireBookingHold(ROOM, date('2030-01-10'), date('2030-01-12'), 'user2');
    expect(second.acquired).toBe(true);
  });
});