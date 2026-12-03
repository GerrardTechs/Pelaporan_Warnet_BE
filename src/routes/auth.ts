import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { dummyHash, hashPassword, verifyPassword } from "../auth/password";
import { clearSessionCookie, setSessionCookie } from "../auth/session";
import type { Db } from "../db";
import { asyncHandler, HttpError } from "../http";
import type { Auth } from "../middleware/auth";

const loginSchema = z.object({
  username: z.string().trim().min(1).max(50),
  password: z.string().min(1).max(200),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8, "Password baru minimal 8 karakter").max(200),
});

export function authRouter(db: Db, auth: Auth, opts: { loginMaxAttempts: number }) {
  const router = Router();

  // Hanya percobaan gagal yang dihitung; 15 menit per IP
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: opts.loginMaxAttempts,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Terlalu banyak percobaan login. Coba lagi nanti." },
  });

  router.post(
    "/login",
    loginLimiter,
    asyncHandler(async (req, res) => {
      const { username, password } = loginSchema.parse(req.body);
      const user = await db.user.findUnique({ where: { username: username.toLowerCase() } });

      // Selalu jalankan bcrypt supaya tidak bisa menebak username dari waktu respons
      const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash());
      if (!user || !ok || !user.active) throw new HttpError(401, "Username atau password salah");

      setSessionCookie(res, user.id);
      res.json({
        user: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          role: user.role,
          mustChangePassword: user.mustChangePassword,
        },
      });
    }),
  );

  router.post("/logout", (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  router.get("/me", auth.requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  router.post(
    "/change-password",
    auth.requireAuth,
    asyncHandler(async (req, res) => {
      const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);
      const me = req.user!;

      const user = await db.user.findUnique({ where: { id: me.id } });
      if (!user || !(await verifyPassword(currentPassword, user.passwordHash))) {
        throw new HttpError(400, "Password saat ini salah");
      }
      if (currentPassword === newPassword) {
        throw new HttpError(400, "Password baru harus berbeda dari yang lama");
      }

      await db.user.update({
        where: { id: me.id },
        data: { passwordHash: await hashPassword(newPassword), mustChangePassword: false },
      });
      res.json({ ok: true });
    }),
  );

  return router;
}
