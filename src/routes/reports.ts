import crypto from "node:crypto";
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

const geo = {
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  accuracy: z.coerce.number().min(0).max(100_000),
};
const startSchema = z.object({ taskTypeId: z.coerce.number().int().positive(), ...geo });
const completeSchema = z.object({ quantity: z.coerce.number().int().min(1).max(MAX_QTY).optional(), ...geo });
const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.coerce.number().int().positive().optional(),
  userId: z.coerce.number().int().positive().optional(),
  status: z.enum(["IN_PROGRESS", "COMPLETED"]).optional(),
});

function readImage(file: { buffer: Buffer } | undefined) {
  if (!file) throw new HttpError(400, "Foto wajib dilampirkan", "PHOTO_REQUIRED");
  const type = detectImageType(file.buffer);
  if (!type) throw new HttpError(400, "File harus berupa foto JPG, PNG, atau WebP", "INVALID_IMAGE");
  return { buffer: file.buffer, type, sha: crypto.createHash("sha256").update(file.buffer).digest("hex") };
}

const parseId = (raw: string) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, "Laporan tidak ditemukan");
  return id;
};

export function reportsRouter(db: Db, auth: Auth, storage: PhotoStorage | null, now: () => Date) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  // Satu foto per request, jadi tiap request jauh di bawah batas body ~4,5 MB fungsi Vercel
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.MAX_PHOTO_MB * 1024 * 1024, files: 1, fields: 10 },
  });

  const requireStorage = () => {
    if (!storage) throw new HttpError(503, "Penyimpanan foto belum diaktifkan di server", "STORAGE_DISABLED");
    return storage;
  };

  const isExpired = (r: { capturedAt: Date }, at: Date) =>
    at.getTime() - r.capturedAt.getTime() > config.REPORT_OPEN_HOURS * 3_600_000;

  // Absen yang sedang berjalan dan shift-nya belum lewat
  const activeAttendance = async (userId: number, at: Date, todayKey: string) => {
    const [open, shifts] = await Promise.all([
      db.attendance.findFirst({ where: { userId, checkOutAt: null }, orderBy: { id: "desc" } }),
      db.shift.findMany({ where: { userId } }),
    ]);
    return open && autoCloseTime(open, shifts, at, todayKey) === null ? open : null;
  };

  // Foto yang sama persis (byte demi byte) tidak boleh dipakai ulang, baik sebagai foto sebelum maupun sesudah
  const assertPhotoUnused = async (sha: string) => {
    const dup = await db.cleaningReport.findFirst({
      where: { OR: [{ photoBeforeSha: sha }, { photoAfterSha: sha }] },
      select: { id: true },
    });
    if (dup) throw new HttpError(400, "Foto ini sudah pernah dipakai. Ambil foto baru langsung dari kamera.", "PHOTO_REUSED");
  };

  // ---------- Tahap 1: mulai, foto SEBELUM ----------
  router.post(
    "/",
    upload.single("photo"),
    asyncHandler(async (req, res) => {
      const store = requireStorage();
      const userId = req.user!.id;
      const at = now();
      const t = wib(at);

      const body = startSchema.parse(req.body);
      const photo = readImage(req.file);

      const site = await db.siteSetting.findUnique({ where: { id: 1 } });
      const distanceM = assertWithinSite(site, body);

      const attendance = await activeAttendance(userId, at, t.dateKey);
      if (!attendance) throw new HttpError(403, "Absen dulu sebelum melapor kebersihan", "NOT_CHECKED_IN");

      const task = await db.taskType.findUnique({ where: { id: body.taskTypeId } });
      if (!task || !task.active) throw new HttpError(404, "Jenis kebersihan tidak ditemukan", "TASK_NOT_FOUND");

      // Satu laporan terbuka per jenis tugas. Yang kedaluwarsa dibuang otomatis.
      const open = await db.cleaningReport.findFirst({ where: { userId, taskTypeId: task.id, status: "IN_PROGRESS" } });
      if (open) {
        if (!isExpired(open, at)) {
          throw new HttpError(409, `Masih ada laporan "${task.name}" yang belum diselesaikan`, "OPEN_REPORT_EXISTS");
        }
        await db.cleaningReport.delete({ where: { id: open.id } });
        await store.delete(open.photoBeforePath).catch(() => {});
      }

      await assertPhotoUnused(photo.sha);

      const key = await store.save(photo.buffer, photo.type.ext, at);
      let report;
      try {
        report = await db.cleaningReport.create({
          data: {
            userId,
            attendanceId: attendance.id,
            taskTypeId: task.id,
            status: "IN_PROGRESS",
            photoBeforePath: key,
            photoBeforeSha: photo.sha,
            lat: body.lat,
            lng: body.lng,
            accuracy: body.accuracy,
            distanceM,
            capturedAt: at,
          },
        });
      } catch (err) {
        await store.delete(key).catch(() => {});
        throw err;
      }

      res.status(201).json({
        report: { id: report.id, task: task.name, status: "IN_PROGRESS", startedAt: at, distanceM: Math.round(distanceM) },
      });
    }),
  );

  // ---------- Tahap 2: selesai, foto SESUDAH, poin diberikan ----------
  router.post(
    "/:id/complete",
    upload.single("photo"),
    asyncHandler(async (req, res) => {
      const store = requireStorage();
      const userId = req.user!.id;
      const at = now();
      const id = parseId(req.params.id);

      const report = await db.cleaningReport.findUnique({ where: { id }, include: { taskType: true } });
      if (!report || report.userId !== userId) throw new HttpError(404, "Laporan tidak ditemukan");
      if (report.status !== "IN_PROGRESS") throw new HttpError(409, "Laporan ini sudah diselesaikan", "ALREADY_COMPLETED");
      if (isExpired(report, at)) {
        throw new HttpError(410, "Laporan ini kedaluwarsa. Batalkan lalu mulai lagi.", "REPORT_EXPIRED");
      }

      const body = completeSchema.parse(req.body);
      const photo = readImage(req.file);

      const site = await db.siteSetting.findUnique({ where: { id: 1 } });
      const distanceM = assertWithinSite(site, body);

      const elapsed = Math.floor((at.getTime() - report.capturedAt.getTime()) / 1000);
      if (elapsed < config.REPORT_MIN_DURATION_SECONDS) {
        throw new HttpError(
          429,
          `Tunggu ${config.REPORT_MIN_DURATION_SECONDS - elapsed} detik lagi sebelum foto sesudah`,
          "TOO_FAST",
        );
      }

      const task = report.taskType;
      if (task.allowsQuantity && body.quantity === undefined) {
        throw new HttpError(400, "Jumlah wajib diisi untuk jenis tugas ini", "QUANTITY_REQUIRED");
      }
      if (!task.allowsQuantity && body.quantity !== undefined && body.quantity !== 1) {
        throw new HttpError(400, "Jenis tugas ini tidak memakai jumlah", "QUANTITY_NOT_ALLOWED");
      }
      const quantity = task.allowsQuantity ? body.quantity! : 1;

      if (photo.sha === report.photoBeforeSha) {
        throw new HttpError(400, "Foto sesudah tidak boleh sama dengan foto sebelum", "SAME_PHOTO");
      }
      await assertPhotoUnused(photo.sha);

      // Simpan foto dulu; kalau transaksi gagal, foto dibuang lagi
      const key = await store.save(photo.buffer, photo.type.ext, at);
      let outcome;
      try {
        outcome = await db.$transaction(async (tx: Prisma.TransactionClient) => {
          // Penjaga: hanya satu permintaan yang bisa mengubah IN_PROGRESS menjadi COMPLETED
          const guard = await tx.cleaningReport.updateMany({
            where: { id, userId, status: "IN_PROGRESS" },
            data: {
              status: "COMPLETED",
              quantity,
              photoAfterPath: key,
              photoAfterSha: photo.sha,
              afterLat: body.lat,
              afterLng: body.lng,
              afterAccuracy: body.accuracy,
              afterDistanceM: distanceM,
              completedAt: at,
            },
          });
          if (guard.count !== 1) throw new HttpError(409, "Laporan ini sudah diselesaikan", "ALREADY_COMPLETED");

          // Increment atomik: total yang dikembalikan konsisten walau ada dua laporan bersamaan
          const progress = await tx.taskProgress.upsert({
            where: { userId_taskTypeId: { userId, taskTypeId: task.id } },
            create: { userId, taskTypeId: task.id, totalQty: quantity },
            update: { totalQty: { increment: quantity } },
          });
          const points = awardedPoints(progress.totalQty - quantity, quantity, task.qtyPerAward, task.pointsPerAward);
          if (points > 0) {
            await tx.cleaningReport.update({ where: { id }, data: { pointsAwarded: points } });
            await tx.pointLedger.create({
              data: { userId, delta: points, reason: "REPORT", refId: id, note: task.name },
            });
          }
          return { points, totalQty: progress.totalQty };
        });
      } catch (err) {
        await store.delete(key).catch(() => {});
        throw err;
      }

      const balance = await db.pointLedger.aggregate({ _sum: { delta: true }, where: { userId } });
      const remainder = outcome.totalQty % task.qtyPerAward;
      res.json({
        report: {
          id,
          task: task.name,
          status: "COMPLETED",
          quantity,
          pointsAwarded: outcome.points,
          startedAt: report.capturedAt,
          completedAt: at,
          durationSeconds: elapsed,
        },
        progress: { totalQty: outcome.totalQty, qtyPerAward: task.qtyPerAward, remainder, untilNext: task.qtyPerAward - remainder },
        balance: balance._sum.delta ?? 0,
      });
    }),
  );

  // Batalkan laporan yang belum selesai (salah pilih tugas, tidak jadi dibersihkan, dll.)
  router.delete(
    "/:id",
    asyncHandler(async (req, res) => {
      const id = parseId(req.params.id);
      const report = await db.cleaningReport.findUnique({
        where: { id },
        select: { userId: true, status: true, photoBeforePath: true },
      });
      if (!report || report.userId !== req.user!.id) throw new HttpError(404, "Laporan tidak ditemukan");
      if (report.status !== "IN_PROGRESS") {
        throw new HttpError(409, "Laporan yang sudah selesai tidak bisa dibatalkan. Minta admin membatalkannya.", "NOT_IN_PROGRESS");
      }
      await db.cleaningReport.delete({ where: { id } });
      await storage?.delete(report.photoBeforePath).catch(() => {});
      res.json({ ok: true });
    }),
  );

  // Riwayat: staf melihat miliknya sendiri, admin melihat semua (bisa difilter ?userId= dan ?status=)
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
        where: {
          ...(userId !== undefined ? { userId } : {}),
          ...(q.status ? { status: q.status } : {}),
          ...(q.cursor ? { id: { lt: q.cursor } } : {}),
        },
        orderBy: { id: "desc" },
        take: q.limit + 1,
        include: { taskType: { select: { name: true } }, user: { select: { displayName: true } } },
      });
      const page = rows.slice(0, q.limit);
      const secs = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));
      res.json({
        items: page.map((r: any) => ({
          id: r.id,
          user: r.user.displayName,
          task: r.taskType.name,
          status: r.status,
          quantity: r.quantity,
          pointsAwarded: r.pointsAwarded,
          voided: r.voidedAt !== null && r.voidedAt !== undefined,
          voidReason: r.voidReason ?? null,
          startedAt: r.capturedAt,
          completedAt: r.completedAt ?? null,
          durationSeconds: r.completedAt ? secs(r.capturedAt, r.completedAt) : null,
          before: { lat: r.lat, lng: r.lng, distanceM: r.distanceM === null ? null : Math.round(r.distanceM) },
          after: r.photoAfterPath
            ? { lat: r.afterLat, lng: r.afterLng, distanceM: r.afterDistanceM === null ? null : Math.round(r.afterDistanceM) }
            : null,
          photoBeforeUrl: `/reports/${r.id}/photo/before`,
          photoAfterUrl: r.photoAfterPath ? `/reports/${r.id}/photo/after` : null,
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
      const id = parseId(req.params.id);
      const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).parse(req.body);

      const report = await db.cleaningReport.findUnique({ where: { id }, include: { taskType: true } });
      if (!report) throw new HttpError(404, "Laporan tidak ditemukan");
      if (report.voidedAt) throw new HttpError(409, "Laporan ini sudah dibatalkan", "ALREADY_VOIDED");
      if (report.status !== "COMPLETED") {
        throw new HttpError(409, "Laporan ini belum selesai, belum ada poin yang bisa ditarik", "NOT_COMPLETED");
      }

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

  // Foto hanya bisa dilihat pemiliknya dan admin. kind = before | after
  router.get(
    "/:id/photo/:kind",
    asyncHandler(async (req, res, next) => {
      const store = requireStorage();
      const id = parseId(req.params.id);
      const kind = req.params.kind;
      if (kind !== "before" && kind !== "after") throw new HttpError(404, "Foto tidak ditemukan");

      const report = await db.cleaningReport.findUnique({
        where: { id },
        select: { userId: true, photoBeforePath: true, photoAfterPath: true },
      });
      const me = req.user!;
      if (!report || (report.userId !== me.id && me.role !== "ADMIN")) throw new HttpError(404, "Foto tidak ditemukan");

      const key = kind === "before" ? report.photoBeforePath : report.photoAfterPath;
      if (!key) throw new HttpError(404, "Foto tidak ditemukan");
      const photo = await store.open(key);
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
