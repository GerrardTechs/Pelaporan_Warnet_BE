import { Router } from "express";
import type { Db } from "../db";
import { asyncHandler } from "../http";
import type { Auth } from "../middleware/auth";

// Data referensi untuk dropdown tugas dan daftar rewards
export function catalogRouter(db: Db, auth: Auth) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  router.get(
    "/task-types",
    asyncHandler(async (_req, res) => {
      const items = await db.taskType.findMany({
        where: { active: true },
        orderBy: { sortOrder: "asc" },
        select: {
          id: true,
          slug: true,
          name: true,
          allowsQuantity: true,
          unitLabel: true,
          qtyPerAward: true,
          pointsPerAward: true,
        },
      });
      res.json({ items });
    }),
  );

  router.get(
    "/rewards",
    asyncHandler(async (_req, res) => {
      const items = await db.reward.findMany({
        where: { active: true },
        orderBy: { sortOrder: "asc" },
        select: { id: true, code: true, category: true, label: true, costPoints: true },
      });
      res.json({ items });
    }),
  );

  return router;
}
