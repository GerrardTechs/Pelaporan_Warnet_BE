import { Router } from "express";
import { z } from "zod";
import type { Db } from "../db";
import { asyncHandler } from "../http";
import type { Auth } from "../middleware/auth";

const siteSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  radiusM: z.number().int().min(10).max(500),
});

export function siteRouter(db: Db, auth: Auth) {
  const router = Router();
  const guard = [auth.requireAuth, auth.requirePasswordChanged];

  // Untuk semua user: koordinat tidak dibuka, validasi geofence dilakukan di server
  router.get(
    "/site",
    ...guard,
    asyncHandler(async (_req, res) => {
      const site = await db.siteSetting.findUnique({ where: { id: 1 } });
      res.json({
        name: site?.name ?? null,
        radiusM: site?.radiusM ?? null,
        configured: !!site && site.lat !== null && site.lng !== null,
      });
    }),
  );

  router.get(
    "/admin/site",
    ...guard,
    auth.requireRole("ADMIN"),
    asyncHandler(async (_req, res) => {
      res.json({ site: await db.siteSetting.findUnique({ where: { id: 1 } }) });
    }),
  );

  router.put(
    "/admin/site",
    ...guard,
    auth.requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const { name, lat, lng, radiusM } = siteSchema.parse(req.body);
      const site = await db.siteSetting.upsert({
        where: { id: 1 },
        update: { ...(name ? { name } : {}), lat, lng, radiusM },
        create: { id: 1, name: name ?? "Warnet", lat, lng, radiusM },
      });
      res.json({ site });
    }),
  );

  return router;
}
