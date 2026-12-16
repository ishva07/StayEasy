import { describe, test, expect, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import app from '../app';
import prisma from '../config/db';

const SECRET = process.env.RAZORPAY_WEBHOOK_SECRET!;

// Same math Razorpay does: HMAC-SHA256 of the exact body, using the shared secret
const sign = (body: string) =>
  crypto.createHmac('sha256', SECRET).update(body).digest('hex');

// An event type your code doesn't handle, so it only records the event id
const BODY = JSON.stringify({ event: 'payment.authorized', payload: {} });

function sendWebhook(body: string, opts: { signature?: string; eventId?: string } = {}) {
  let req = request(app)
    .post('/api/v1/payments/webhook')
    .set('Content-Type', 'application/json');
  if (opts.signature) req = req.set('x-razorpay-signature', opts.signature);
  if (opts.eventId) req = req.set('x-razorpay-event-id', opts.eventId);
  return req.send(body); // a string, so the exact bytes we signed are the bytes sent
}

beforeEach(async () => {
  await prisma.webhookEvent.deleteMany(); // clean slate (sandbox DB only, thanks to the guard)
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('POST /api/v1/payments/webhook', () => {
  test('rejects a request with no signature', async () => {
    const res = await sendWebhook(BODY, { eventId: 'evt_1' });

    expect(res.status).toBe(400);
    expect(await prisma.webhookEvent.count()).toBe(0);
  });

  test('rejects a body that was changed after signing', async () => {
    const signature = sign(BODY);
    const tampered = BODY.replace('authorized', 'captured');

    const res = await sendWebhook(tampered, { signature, eventId: 'evt_1' });

    expect(res.status).toBe(400);
    expect(await prisma.webhookEvent.count()).toBe(0);
  });

  test('rejects a request with no event id', async () => {
    const res = await sendWebhook(BODY, { signature: sign(BODY) });

    expect(res.status).toBe(400);
    expect(await prisma.webhookEvent.count()).toBe(0);
  });

  test('accepts a valid request and records the event', async () => {
    const res = await sendWebhook(BODY, { signature: sign(BODY), eventId: 'evt_1' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });

    const saved = await prisma.webhookEvent.findUnique({ where: { eventId: 'evt_1' } });
    expect(saved).not.toBeNull();
    expect(saved!.eventType).toBe('payment.authorized');
  });

  test('same event delivered twice is processed only once', async () => {
    const opts = { signature: sign(BODY), eventId: 'evt_1' };

    const first = await sendWebhook(BODY, opts);
    const second = await sendWebhook(BODY, opts);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200); // Razorpay must get 200, or it keeps retrying
    expect(await prisma.webhookEvent.count()).toBe(1); // but only one row exists
  });
});