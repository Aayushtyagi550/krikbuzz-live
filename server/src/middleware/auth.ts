import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AuthService, PublicUser } from "../modules/auth/auth.service.js";
import { AppError } from "./errorHandler.js";

declare global {
  namespace Express {
    interface Request {
      user?: PublicUser;
    }
  }
}

export interface AuthMiddleware {
  requireAuth: RequestHandler;
  requireAdmin: RequestHandler;
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) {
    return null;
  }
  const [scheme, token] = headerValue.split(/\s+/);
  if (!scheme || !token || scheme.toLowerCase() !== "bearer") {
    return null;
  }
  return token;
}

export function createAuthMiddleware(authService: AuthService): AuthMiddleware {
  const requireAuth: RequestHandler = async (
    req: Request,
    _res: Response,
    next: NextFunction
  ) => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        next(new AppError(401, "Authentication required"));
        return;
      }

      const user = await authService.authenticateToken(token);
      if (!user) {
        next(new AppError(401, "Invalid or expired token"));
        return;
      }

      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  };

  const requireAdmin: RequestHandler = (
    req: Request,
    _res: Response,
    next: NextFunction
  ) => {
    if (!req.user) {
      next(new AppError(401, "Authentication required"));
      return;
    }
    if (req.user.role !== "admin") {
      next(new AppError(403, "Admin access required"));
      return;
    }
    next();
  };

  return { requireAuth, requireAdmin };
}
