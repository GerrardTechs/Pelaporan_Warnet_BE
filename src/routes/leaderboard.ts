import { Router } from "express";
import { z } from "zod";
import type { Db } from "../db";
import { asyncHandler } from "../http";
import { monthRange, wib } from "../lib/time";
import type { Auth } from "../middleware/auth";

const querySchema = z.object({
  period: z.enum(["month", "all"]).default("month"),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export function leaderboardRouter(db: Db, auth: Auth, now: () => Date) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  // Peringkat berdasarkan poin yang DIPEROLEH (laporan, dikurangi pembatalan), bukan saldo.
  // Jadi menukar poin ke rewards tidak menurunkan peringkat, dan refund tidak menaikkannya.
  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const q = querySchema.parse(req.query);
      const monthKey = wib(now()).monthKey;
      const range = monthRange(monthKey);

      const [users, groups] = await Promise.all([
        db.user.findMany({ where: { role: "STAFF", active: true }, select: { id: true, displayName: true } }),
        db.pointLedger.groupBy({
          by: ["userId"],
          where: {
            reason: { in: ["REPORT", "VOID"] },
            ...(q.period === "month" ? { createdAt: { gte: range.start, lt: range.end } } : {}),
          },
          _sum: { delta: true },
        }),
      ]);

      const score = new Map<number, number>(
        groups.map((g: { userId: number; _sum: { delta: number | null } }) => [g.userId, g._sum.delta ?? 0]),
      );
      const sorted = users
        .map((u: { id: number; displayName: string }) => ({ userId: u.id, name: u.displayName, points: score.get(u.id) ?? 0 }))
        .sort((a: { points: number; name: string }, b: { points: number; name: string }) => b.points - a.points || a.name.localeCompare(b.name));

      // Skor sama = peringkat sama (1, 1, 3)
      const items = sorted.slice(0, q.limit).map((row: { userId: number; name: string; points: number }, i: number) => ({
        rank: sorted.findIndex((r: { points: number }) => r.points === row.points) + 1,
        ...row,
        isMe: row.userId === req.user!.id,
      }));
      res.json({ period: q.period, monthKey: q.period === "month" ? monthKey : null, items });
    }),
  );

  return router;
}
