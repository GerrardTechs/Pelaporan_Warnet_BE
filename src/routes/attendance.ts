import { Router } from "express";
import { z } from "zod";
import { config } from "../config";
import type { Db } from "../db";
import { asyncHandler, HttpError } from "../http";
import { hhmm, wib } from "../lib/time";
import type { Auth } from "../middleware/auth";
import { assertWithinSite } from "../services/geofence";
import { autoCloseTime, isLate, resolveShift } from "../services/shiftRules";

const geoSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(100_000), // meter, dari navigator.geolocation
});

const shiftView = (s: { id: number; startMinute: number; endMinute: number; isFrontGuard: boolean }) => ({
  id: s.id,
  start: hhmm(s.startMinute),
  end: hhmm(s.endMinute),
  isFrontGuard: s.isFrontGuard,
});

export function attendanceRouter(db: Db, auth: Auth, now: () => Date) {
  const router = Router();
  router.use(auth.requireAuth, auth.requirePasswordChanged);

  // Data untuk dashboard: absen yang sedang berjalan, shift sekarang, jumlah hari absen bulan ini
  router.get(
    "/status",
    asyncHandler(async (req, res) => {
      const at = now();
      const t = wib(at);
      const userId = req.user!.id;

      const [shifts, open, monthRows] = await Promise.all([
        db.shift.findMany({ where: { userId } }),
        db.attendance.findFirst({ where: { userId, checkOutAt: null }, orderBy: { id: "desc" } }),
        db.attendance.findMany({
          where: { userId, dateKey: { startsWith: t.monthKey } },
          select: { dateKey: true },
        }),
      ]);

      const stillOpen = open && autoCloseTime(open, shifts, at, t.dateKey) === null ? open : null;
      const current = resolveShift(shifts, t.dayOfWeek, t.minuteOfDay, config.SHIFT_EARLY_MINUTES);

      res.json({
        daysThisMonth: new Set(monthRows.map((r: { dateKey: string }) => r.dateKey)).size,
        checkedIn: stillOpen
          ? { id: stillOpen.id, checkInAt: stillOpen.checkInAt, status: stillOpen.status }
          : null,
        currentShift: current ? shiftView(current) : null,
        hasSchedule: shifts.length > 0,
      });
    }),
  );

  router.post(
    "/check-in",
    asyncHandler(async (req, res) => {
      const { lat, lng, accuracy } = geoSchema.parse(req.body);
      const userId = req.user!.id;
      const at = now();
      const t = wib(at);

      // 1. Geofence
      const site = await db.siteSetting.findUnique({ where: { id: 1 } });
      assertWithinSite(site, { lat, lng, accuracy });

      // 2. Jadwal: user yang punya jadwal hanya bisa absen di dalam jendela shift-nya
      const shifts = await db.shift.findMany({ where: { userId } });
      const shift = shifts.length
        ? resolveShift(shifts, t.dayOfWeek, t.minuteOfDay, config.SHIFT_EARLY_MINUTES)
        : null;
      if (shifts.length > 0 && !shift) {
        throw new HttpError(403, "Sekarang bukan jam jaga kamu", "OUTSIDE_SHIFT");
      }

      // 3. Absen lama yang lupa check-out ditutup otomatis; kalau masih sah berjalan, tolak
      const open = await db.attendance.findFirst({ where: { userId, checkOutAt: null }, orderBy: { id: "desc" } });
      if (open) {
        const closeAt = autoCloseTime(open, shifts, at, t.dateKey);
        if (closeAt === null) {
          throw new HttpError(409, "Kamu sudah absen. Check-out dulu.", "ALREADY_CHECKED_IN");
        }
        await db.attendance.update({ where: { id: open.id }, data: { checkOutAt: closeAt } });
      }
      if (shift) {
        const dup = await db.attendance.findFirst({ where: { userId, dateKey: t.dateKey, shiftId: shift.id } });
        if (dup) throw new HttpError(409, "Kamu sudah absen untuk shift ini", "ALREADY_CHECKED_IN");
      }

      const status = shift && isLate(shift, t.minuteOfDay, config.SHIFT_LATE_GRACE_MINUTES) ? "LATE" : "ON_TIME";
      const attendance = await db.attendance.create({
        data: {
          userId,
          dateKey: t.dateKey,
          shiftId: shift?.id ?? null,
          checkInAt: at,
          checkInLat: lat,
          checkInLng: lng,
          checkInAccuracy: accuracy,
          status,
        },
      });

      res.status(201).json({
        attendance: { id: attendance.id, checkInAt: attendance.checkInAt, status },
        shift: shift ? shiftView(shift) : null,
      });
    }),
  );

  router.post(
    "/check-out",
    asyncHandler(async (req, res) => {
      const at = now();
      const open = await db.attendance.findFirst({
        where: { userId: req.user!.id, checkOutAt: null },
        orderBy: { id: "desc" },
      });
      if (!open) throw new HttpError(404, "Kamu belum absen", "NOT_CHECKED_IN");

      await db.attendance.update({ where: { id: open.id }, data: { checkOutAt: at } });
      res.json({
        ok: true,
        checkOutAt: at,
        durationMinutes: Math.max(0, Math.round((at.getTime() - open.checkInAt.getTime()) / 60_000)),
      });
    }),
  );

  return router;
}
