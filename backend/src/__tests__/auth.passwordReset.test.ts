import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    passwordResetToken: {
      deleteMany: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
    },
    refreshToken: {
      deleteMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
  hashPassword: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("../config/db", () => ({ default: mocks.prisma }));
vi.mock("../utils/bcrypt", () => ({ hashPassword: mocks.hashPassword }));
vi.mock("../utils/mail", () => ({ sendEmail: mocks.sendEmail }));

import {
  forgotPasswordAuthService,
  resetPasswordAuthService,
} from "../modules/auth/auth.service";

describe("password reset auth services", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FRONTEND_URL = "https://stayeasy.example/";
    mocks.sendEmail.mockResolvedValue(undefined);
  });

  it("stores only a hash and emails a reset link for an existing user", async () => {
    const user = {
      id: "user-1",
      email: "guest@example.com",
      firstName: "Guest",
    };
    mocks.prisma.user.findUnique.mockResolvedValue(user);
    mocks.prisma.passwordResetToken.deleteMany.mockResolvedValue({ count: 0 });
    mocks.prisma.passwordResetToken.create.mockResolvedValue({});

    await forgotPasswordAuthService({ email: user.email });

    const createdToken = mocks.prisma.passwordResetToken.create.mock.calls[0][0]
      .data;
    const resetUrl = mocks.sendEmail.mock.calls[0][2];
    const rawToken = resetUrl.match(/token=([a-f0-9]{64})/)?.[1];

    expect(rawToken).toBeDefined();
    expect(createdToken.tokenHash).toBe(
      createHash("sha256").update(rawToken!).digest("hex"),
    );
    expect(createdToken.tokenHash).not.toBe(rawToken);
    expect(createdToken.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(createdToken.expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 15 * 60 * 1000,
    );
    expect(mocks.prisma.passwordResetToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: user.id, usedAt: null },
    });
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      user.email,
      "Reset your StayEasy password",
      expect.stringContaining(
        "https://stayeasy.example/reset-password?token=",
      ),
    );
  });

  it("does not create tokens or send email for an unknown email", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue(null);

    await expect(
      forgotPasswordAuthService({ email: "unknown@example.com" }),
    ).resolves.toBeUndefined();

    expect(mocks.prisma.passwordResetToken.deleteMany).not.toHaveBeenCalled();
    expect(mocks.prisma.passwordResetToken.create).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("updates the password, consumes the token, revokes refresh tokens, and sends notice", async () => {
    const resetToken = {
      id: "reset-1",
      userId: "user-1",
      user: { email: "guest@example.com", firstName: "Guest" },
    };
    const userUpdate = vi.fn().mockResolvedValue({});
    const tokenUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const refreshTokenDelete = vi.fn().mockResolvedValue({ count: 2 });
    mocks.prisma.passwordResetToken.findFirst.mockResolvedValue(resetToken);
    mocks.hashPassword.mockResolvedValue("hashed-password");
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback({
        user: { update: userUpdate },
        passwordResetToken: { updateMany: tokenUpdate },
        refreshToken: { deleteMany: refreshTokenDelete },
      }),
    );

    await resetPasswordAuthService({
      token: "raw-reset-token",
      newPassword: "new-password",
    });

    expect(userUpdate).toHaveBeenCalledWith({
      where: { id: resetToken.userId },
      data: { password: "hashed-password" },
    });
    expect(tokenUpdate).toHaveBeenCalledWith({
      where: {
        id: resetToken.id,
        usedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { usedAt: expect.any(Date) },
    });
    expect(refreshTokenDelete).toHaveBeenCalledWith({
      where: { userId: resetToken.userId },
    });
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      resetToken.user.email,
      "Your StayEasy password was changed",
      expect.stringContaining("password was changed"),
    );
  });

  it("rejects invalid or expired links without starting a transaction", async () => {
    mocks.prisma.passwordResetToken.findFirst.mockResolvedValue(null);

    await expect(
      resetPasswordAuthService({
        token: "invalid-token",
        newPassword: "new-password",
      }),
    ).rejects.toThrow("Invalid or expired link");

    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});
