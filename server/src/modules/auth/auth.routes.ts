import { Router } from "express";
import type { AuthMiddleware } from "../../middleware/auth.js";
import { asyncHandler } from "../../middleware/errorHandler.js";
import { loginSchema, signupSchema } from "./auth.schema.js";
import type { AuthService } from "./auth.service.js";

export function createAuthRouter(
  authService: AuthService,
  authMiddleware: AuthMiddleware
): Router {
  const router = Router();

  router.post(
    "/signup",
    asyncHandler(async (req, res) => {
      const input = signupSchema.parse(req.body);
      const result = await authService.signup(input);
      res.status(201).json(result);
    })
  );

  router.post(
    "/login",
    asyncHandler(async (req, res) => {
      const input = loginSchema.parse(req.body);
      const result = await authService.login(input);
      res.status(200).json(result);
    })
  );

  router.get(
    "/me",
    authMiddleware.requireAuth,
    asyncHandler(async (req, res) => {
      res.status(200).json({ user: req.user });
    })
  );

  return router;
}
