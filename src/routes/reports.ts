import { Router } from "express";
import multer from "multer";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { config } from "../config";
import type { Db } from "../db";
import { asyncHandler, HttpError } from "../http";
import { detectImageType } from "../lib/image";
import { wib } from "../lib/time";
import type { Auth } from "../middleware/auth";
import { assertWithinSite } from "../services/geofence";
import { awardedPoints } from "../services/points";
import { autoCloseTime } from "../services/shiftRules";
import type { PhotoStorage } from "../storage/photoStorage";

const MAX_QTY = 100;

const bodySchema = z.object({
  taskTypeId: z.coerce.number().int().positive(),
  quantity: z.coerce.number().int().min(1).max(MAX_QTY).optional(),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  accuracy: z.coerce.number().min(0).max(100_000),
});

const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.coerce.number().int().positive().optional(),
  userId: z.coerce.number().int().positive().optional(),
});

export function reportsRouter(db: Db, auth: Auth, storage: PhotoStorage | null, now: () => Date) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.MAX_PHOTO_MB * 1024 * 1024, files: 1, fields: 10 },
  });

  // Lapor kebersihan: foto + jenis tugas + jumlah + lokasi
  router.post(
    "/",
    upload.single("photo"),
    asyncHandler(async (req, res) => {
      if (!storage) throw new HttpError(503, "Penyimpanan foto belum diaktifkan di server", "STORAGE_DISABLED");
      const userId = req.user!.id;
      const at = now();
      const t = wib(at);

      const body = bodySchema.parse(req.body);

      const image = req.file ? detectImageType(req.file.buffer) : null;
      if (!req.file) throw new HttpError(400, "Foto wajib dilampirkan", "PHOTO_REQUIRED");
      if (!image) throw new HttpError(400, "File harus berupa foto JPG, PNG, atau WebP", "INVALID_IMAGE");

      // Geofence dicek lagi pada saat foto dikirim
      const site = await db.siteSetting.findUnique({ where: { id: 1 } });
      const distanceM = assertWithinSite(site, body);

      // Harus sedang absen (dan shift-nya belum lewat)
      const [open, shifts] = await Promise.all([
        db.attendance.findFirst({ where: { userId, checkOutAt: null }, orderBy: { id: "desc" } }),
        db.shift.findMany({ where: { userId } }),
      ]);
      if (!open || autoCloseTime(open, shifts, at, t.dateKey) !== null) {
        throw new HttpError(403, "Absen dulu sebelum melapor kebersihan", "NOT_CHECKED_IN");
      }

      const task = await db.taskType.findUnique({ where: { id: body.taskTypeId } });
      if (!task || !task.active) throw new HttpError(404, "Jenis kebersihan tidak ditemukan", "TASK_NOT_FOUND");

      if (!task.allowsQuantity && body.quantity !== undefined && body.quantity !== 1) {
        throw new HttpError(400, "Jenis tugas ini tidak memakai jumlah", "QUANTITY_NOT_ALLOWED");
      }
      const quantity = task.allowsQuantity ? (body.quantity ?? 1) : 1;

      // Cegah dobel kirim (tombol ketekan dua kali)
      if (config.REPORT_COOLDOWN_SECONDS > 0) {
        const since = new Date(at.getTime() - config.REPORT_COOLDOWN_SECONDS * 1000);
        const recent = await db.cleaningReport.findFirst({
          where: { userId, taskTypeId: task.id, capturedAt: { gte: since } },
        });
        if (recent) throw new HttpError(429, "Laporan jenis ini baru saja dikirim. Tunggu sebentar.", "TOO_FAST");
      }

      // Simpan foto dulu; kalau transaksi gagal, foto dibuang lagi
      const photoKey = await storage.save(req.file.buffer, image.ext, at);
      let outcome;
      try {
        outcome = await db.$transaction(async (tx: Prisma.TransactionClient) => {
          // Increment atomik: total yang dikembalikan konsisten walau ada dua laporan bersamaan
          const progress = await tx.taskProgress.upsert({
            where: { userId_taskTypeId: { userId, taskTypeId: task.id } },
            create: { userId, taskTypeId: task.id, totalQty: quantity },
            update: { totalQty: { increment: quantity } },
          });
          const points = awardedPoints(progress.totalQty - quantity, quantity, task.qtyPerAward, task.pointsPerAward);
          const report = await tx.cleaningReport.create({
            data: {
              userId,
              attendanceId: open.id,
              taskTypeId: task.id,
              quantity,
              photoPath: photoKey,
              lat: body.lat,
              lng: body.lng,
              accuracy: body.accuracy,
              distanceM,
              pointsAwarded: points,
              capturedAt: at,
            },
          });
          if (points > 0) {
            await tx.pointLedger.create({
              data: { userId, delta: points, reason: "REPORT", refId: report.id, note: task.name },
            });
          }
          return { report, points, totalQty: progress.totalQty };
        });
      } catch (err) {
        await storage.delete(photoKey).catch(() => {});
        throw err;
      }

      const balance = await db.pointLedger.aggregate({ _sum: { delta: true }, where: { userId } });
      const remainder = outcome.totalQty % task.qtyPerAward;
      res.status(201).json({
        report: {
          id: outcome.report.id,
          task: task.name,
          quantity,
          pointsAwarded: outcome.points,
          capturedAt: at,
          distanceM: Math.round(distanceM),
        },
        progress: { totalQty: outcome.totalQty, qtyPerAward: task.qtyPerAward, remainder, untilNext: task.qtyPerAward - remainder },
        balance: balance._sum.delta ?? 0,
      });
    }),
  );

  // Riwayat: staf melihat miliknya sendiri, admin melihat semua (bisa difilter ?userId=)
  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const me = req.user!;
      const q = listSchema.parse(req.query);
      if (me.role !== "ADMIN" && q.userId !== undefined && q.userId !== me.id) {
        throw new HttpError(403, "Tidak punya akses", "FORBIDDEN");
      }
      const userId = me.role === "ADMIN" ? q.userId : me.id;

      const rows = await db.cleaningReport.findMany({
        where: { ...(userId !== undefined ? { userId } : {}), ...(q.cursor ? { id: { lt: q.cursor } } : {}) },
        orderBy: { id: "desc" },
        take: q.limit + 1,
        include: { taskType: { select: { name: true } }, user: { select: { displayName: true } } },
      });
      const page = rows.slice(0, q.limit);
      res.json({
        items: page.map((r: any) => ({
          id: r.id,
          user: r.user.displayName,
          task: r.taskType.name,
          quantity: r.quantity,
          pointsAwarded: r.pointsAwarded,
          voided: r.voidedAt !== null && r.voidedAt !== undefined,
          voidReason: r.voidReason ?? null,
          capturedAt: r.capturedAt,
          lat: r.lat,
          lng: r.lng,
          distanceM: r.distanceM === null ? null : Math.round(r.distanceM),
          photoUrl: `/reports/${r.id}/photo`,
        })),
        nextCursor: rows.length > q.limit ? page[page.length - 1].id : null,
      });
    }),
  );

  // Admin membatalkan laporan yang mencurigakan: poin yang berasal dari laporan itu ditarik kembali.
  // Saldo bisa menjadi negatif kalau poinnya sudah ditukar; akan terlunasi dari laporan berikutnya.
  router.post(
    "/:id/void",
    auth.requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, "Laporan tidak ditemukan");
      const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).parse(req.body);

      const report = await db.cleaningReport.findUnique({ where: { id }, include: { taskType: true } });
      if (!report) throw new HttpError(404, "Laporan tidak ditemukan");
      if (report.voidedAt) throw new HttpError(409, "Laporan ini sudah dibatalkan", "ALREADY_VOIDED");

      const outcome = await db.$transaction(async (tx: Prisma.TransactionClient) => {
        const updated = await tx.cleaningReport.updateMany({
          where: { id, voidedAt: null },
          data: { voidedAt: now(), voidReason: reason, voidedById: req.user!.id },
        });
        if (updated.count !== 1) throw new HttpError(409, "Laporan ini sudah dibatalkan", "ALREADY_VOIDED");

        // Kurangi progres, lalu tarik poin yang "dikontribusikan" jumlah itu. Dengan begitu total poin
        // selalu sama dengan floor(progres / N) x P, bukan sekadar poin yang tercatat di laporan ini.
        const progress = await tx.taskProgress.update({
          where: { userId_taskTypeId: { userId: report.userId, taskTypeId: report.taskTypeId } },
          data: { totalQty: { decrement: report.quantity } },
        });
        const reversed = awardedPoints(progress.totalQty, report.quantity, report.taskType.qtyPerAward, report.taskType.pointsPerAward);
        if (reversed > 0) {
          await tx.pointLedger.create({
            data: { userId: report.userId, delta: -reversed, reason: "VOID", refId: id, note: `Dibatalkan: ${reason}` },
          });
        }
        return { reversed, totalQty: progress.totalQty };
      });

      res.json({ ok: true, pointsReversed: outcome.reversed, progressTotal: outcome.totalQty });
    }),
  );

  // Foto hanya bisa dilihat pemiliknya dan admin
  router.get(
    "/:id/photo",
    asyncHandler(async (req, res, next) => {
      if (!storage) throw new HttpError(503, "Penyimpanan foto belum diaktifkan di server", "STORAGE_DISABLED");
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, "Foto tidak ditemukan");

      const report = await db.cleaningReport.findUnique({ where: { id }, select: { userId: true, photoPath: true } });
      const me = req.user!;
      if (!report || (report.userId !== me.id && me.role !== "ADMIN")) throw new HttpError(404, "Foto tidak ditemukan");

      const photo = await storage.open(report.photoPath);
      if (!photo) throw new HttpError(404, "Foto tidak ditemukan");

      res.setHeader("Content-Type", photo.contentType);
      res.setHeader("Content-Length", String(photo.size));
      res.setHeader("Cache-Control", "private, max-age=86400");
      // Helmet default "same-origin" memblokir <img> dari frontend di origin lain (mis. port dev berbeda)
      res.setHeader("Cross-Origin-Resource-Policy", "same-site");
      photo.stream.on("error", next);
      photo.stream.pipe(res);
    }),
  );

  return router;
}
