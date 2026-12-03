import crypto from "node:crypto";
import { Router } from "express";
import { config } from "../config";
import type { Db } from "../db";
import { runTick } from "../jobs/scheduler";
import { asyncHandler, HttpError } from "../http";
import type { PushSender } from "../services/notifier";

const digest = (v: string) => crypto.createHash("sha256").update(v).digest();

// Pemicu notifikasi jam jaga. Di serverless tidak ada proses yang hidup terus, jadi sesuatu dari luar
// (Vercel Cron Pro, Supabase pg_cron, atau layanan cron eksternal) memanggil endpoint ini tiap menit.
// Header: Authorization: Bearer <CRON_SECRET> (format yang sama dengan yang dikirim Vercel Cron).
export function internalRouter(db: Db, push: PushSender | null, now: () => Date) {
  const router = Router();

  router.all(
    "/tick",
    asyncHandler(async (req, res) => {
      if (!config.CRON_SECRET || !push) throw new HttpError(503, "Pemicu notifikasi tidak aktif", "CRON_DISABLED");
      if (req.method !== "GET" && req.method !== "POST") throw new HttpError(405, "Method tidak diizinkan");

      const provided = digest(req.headers.authorization ?? "");
      const expected = digest(`Bearer ${config.CRON_SECRET}`);
      if (!crypto.timingSafeEqual(provided, expected)) throw new HttpError(401, "Tidak diizinkan", "UNAUTHORIZED");

      const result = await runTick({ db, sender: push, now, catchUpMinutes: config.NOTIFY_CATCHUP_MINUTES });
      res.json({ ok: true, ...result });
    }),
  );

  return router;
}
