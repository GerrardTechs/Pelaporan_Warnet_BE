import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Db } from "../db";
import { asyncHandler, HttpError } from "../http";
import type { Auth } from "../middleware/auth";
import { sendToUser, type PushPayload, type PushSender } from "../services/notifier";

const createSchema = z.object({ rewardId: z.coerce.number().int().positive() });
const patchSchema = z.object({ status: z.enum(["DONE", "CANCELLED"]) });
const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.coerce.number().int().positive().optional(),
  status: z.enum(["PENDING", "DONE", "CANCELLED"]).optional(),
  userId: z.coerce.number().int().positive().optional(),
});

export function redemptionsRouter(db: Db, auth: Auth, push: PushSender | null, now: () => Date) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  // Notifikasi hanya pelengkap: kegagalan push tidak boleh menggagalkan penukaran
  const notify = async (userIds: number[], payload: PushPayload) => {
    if (!push) return;
    for (const id of userIds) {
      try {
        await sendToUser(db, push, id, payload);
      } catch (err) {
        console.error("Gagal mengirim notifikasi penukaran:", err);
      }
    }
  };

  // Tukar poin dengan reward. Status PENDING sampai admin memberikan jam main / jajannya.
  router.post(
    "/",
    asyncHandler(async (req, res) => {
      const { rewardId } = createSchema.parse(req.body);
      const me = req.user!;

      const reward = await db.reward.findUnique({ where: { id: rewardId } });
      if (!reward || !reward.active) throw new HttpError(404, "Reward tidak ditemukan", "REWARD_NOT_FOUND");

      let created;
      try {
        // Serializable: dua penukaran bersamaan tidak bisa sama-sama lolos cek saldo
        created = await db.$transaction(
          async (tx: Prisma.TransactionClient) => {
            const agg = await tx.pointLedger.aggregate({ _sum: { delta: true }, where: { userId: me.id } });
            const balance = agg._sum.delta ?? 0;
            if (balance < reward.costPoints) {
              throw new HttpError(422, `Poin belum cukup (${balance} dari ${reward.costPoints})`, "INSUFFICIENT_POINTS");
            }
            const redemption = await tx.redemption.create({
              data: { userId: me.id, rewardId: reward.id, costPoints: reward.costPoints },
            });
            await tx.pointLedger.create({
              data: { userId: me.id, delta: -reward.costPoints, reason: "REDEEM", refId: redemption.id, note: reward.label },
            });
            return { redemption, balanceAfter: balance - reward.costPoints };
          },
          { isolationLevel: "Serializable" },
        );
      } catch (err) {
        if ((err as { code?: string }).code === "P2034") {
          throw new HttpError(409, "Terjadi bentrok data, coba lagi", "CONFLICT");
        }
        throw err;
      }

      const admins = await db.user.findMany({ where: { role: "ADMIN", active: true }, select: { id: true } });
      await notify(
        admins.map((a: { id: number }) => a.id),
        { title: "Penukaran poin baru", body: `${me.displayName} menukar ${reward.label} (${reward.costPoints} poin).`, tag: `redeem-${created.redemption.id}`, url: "/" },
      );

      res.status(201).json({
        redemption: {
          id: created.redemption.id,
          reward: reward.label,
          costPoints: reward.costPoints,
          status: created.redemption.status,
          createdAt: created.redemption.createdAt,
        },
        balance: created.balanceAfter,
      });
    }),
  );

  // Staf melihat penukaran miliknya, admin melihat semua (filter ?status= dan ?userId=)
  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const me = req.user!;
      const q = listSchema.parse(req.query);
      if (me.role !== "ADMIN" && q.userId !== undefined && q.userId !== me.id) {
        throw new HttpError(403, "Tidak punya akses", "FORBIDDEN");
      }
      const userId = me.role === "ADMIN" ? q.userId : me.id;

      const rows = await db.redemption.findMany({
        where: {
          ...(userId !== undefined ? { userId } : {}),
          ...(q.status ? { status: q.status } : {}),
          ...(q.cursor ? { id: { lt: q.cursor } } : {}),
        },
        orderBy: { id: "desc" },
        take: q.limit + 1,
        include: { reward: { select: { label: true, category: true } }, user: { select: { displayName: true } } },
      });
      const page = rows.slice(0, q.limit);
      res.json({
        items: page.map((r: any) => ({
          id: r.id,
          user: r.user.displayName,
          reward: r.reward.label,
          category: r.reward.category,
          costPoints: r.costPoints,
          status: r.status,
          createdAt: r.createdAt,
          resolvedAt: r.resolvedAt,
        })),
        nextCursor: rows.length > q.limit ? page[page.length - 1].id : null,
      });
    }),
  );

  // Admin: DONE (sudah diberikan) atau CANCELLED. Pemilik: boleh membatalkan miliknya selama masih PENDING.
  router.patch(
    "/:id",
    asyncHandler(async (req, res) => {
      const me = req.user!;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, "Penukaran tidak ditemukan");
      const { status } = patchSchema.parse(req.body);

      const found = await db.redemption.findUnique({ where: { id }, include: { reward: { select: { label: true } } } });
      if (!found || (found.userId !== me.id && me.role !== "ADMIN")) throw new HttpError(404, "Penukaran tidak ditemukan");
      if (status === "DONE" && me.role !== "ADMIN") throw new HttpError(403, "Hanya admin yang bisa menyelesaikan penukaran", "FORBIDDEN");
      if (found.status !== "PENDING") throw new HttpError(409, "Penukaran ini sudah diproses", "ALREADY_RESOLVED");

      await db.$transaction(async (tx: Prisma.TransactionClient) => {
        // Update bersyarat: hanya satu permintaan yang bisa mengubah PENDING, jadi refund tidak bisa dobel
        const updated = await tx.redemption.updateMany({
          where: { id, status: "PENDING" },
          data: { status, resolvedAt: now() },
        });
        if (updated.count !== 1) throw new HttpError(409, "Penukaran ini sudah diproses", "ALREADY_RESOLVED");
        if (status === "CANCELLED") {
          await tx.pointLedger.create({
            data: { userId: found.userId, delta: found.costPoints, reason: "REFUND", refId: id, note: `Batal: ${found.reward.label}` },
          });
        }
      });

      if (me.role === "ADMIN" && found.userId !== me.id) {
        await notify([found.userId], {
          title: status === "DONE" ? "Penukaran selesai" : "Penukaran dibatalkan",
          body:
            status === "DONE"
              ? `${found.reward.label} sudah diproses.`
              : `${found.reward.label} dibatalkan, ${found.costPoints} poin dikembalikan.`,
          tag: `redeem-${id}`,
          url: "/",
        });
      }
      res.json({ ok: true, status });
    }),
  );

  return router;
}
