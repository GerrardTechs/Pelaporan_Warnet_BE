import { Router } from "express";
import type { Db } from "../db";
import { asyncHandler } from "../http";
import { monthRange, wib } from "../lib/time";
import type { Auth } from "../middleware/auth";

export function pointsRouter(db: Db, auth: Auth, now: () => Date) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  // Saldo, poin yang diperoleh bulan ini, dan progres tiap jenis tugas menuju poin berikutnya
  router.get(
    "/summary",
    asyncHandler(async (req, res) => {
      const userId = req.user!.id;
      const month = monthRange(wib(now()).monthKey);

      const [balance, earned, progress, tasks] = await Promise.all([
        db.pointLedger.aggregate({ _sum: { delta: true }, where: { userId } }),
        db.pointLedger.aggregate({
          _sum: { delta: true },
          where: { userId, reason: { in: ["REPORT", "VOID"] }, createdAt: { gte: month.start, lt: month.end } },
        }),
        db.taskProgress.findMany({ where: { userId } }),
        db.taskType.findMany({ where: { active: true }, orderBy: { sortOrder: "asc" } }),
      ]);

      const totals = new Map<number, number>(
        progress.map((p: { taskTypeId: number; totalQty: number }) => [p.taskTypeId, p.totalQty]),
      );
      res.json({
        balance: balance._sum.delta ?? 0,
        earnedThisMonth: earned._sum.delta ?? 0,
        progress: tasks.map((t: any) => {
          const total = totals.get(t.id) ?? 0;
          const remainder = total % t.qtyPerAward;
          return {
            taskTypeId: t.id,
            name: t.name,
            totalQty: total,
            qtyPerAward: t.qtyPerAward,
            pointsPerAward: t.pointsPerAward,
            remainder,
            untilNext: t.qtyPerAward - remainder,
          };
        }),
      });
    }),
  );

  return router;
}
