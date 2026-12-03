import type { RequestHandler } from "express";
import type { Role } from "@prisma/client";
import { COOKIE_NAME, readSession } from "../auth/session";
import type { Db } from "../db";
import { asyncHandler, HttpError } from "../http";

export interface AuthUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  mustChangePassword: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function makeAuth(db: Db) {
  const requireAuth: RequestHandler = asyncHandler(async (req, _res, next) => {
    const token = req.cookies?.[COOKIE_NAME];
    const userId = typeof token === "string" ? readSession(token) : null;
    if (userId === null) throw new HttpError(401, "Silakan login", "UNAUTHENTICATED");

    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, displayName: true, role: true, mustChangePassword: true, active: true },
    });
    if (!user || !user.active) throw new HttpError(401, "Silakan login", "UNAUTHENTICATED");

    req.user = {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      mustChangePassword: user.mustChangePassword,
    };
    next();
  });

  // Untuk semua endpoint selain /auth: password awal wajib diganti dulu
  const requirePasswordChanged: RequestHandler = (req, _res, next) => {
    if (req.user?.mustChangePassword) {
      return next(new HttpError(403, "Ganti password dulu sebelum melanjutkan", "PASSWORD_CHANGE_REQUIRED"));
    }
    next();
  };

  const requireRole =
    (...roles: Role[]): RequestHandler =>
    (req, _res, next) => {
      if (!req.user || !roles.includes(req.user.role)) {
        return next(new HttpError(403, "Tidak punya akses", "FORBIDDEN"));
      }
      next();
    };

  return { requireAuth, requirePasswordChanged, requireRole };
}

export type Auth = ReturnType<typeof makeAuth>;
