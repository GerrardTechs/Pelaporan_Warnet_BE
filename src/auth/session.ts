import type { CookieOptions, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config";

export const COOKIE_NAME = "sid";
const MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

const cookieOptions: CookieOptions = {
  httpOnly: true,
  sameSite: "lax",
  secure: config.NODE_ENV === "production",
  path: "/",
};

export function signSession(userId: number): string {
  return jwt.sign({ sub: String(userId) }, config.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: MAX_AGE_SECONDS,
  });
}

export function readSession(token: string): number | null {
  try {
    const payload = jwt.verify(token, config.JWT_SECRET, { algorithms: ["HS256"] });
    const id = Number(typeof payload === "object" ? payload.sub : NaN);
    return Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
}

export function setSessionCookie(res: Response, userId: number) {
  res.cookie(COOKIE_NAME, signSession(userId), { ...cookieOptions, maxAge: MAX_AGE_SECONDS * 1000 });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(COOKIE_NAME, cookieOptions);
}
