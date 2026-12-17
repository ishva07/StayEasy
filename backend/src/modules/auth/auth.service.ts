import { createHash, randomBytes } from "node:crypto";
import prisma from "../../config/db";
import ApiError from "../../utils/ApiError";
import { comparePassword, hashPassword } from "../../utils/bcrypt";
import { sendEmail } from "../../utils/mail";
import {
  passwordChangedTemplate,
  passwordResetTemplate,
} from "../../utils/emailTemplates";
import { LoginUserInterface, RegisterUserInterface } from "./auth.type";
import { generateAccessToken, generateRefreshToken, verifyToken } from "../../utils/jwt";

const REFRESH_TOKEN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

async function issueTokenPair(userId: string, roleId: string) {
  const accessToken = generateAccessToken({ userId, roleId });
  const refreshToken = generateRefreshToken({ userId });

  await prisma.refreshToken.create({
    data: {
      token: refreshToken,
      userId,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS),
    },
  });

  return { accessToken, refreshToken };
}

export const registerAuthService = async (data: RegisterUserInterface) => {
  const emailExist = await prisma.user.findFirst({
    where: { email: data.email },
  });
  if (emailExist) throw new ApiError(409, "email already exist");

  const userRole = await prisma.role.findFirst({ where: { name: "user" } });
  if (!userRole)
    throw new ApiError(404, "No user role exist, run seeder first..");

  const hashedPassword = await hashPassword(data.password);
  const newUser = await prisma.user.create({
    data: {
      email: data.email,
      password: hashedPassword,
      firstName: data.firstName,
      lastName: data.lastName,
      roleId: userRole.id,
    },
  });
  return {
    email: newUser.email,
    firstName: newUser.firstName,
    lastName: newUser.lastName,
    roleId: newUser.roleId,
  };
};

export const forgotPasswordAuthService = async (data: { email: string }) => {
  const user = await prisma.user.findUnique({
    where: { email: data.email },
  });
  if (!user) return;

  await prisma.passwordResetToken.deleteMany({
    where: { userId: user.id, usedAt: null },
  });

  const token = randomBytes(32).toString("hex");
  await prisma.passwordResetToken.create({
    data: {
      tokenHash: createHash("sha256").update(token).digest("hex"),
      userId: user.id,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    },
  });

  const frontendUrl = process.env.FRONTEND_URL?.replace(/\/+$/, "");
  const resetUrl = `${frontendUrl}/reset-password?token=${encodeURIComponent(token)}`;
  void sendEmail(
    user.email,
    "Reset your StayEasy password",
    passwordResetTemplate({ firstName: user.firstName, resetUrl }),
  ).catch(console.error);
};

export const resetPasswordAuthService = async (data: {
  token: string;
  newPassword: string;
}) => {
  const tokenHash = createHash("sha256").update(data.token).digest("hex");
  const now = new Date();
  const resetToken = await prisma.passwordResetToken.findFirst({
    where: {
      tokenHash,
      usedAt: null,
      expiresAt: { gt: now },
    },
    include: {
      user: {
        select: { email: true, firstName: true },
      },
    },
  });
  if (!resetToken) throw new ApiError(400, "Invalid or expired link");

  const hashedPassword = await hashPassword(data.newPassword);
  await prisma.$transaction(async (transaction) => {
    await transaction.user.update({
      where: { id: resetToken.userId },
      data: { password: hashedPassword },
    });

    const claimedToken = await transaction.passwordResetToken.updateMany({
      where: {
        id: resetToken.id,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    });
    if (claimedToken.count !== 1) {
      throw new ApiError(400, "Invalid or expired link");
    }

    await transaction.refreshToken.deleteMany({
      where: { userId: resetToken.userId },
    });
  });

  void sendEmail(
    resetToken.user.email,
    "Your StayEasy password was changed",
    passwordChangedTemplate({
      firstName: resetToken.user.firstName,
    }),
  ).catch(console.error);
};

export const loginAuthService = async (data: LoginUserInterface) => {
  const emailExist = await prisma.user.findFirst({
    where: { email: data.email },
  });
  if (!emailExist)
    throw new ApiError(404, "email not already exist, please register first");

  const verifiedPassword = await comparePassword(
    data.password,
    emailExist.password,
  );
  if (!verifiedPassword) throw new ApiError(400, "incorrect password..");

  const userData = await prisma.user.findFirst({
    where: { email: emailExist.email },
    include: {
      role: {
        include: {
          permissions: {
            include: {
              permission: true,
            },
          },
        },
      },
    },
  });

  await prisma.refreshToken.deleteMany({
    where: { userId: userData!.id },
  });

  const { accessToken, refreshToken } = await issueTokenPair(userData!.id, userData!.roleId);

  return {
    accessToken,
    refreshToken,
    userData: {
      id: userData?.id,
      email: userData?.email,
      role: userData?.role.name,
      permissions: userData?.role.permissions.map((permission: any) => permission.permission.name),
    },
  };
};

export const refreshAuthService = async (refreshTokenValue: string) => {
  let decoded;
  try {
    decoded = verifyToken(refreshTokenValue);
  } catch {
    throw new ApiError(401, "Invalid or expired refresh token");
  }

  const storedToken = await prisma.refreshToken.findUnique({
    where: { token: refreshTokenValue },
  });

  if (!storedToken) {
    throw new ApiError(401, "Refresh token not recognized — please log in again");
  }

  if (storedToken.expiresAt < new Date()) {
    await prisma.refreshToken.delete({ where: { id: storedToken.id } });
    throw new ApiError(401, "Refresh token expired");
  }

  await prisma.refreshToken.delete({ where: { id: storedToken.id } });

  const user = await prisma.user.findUnique({ where: { id: decoded.userId } });
  if (!user) throw new ApiError(404, "User not found");

  const { accessToken, refreshToken: newRefreshToken } = await issueTokenPair(user.id, user.roleId);

  return { accessToken, refreshToken: newRefreshToken };
};

export const logoutService = async (refreshTokenValue: string | undefined) => {
  if (refreshTokenValue) {
    await prisma.refreshToken.deleteMany({ where: { token: refreshTokenValue } });
  }
};

export const meService = async (userId: string) => {
  const userExist = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      role: {
        include: {
          permissions: {
            include: { permission: true },
          },
        },
      },
    },
  });
  if (!userExist) throw new ApiError(404, "no user Found with this id..");

  const user = {
    id: userExist.id,
    email: userExist.email,
    role: userExist.role.name,
    permissions: userExist.role.permissions.map((permission: any) => permission.permission.name),
  };
  return user;
};