import {
  describe,
  test,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
} from "vitest";
import request from "supertest";
import crypto from "crypto";

// --- Mocks: replace the outside world with fakes ---
vi.mock("../modules/payments/razorpayRefund", () => ({
  issueRefund: vi.fn(),
}));
vi.mock("../utils/mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/mail")>()),
  sendEmail: vi.fn(),
}));

import app from "../app";
import prisma from "../config/db";
import redisClient from "../config/redis";
import { acquireBookingHold } from "../modules/booking/bookingHold";
import { issueRefund } from "../modules/payments/razorpayRefund";
import { sendEmail } from "../utils/mail";
import { createTestRoom, cleanDb } from "./helpers/factories";

const SECRET = process.env.RAZORPAY_WEBHOOK_SECRET!;
const sign = (body: string) =>
  crypto.createHmac("sha256", SECRET).update(body).digest("hex");

function sendWebhook(body: string, eventId: string) {
  return request(app)
    .post("/api/v1/payments/webhook")
    .set("Content-Type", "application/json")
    .set("x-razorpay-signature", sign(body))
    .set("x-razorpay-event-id", eventId)
    .send(body);
}

const CHECK_IN = new Date("2030-01-10T00:00:00.000Z");
const CHECK_OUT = new Date("2030-01-12T00:00:00.000Z");

beforeAll(async () => {
  await redisClient.connect();
});

beforeEach(async () => {
  await cleanDb();
  await redisClient.flushdb();
  vi.clearAllMocks();
  vi.mocked(issueRefund).mockResolvedValue({ id: "rfnd_fake" } as any);
  vi.mocked(sendEmail).mockResolvedValue(undefined as any);
});

afterAll(async () => {
  await prisma.$disconnect();
  await redisClient.quit();
});

describe("payment.captured webhook", () => {
  test("valid payment creates a CONFIRMED booking and releases the hold", async () => {
    // Arrange: a room that costs 1500/night, 2 nights = 3000
    const { user, room } = await createTestRoom(1500);
    const hold = await acquireBookingHold(
      room.id,
      CHECK_IN,
      CHECK_OUT,
      user.id,
    );
    await prisma.payment.create({
      data: {
        holdId: hold.holdId,
        userId: user.id,
        razorpayOrderId: "order_test_1",
        amount: 3000,
        status: "CREATED",
      },
    });

    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_test_1",
            order_id: "order_test_1",
            amount: 300000, // paise: 3000 rupees * 100
            notes: {
              roomId: room.id,
              userId: user.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: "2",
            },
          },
        },
      },
    });

    // Act: Razorpay "calls" our webhook
    const res = await sendWebhook(body, "evt_capture_1");

    // Assert
    expect(res.status).toBe(200);

    const booking = await prisma.booking.findFirst({
      where: { roomId: room.id },
    });
    expect(booking).not.toBeNull();
    expect(booking!.status).toBe("CONFIRMED");
    expect(booking!.userId).toBe(user.id);
    expect(Number(booking!.totalPrice)).toBe(3000);

    const payment = await prisma.payment.findUnique({
      where: { razorpayOrderId: "order_test_1" },
    });
    expect(payment!.status).toBe("PAID");
    expect(payment!.bookingId).toBe(booking!.id);
    expect(payment!.razorpayPaymentId).toBe("pay_test_1");

    // the Redis hold was released
    expect(await redisClient.exists(`hold:${room.id}:2030-01-10`)).toBe(0);
    expect(await redisClient.exists(`hold:${room.id}:2030-01-11`)).toBe(0);

    // no refund, and a confirmation email was requested
    expect(issueRefund).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  test("amount mismatch: no booking is created and the payment is refunded", async () => {
    // Arrange: same as the happy path. Customer was asked to pay 3000.
    const { user, room } = await createTestRoom(1500);
    const hold = await acquireBookingHold(
      room.id,
      CHECK_IN,
      CHECK_OUT,
      user.id,
    );
    await prisma.payment.create({
      data: {
        holdId: hold.holdId,
        userId: user.id,
        razorpayOrderId: "order_test_1",
        amount: 3000,
        status: "CREATED",
      },
    });

    // The ONLY change: Razorpay says 2500 was captured (250000 paise)
    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_test_1",
            order_id: "order_test_1",
            amount: 250000,
            notes: {
              roomId: room.id,
              userId: user.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: "2",
            },
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, "evt_mismatch_1");

    // Assert
    expect(res.status).toBe(200);

    // 1. the customer did NOT get a room
    expect(await prisma.booking.count()).toBe(0);

    // 2. the payment is marked for refund, with a reason
    const payment = await prisma.payment.findUnique({
      where: { razorpayOrderId: "order_test_1" },
    });
    expect(payment!.status).toBe("PAID");
    expect(payment!.bookingId).toBeNull();
    expect(payment!.refundStatus).toBe("PROCESSING");
    expect(payment!.razorpayRefundId).toBe("rfnd_fake");
    expect(payment!.orphanReason).toContain("did not match");

    // 3. a refund of 2500 rupees was requested for that payment
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith("pay_test_1", 2500);

    // 4. exactly one email, and it is the refund one, not "Booking Confirmed"
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      user.email,
      "Payment Refund Initiated — StayEasy",
      expect.anything(),
    );
  });

  test("Detail mismatch: no booking is created and the payment is refunded", async () => {
    // Arrange: same as the happy path. Customer was asked to pay 3000.
    const { user, room } = await createTestRoom(1500);
    const { user: stranger } = await createTestRoom(1500);
    const hold = await acquireBookingHold(
      room.id,
      CHECK_IN,
      CHECK_OUT,
      user.id,
    );
    await prisma.payment.create({
      data: {
        holdId: hold.holdId,
        userId: user.id,
        razorpayOrderId: "order_test_1",
        amount: 3000,
        status: "CREATED",
      },
    });

    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_test_1",
            order_id: "order_test_1",
            amount: 300000,
            notes: {
              roomId: room.id,
              userId: stranger.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: "2",
            },
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, "evt_details_1");

    // Assert
    expect(res.status).toBe(200);

    // 1. the customer did NOT get a room
    expect(await prisma.booking.count()).toBe(0);

    // 2. the payment is marked for refund, with a reason
    const payment = await prisma.payment.findUnique({
      where: { razorpayOrderId: "order_test_1" },
    });
    expect(payment!.status).toBe("PAID");
    expect(payment!.bookingId).toBeNull();
    expect(payment!.refundStatus).toBe("PROCESSING");
    expect(payment!.razorpayRefundId).toBe("rfnd_fake");
    expect(payment!.orphanReason).toContain("did not match");

    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith("pay_test_1", 3000);

    // 4. exactly one email, and it is the refund one, not "Booking Confirmed"
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      user.email,
      "Payment Refund Initiated — StayEasy",
      expect.anything(),
    );
  });

  test("holdId mismatch: no booking is created and the payment is refunded", async () => {
    // Arrange: same as the happy path. Customer was asked to pay 3000.
    const { user, room } = await createTestRoom(1500);
    const hold = await acquireBookingHold(
      room.id,
      CHECK_IN,
      CHECK_OUT,
      user.id,
    );
    await prisma.payment.create({
      data: {
        holdId: hold.holdId,
        userId: user.id,
        razorpayOrderId: "order_test_1",
        amount: 3000,
        status: "CREATED",
      },
    });

    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_test_1",
            order_id: "order_test_1",
            amount: 300000,
            notes: {
              roomId: room.id,
              userId: user.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: "some-other-hold",
              guests: "2",
            },
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, "evt_hold_1");

    // Assert
    expect(res.status).toBe(200);

    // 1. the customer did NOT get a room
    expect(await prisma.booking.count()).toBe(0);

    // 2. the payment is marked for refund, with a reason
    const payment = await prisma.payment.findUnique({
      where: { razorpayOrderId: "order_test_1" },
    });
    expect(payment!.status).toBe("PAID");
    expect(payment!.bookingId).toBeNull();
    expect(payment!.refundStatus).toBe("PROCESSING");
    expect(payment!.razorpayRefundId).toBe("rfnd_fake");
    expect(payment!.orphanReason).toContain("did not match");

    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith("pay_test_1", 3000);

    // 4. exactly one email, and it is the refund one, not "Booking Confirmed"
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      user.email,
      "Payment Refund Initiated — StayEasy",
      expect.anything(),
    );
  });

  test("payment not found: no booking is created and the payment is refunded", async () => {
    // Arrange: same as the happy path. Customer was asked to pay 3000.
    const { user, room } = await createTestRoom(1500);
    const hold = await acquireBookingHold(
      room.id,
      CHECK_IN,
      CHECK_OUT,
      user.id,
    );

    const body = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_test_1",
            order_id: "order_test_1",
            amount: 300000,
            notes: {
              roomId: room.id,
              userId: user.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: "2",
            },
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, "evt_notfound_1");

    // Assert
    expect(res.status).toBe(200);

    // 1. the customer did NOT get a room
    expect(await prisma.booking.count()).toBe(0);

    // 2. the payment is marked for refund, with a reason
    const payment = await prisma.payment.findUnique({
      where: { razorpayOrderId: "order_test_1" },
    });
    expect(payment).not.toBeNull(); // the webhook created it
    expect(payment!.userId).toBe(user.id);
    expect(payment!.status).toBe("PAID");
    expect(payment!.bookingId).toBeNull();
    expect(payment!.refundStatus).toBe("PROCESSING");
    expect(payment!.razorpayRefundId).toBe("rfnd_fake");
    expect(payment!.orphanReason).toContain("could not be verified");

    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith("pay_test_1", 3000);

    // 4. exactly one email, and it is the refund one, not "Booking Confirmed"
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      user.email,
      "Payment Refund Initiated — StayEasy",
      expect.anything(),
    );
  });
    test('booking conflict: room already booked, so the late payment is refunded', async () => {
    // Arrange: firstGuest already has a CONFIRMED booking for these dates
    const { user: firstGuest, room } = await createTestRoom(1500);
    const { user } = await createTestRoom(1500); // second customer (their own room is unused)

    await prisma.booking.create({
      data: {
        roomId: room.id,
        userId: firstGuest.id,
        checkIn: CHECK_IN,
        checkOut: CHECK_OUT,
        totalPrice: 3000,
        status: 'CONFIRMED',
      },
    });

    // The second customer has a valid checkout: matching payment row, amount, user, holdId
    const hold = await acquireBookingHold(room.id, CHECK_IN, CHECK_OUT, user.id);
    await prisma.payment.create({
      data: {
        holdId: hold.holdId,
        userId: user.id,
        razorpayOrderId: 'order_test_1',
        amount: 3000,
        status: 'CREATED',
      },
    });

    const body = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_test_1',
            order_id: 'order_test_1',
            amount: 300000,
            notes: {
              roomId: room.id,
              userId: user.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: '2',
            },
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, 'evt_conflict_1');

    // Assert
    expect(res.status).toBe(200);

    // 1. still only the first guest's booking, and it was not touched
    expect(await prisma.booking.count()).toBe(1);
    const existing = await prisma.booking.findFirst();
    expect(existing!.userId).toBe(firstGuest.id);
    expect(existing!.status).toBe('CONFIRMED');

    // 2. the second customer's payment is marked for refund, with a reason
    const payment = await prisma.payment.findUnique({ where: { razorpayOrderId: 'order_test_1' } });
    expect(payment!.status).toBe('PAID');
    expect(payment!.bookingId).toBeNull();
    expect(payment!.refundStatus).toBe('PROCESSING');
    expect(payment!.razorpayRefundId).toBe('rfnd_fake');
    expect(payment!.orphanReason).toContain('was booked by another user');

    // 3. refund of 3000 rupees for that payment
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith('pay_test_1', 3000);

    // 4. exactly one email: "room no longer available" to the second customer
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      user.email,
      'Room No Longer Available — StayEasy',
      expect.anything(),
    );
  });

    test('same payment arriving under a new event id changes nothing', async () => {
    // Arrange: a normal valid checkout
    const { user, room } = await createTestRoom(1500);
    const hold = await acquireBookingHold(room.id, CHECK_IN, CHECK_OUT, user.id);
    await prisma.payment.create({
      data: {
        holdId: hold.holdId,
        userId: user.id,
        razorpayOrderId: 'order_test_1',
        amount: 3000,
        status: 'CREATED',
      },
    });

    const body = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_test_1',
            order_id: 'order_test_1',
            amount: 300000,
            notes: {
              roomId: room.id,
              userId: user.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: '2',
            },
          },
        },
      },
    });

    // Act 1: first delivery confirms the booking
    const first = await sendWebhook(body, 'evt_paid_1');
    expect(first.status).toBe(200);
    expect(await prisma.booking.count()).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1); // the confirmation email

    // Act 2: same payment, different event id
    const second = await sendWebhook(body, 'evt_paid_2');

    // Assert: nothing changed
    expect(second.status).toBe(200);
    expect(await prisma.booking.count()).toBe(1);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledTimes(1); // still only the first email

    const payment = await prisma.payment.findUnique({ where: { razorpayOrderId: 'order_test_1' } });
    expect(payment!.status).toBe('PAID');
    expect(payment!.refundStatus).toBe('NONE');
    expect(payment!.bookingId).not.toBeNull();
  });

    test('missing notes: responds 422, records the event, and a retry is ignored', async () => {
    // Arrange: a captured payment with no booking details in notes
    const body = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_nonotes_1',
            order_id: 'order_nonotes_1',
            amount: 300000,
            notes: {},
          },
        },
      },
    });

    // Act 1: first delivery
    const first = await sendWebhook(body, 'evt_nonotes_1');

    // Assert 1: rejected, but the event id is saved
    expect(first.status).toBe(422);
    expect(await prisma.webhookEvent.count()).toBe(1);
    expect(await prisma.booking.count()).toBe(0);
    expect(issueRefund).not.toHaveBeenCalled();

    // Act 2: Razorpay retries the same event
    const retry = await sendWebhook(body, 'evt_nonotes_1');

    // Assert 2: quietly acknowledged, so Razorpay stops retrying
    expect(retry.status).toBe(200);
    expect(await prisma.webhookEvent.count()).toBe(1);
  });

    test('refund API fails: payment is marked FAILED and the customer is told', async () => {
    // Arrange: amount mismatch (refund path), but Razorpay's refund call blows up
    vi.mocked(issueRefund).mockRejectedValue(new Error('razorpay down'));

    const { user, room } = await createTestRoom(1500);
    const hold = await acquireBookingHold(room.id, CHECK_IN, CHECK_OUT, user.id);
    await prisma.payment.create({
      data: {
        holdId: hold.holdId,
        userId: user.id,
        razorpayOrderId: 'order_test_1',
        amount: 3000,
        status: 'CREATED',
      },
    });

    const body = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_test_1',
            order_id: 'order_test_1',
            amount: 250000, // mismatch, so the code tries to refund 2500
            notes: {
              roomId: room.id,
              userId: user.id,
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: '2',
            },
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, 'evt_refundfail_1');

    // Assert
    expect(res.status).toBe(200); // the error is caught, Razorpay must not retry

    expect(await prisma.booking.count()).toBe(0);

    const payment = await prisma.payment.findUnique({ where: { razorpayOrderId: 'order_test_1' } });
    expect(payment!.refundStatus).toBe('FAILED');
    expect(payment!.razorpayRefundId).toBeNull(); // no refund id, the call failed
    expect(payment!.status).toBe('PAID');

    expect(issueRefund).toHaveBeenCalledTimes(1);

    // two emails: "refund initiated" (sent before the attempt), then "refund issue"
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(sendEmail).toHaveBeenCalledWith(user.email, 'Payment Refund Initiated — StayEasy', expect.anything());
    expect(sendEmail).toHaveBeenCalledWith(user.email, 'Refund Issue — StayEasy', expect.anything());
  });

    test('two simultaneous payments for the same room: one booking, one refund', async () => {
    // Arrange: two customers, same room, same dates, each with a valid checkout
    const { user: userA, room } = await createTestRoom(1500);
    const { user: userB } = await createTestRoom(1500);

    await prisma.payment.createMany({
      data: [
        { holdId: 'hold-a', userId: userA.id, razorpayOrderId: 'order_a', amount: 3000, status: 'CREATED' },
        { holdId: 'hold-b', userId: userB.id, razorpayOrderId: 'order_b', amount: 3000, status: 'CREATED' },
      ],
    });

    const makeBody = (payId: string, orderId: string, userId: string, holdId: string) =>
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: payId,
              order_id: orderId,
              amount: 300000,
              notes: {
                roomId: room.id,
                userId,
                checkIn: CHECK_IN.toISOString(),
                checkOut: CHECK_OUT.toISOString(),
                holdId,
                guests: '2',
              },
            },
          },
        },
      });

    // Act: both webhooks start at the same time
    const [resA, resB] = await Promise.all([
      sendWebhook(makeBody('pay_a', 'order_a', userA.id, 'hold-a'), 'evt_race_a'),
      sendWebhook(makeBody('pay_b', 'order_b', userB.id, 'hold-b'), 'evt_race_b'),
    ]);

    // Assert
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    // exactly one booking exists
    expect(await prisma.booking.count()).toBe(1);

    // exactly one payment got the booking, the other is marked for refund
    const payments = await prisma.payment.findMany();
    const winner = payments.filter((p) => p.bookingId !== null);
    const loser = payments.filter((p) => p.bookingId === null);
    expect(winner).toHaveLength(1);
    expect(loser).toHaveLength(1);
    expect(loser[0].refundStatus).toBe('PROCESSING');
    expect(loser[0].orphanReason).toContain('was booked by another user');

    // exactly one refund, for the loser, plus two emails (confirmed + room unavailable)
    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith(loser[0].razorpayPaymentId, 3000);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });
});


describe('payment.failed webhook', () => {
  test('releases the hold so the room can be booked again, and issues no refund', async () => {
    // Arrange: user1 holds the room (no DB rows needed)
    const ROOM_ID = 'room-failed-1';
    const hold = await acquireBookingHold(ROOM_ID, CHECK_IN, CHECK_OUT, 'user1');
    expect(hold.acquired).toBe(true);
    expect(await redisClient.exists(`hold:${ROOM_ID}:2030-01-10`)).toBe(1); // hold really exists

    const body = JSON.stringify({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_failed_1',
            order_id: 'order_failed_1',
            amount: 300000,
            notes: {
              roomId: ROOM_ID,
              userId: 'user1',
              checkIn: CHECK_IN.toISOString(),
              checkOut: CHECK_OUT.toISOString(),
              holdId: hold.holdId,
              guests: '2',
            },
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, 'evt_failed_1');

    // Assert
    expect(res.status).toBe(200);

    // 1. the hold is gone, so both nights are free
    expect(await redisClient.exists(`hold:${ROOM_ID}:2030-01-10`)).toBe(0);
    expect(await redisClient.exists(`hold:${ROOM_ID}:2030-01-11`)).toBe(0);

    // 2. someone else can now hold the room
    const next = await acquireBookingHold(ROOM_ID, CHECK_IN, CHECK_OUT, 'user2');
    expect(next.acquired).toBe(true);

    // 3. the event was recorded, and no refund was attempted
    expect(await prisma.webhookEvent.count()).toBe(1);
    expect(issueRefund).not.toHaveBeenCalled();
  });
});


describe('refund.processed webhook', () => {
  test('marks the refund COMPLETED and emails the customer', async () => {
    // Arrange: a paid payment whose refund is in progress
    const { user } = await createTestRoom(1500);
    await prisma.payment.create({
      data: {
        userId: user.id,
        razorpayOrderId: 'order_refund_1',
        razorpayPaymentId: 'pay_refund_1',
        amount: 3000,
        status: 'PAID',
        refundStatus: 'PROCESSING',
      },
    });

    const body = JSON.stringify({
      event: 'refund.processed',
      payload: {
        refund: {
          entity: {
            id: 'rfnd_1',
            payment_id: 'pay_refund_1', // this is what links the event to our row
            amount: 300000,
          },
        },
      },
    });

    // Act
    const res = await sendWebhook(body, 'evt_refund_done_1');

    // Assert
    expect(res.status).toBe(200);

    const payment = await prisma.payment.findUnique({ where: { razorpayPaymentId: 'pay_refund_1' } });
    expect(payment!.refundStatus).toBe('COMPLETED');
    expect(payment!.status).toBe('PAID'); // unchanged

    expect(await prisma.webhookEvent.count()).toBe(1);

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      user.email,
      'Refund Completed — StayEasy',
      expect.anything(),
    );
  });
});

describe('refund.failed webhook', () => {
  const refundFailedBody = JSON.stringify({
    event: 'refund.failed',
    payload: {
      refund: { entity: { id: 'rfnd_1', payment_id: 'pay_refund_1', amount: 300000 } },
    },
  });

  async function createPayment(userId: string, refundStatus: 'PROCESSING' | 'COMPLETED') {
    await prisma.payment.create({
      data: {
        userId,
        razorpayOrderId: 'order_refund_1',
        razorpayPaymentId: 'pay_refund_1',
        amount: 3000,
        status: 'PAID',
        refundStatus,
      },
    });
  }

  test('marks the refund FAILED and emails the customer', async () => {
    const { user } = await createTestRoom(1500);
    await createPayment(user.id, 'PROCESSING');

    const res = await sendWebhook(refundFailedBody, 'evt_refund_failed_1');

    expect(res.status).toBe(200);
    const payment = await prisma.payment.findUnique({ where: { razorpayPaymentId: 'pay_refund_1' } });
    expect(payment!.refundStatus).toBe('FAILED');
    expect(await prisma.webhookEvent.count()).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(user.email, 'Refund Issue — StayEasy', expect.anything());
  });

  test('a late refund.failed does not downgrade a COMPLETED refund', async () => {
    const { user } = await createTestRoom(1500);
    await createPayment(user.id, 'COMPLETED');

    const res = await sendWebhook(refundFailedBody, 'evt_refund_failed_2');

    expect(res.status).toBe(200);
    const payment = await prisma.payment.findUnique({ where: { razorpayPaymentId: 'pay_refund_1' } });
    expect(payment!.refundStatus).toBe('COMPLETED'); // unchanged
    expect(await prisma.webhookEvent.count()).toBe(1); // event is still recorded
    expect(sendEmail).not.toHaveBeenCalled();
  });
});