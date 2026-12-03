import { hhmm, wib, wibDateTime } from "../lib/time";

export interface NotifyShift {
  id: number;
  userId: number;
  dayOfWeek: number;
  startMinute: number;
  endMinute: number;
  handoffToId: number | null;
  ownerName: string;
  handoffName: string | null;
}

export type NotificationType = "ENDING_SOON" | "ENDED" | "HANDOFF_START" | "OVERDUE_5" | "OVERDUE_10";

export interface DueNotification {
  userId: number;
  shiftId: number;
  dateKey: string; // tanggal WIB hari shift tersebut
  type: NotificationType;
  payload: { title: string; body: string; tag: string; url: string };
}

export const ENDING_SOON_MINUTES = 15;
export const OVERDUE_REMINDERS = [
  { type: "OVERDUE_5", minutes: 5 },
  { type: "OVERDUE_10", minutes: 10 },
] as const;

/**
 * Notifikasi apa saja yang jatuh tempo pada waktu `at`. Fungsi murni, tanpa DB.
 *
 * - 15 menit sebelum selesai : pemilik shift (kalau sedang absen)
 * - tepat selesai           : pemilik shift (kalau sedang absen) + penerus shift (selalu)
 * - +5 dan +10 menit        : pengingat ke pemilik shift selama belum check-out
 *
 * Notifikasi dianggap jatuh tempo dari waktunya sampai `catchUpMinutes` sesudahnya, jadi tick yang
 * terlambat atau server yang baru restart masih mengirimnya. Pengiriman ganda dicegah NotificationLog.
 * `checkedIn` berisi "userId:shiftId:dateKey" untuk absen yang belum di-check-out.
 */
export function dueNotifications(opts: {
  shifts: NotifyShift[];
  at: Date;
  checkedIn: Set<string>;
  catchUpMinutes?: number;
}): DueNotification[] {
  const { shifts, at, checkedIn, catchUpMinutes = 5 } = opts;
  const out: DueNotification[] = [];

  // Hari ini dan kemarin: shift yang selesai 24:00 jatuh tempo pada 00:00 hari berikutnya
  const days = [wib(at), wib(new Date(at.getTime() - 24 * 60 * 60 * 1000))];

  for (const day of days) {
    for (const s of shifts.filter((x) => x.dayOfWeek === day.dayOfWeek)) {
      const endAt = wibDateTime(day.dateKey, s.endMinute).getTime();
      const active = checkedIn.has(`${s.userId}:${s.id}:${day.dateKey}`);
      const endLabel = hhmm(s.endMinute);
      const next = s.handoffName;

      const push = (offsetMin: number, userId: number, type: NotificationType, title: string, body: string) => {
        const lateBy = (at.getTime() - (endAt + offsetMin * 60_000)) / 60_000;
        if (lateBy < 0 || lateBy >= catchUpMinutes) return;
        out.push({ userId, shiftId: s.id, dateKey: day.dateKey, type, payload: { title, body, tag: `shift-${s.id}`, url: "/" } });
      };

      if (active) {
        push(
          -ENDING_SOON_MINUTES,
          s.userId,
          "ENDING_SOON",
          "Shift hampir selesai",
          next
            ? `Shift kamu selesai ${ENDING_SOON_MINUTES} menit lagi (${endLabel}). Siap-siap serah terima ke ${next}.`
            : `Shift kamu selesai ${ENDING_SOON_MINUTES} menit lagi (${endLabel}). Siap-siap menutup shift.`,
        );
        push(
          0,
          s.userId,
          "ENDED",
          "Shift sudah selesai",
          next
            ? `Jam jaga kamu sudah selesai. Gantian dengan ${next} sekarang, lalu check-out.`
            : "Jam jaga kamu sudah selesai. Jangan lupa check-out.",
        );
        for (const r of OVERDUE_REMINDERS) {
          push(
            r.minutes,
            s.userId,
            r.type,
            "Segera check-out",
            next
              ? `Shift kamu sudah lewat ${r.minutes} menit. Gantian dengan ${next} dan check-out.`
              : `Shift kamu sudah lewat ${r.minutes} menit. Check-out sekarang.`,
          );
        }
      }
      if (s.handoffToId !== null) {
        push(0, s.handoffToId, "HANDOFF_START", "Giliran kamu jaga", `${s.ownerName} sudah selesai jaga. Giliran kamu jaga depan sekarang.`);
      }
    }
  }
  return out;
}
