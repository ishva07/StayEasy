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
});
