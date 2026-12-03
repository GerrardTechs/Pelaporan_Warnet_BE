import { Router } from "express";
import { z } from "zod";
import type { Db } from "../db";
import { asyncHandler, HttpError } from "../http";
import type { Auth } from "../middleware/auth";
import { isAllowedPushEndpoint, sendToUser, type PushSender } from "../services/notifier";

const subscribeSchema = z.object({
  endpoint: z.string().url().max(2048).refine(isAllowedPushEndpoint, "Endpoint push tidak dikenali"),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  device: z.string().trim().max(100).optional(),
});

export function pushRouter(db: Db, auth: Auth, push: PushSender | null) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  router.get("/public-key", (_req, res) => {
    res.json({ enabled: !!push, publicKey: push?.publicKey ?? null });
  });

  router.post(
    "/subscribe",
    asyncHandler(async (req, res) => {
      if (!push) throw new HttpError(503, "Notifikasi belum diaktifkan di server", "PUSH_DISABLED");
      const { endpoint, keys, device } = subscribeSchema.parse(req.body);
      const userId = req.user!.id;
      // Endpoint unik per perangkat/browser. Kalau HP dipakai gantian, langganan pindah ke user yang login.
      await db.pushSubscription.upsert({
        where: { endpoint },
        update: { userId, p256dh: keys.p256dh, auth: keys.auth, device: device ?? null },
        create: { userId, endpoint, p256dh: keys.p256dh, auth: keys.auth, device: device ?? null },
      });
      res.status(201).json({ ok: true });
    }),
  );

  router.post(
    "/unsubscribe",
    asyncHandler(async (req, res) => {
      const { endpoint } = z.object({ endpoint: z.string().max(2048) }).parse(req.body);
      await db.pushSubscription.deleteMany({ where: { endpoint, userId: req.user!.id } });
      res.json({ ok: true });
    }),
  );

  // Untuk mengecek apakah notifikasi sampai ke HP-mu
  router.post(
    "/test",
    asyncHandler(async (req, res) => {
      if (!push) throw new HttpError(503, "Notifikasi belum diaktifkan di server", "PUSH_DISABLED");
      const result = await sendToUser(db, push, req.user!.id, {
        title: "Tes notifikasi",
        body: "Kalau ini muncul, notifikasi jam jaga akan sampai ke HP ini.",
        tag: "test",
        url: "/",
      });
      if (result.devices === 0) throw new HttpError(404, "Belum ada perangkat yang terdaftar", "NO_SUBSCRIPTION");
      res.json(result);
    }),
  );

  return router;
}
