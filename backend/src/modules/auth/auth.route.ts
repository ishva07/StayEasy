import { Router } from "express";
import validate from "../../middleware/validate.middleware";
import {
  forgotPasswordController,
  loginAuthController,
  logoutController,
  meController,
  refreshController,
  registerAuthController,
  resetPasswordController,
} from "./auth.controller";
import { forgotPasswordSchema, loginSchema, registerSchema, resetPasswordSchema } from "./auth.validate";
import { authenticate } from '../../middleware/auth.middleware';
import { forgotPasswordLimiter, loginLimiter, refreshLimiter } from "../../middleware/rateLimit.middleware";

const authRoute = Router();

authRoute.post("/login", loginLimiter,validate(loginSchema), loginAuthController);
authRoute.post("/register", loginLimiter, validate(registerSchema), registerAuthController);
authRoute.post(
  "/forgot-password",
  forgotPasswordLimiter,
  validate(forgotPasswordSchema),
  forgotPasswordController,
);
authRoute.post("/reset-password", validate(resetPasswordSchema), resetPasswordController);
authRoute.post("/refresh", refreshLimiter, refreshController);
authRoute.post("/logout", logoutController);
authRoute.get("/me", authenticate(), meController);

export default authRoute;