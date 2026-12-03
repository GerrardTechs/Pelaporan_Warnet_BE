import { wibDateTime } from "../lib/time";

export interface ShiftLite {
  id: number;
  dayOfWeek: number;
  startMinute: number;
  endMinute: number;
  isFrontGuard: boolean;
}

// Shift yang boleh dipakai absen sekarang: hari ini, dari (mulai - earlyMinutes) sampai selesai.
// Kalau ada lebih dari satu, pilih yang sudah mulai dan paling baru; kalau belum ada yang mulai, yang paling awal.
export function resolveShift(shifts: ShiftLite[], dayOfWeek: number, minute: number, earlyMinutes: number) {
  const open = shifts.filter(
    (s) => s.dayOfWeek === dayOfWeek && minute >= s.startMinute - earlyMinutes && minute < s.endMinute,
  );
  if (open.length === 0) return null;
  const started = open.filter((s) => minute >= s.startMinute).sort((a, b) => b.startMinute - a.startMinute);
  if (started.length > 0) return started[0];
  return open.sort((a, b) => a.startMinute - b.startMinute)[0];
}

export function isLate(shift: ShiftLite, minute: number, graceMinutes: number) {
  return minute > shift.startMinute + graceMinutes;
}

// Absen yang lupa di-check-out ditutup otomatis pada jam selesai shift-nya
// (atau pada jam check-in kalau tidak punya shift dan sudah lewat hari).
export function autoCloseTime(
  open: { dateKey: string; shiftId: number | null; checkInAt: Date },
  shifts: ShiftLite[],
  now: Date,
  todayKey: string,
): Date | null {
  const shift = open.shiftId === null ? undefined : shifts.find((s) => s.id === open.shiftId);
  if (shift) {
    const end = wibDateTime(open.dateKey, shift.endMinute);
    if (end <= now) return end.getTime() < open.checkInAt.getTime() ? open.checkInAt : end;
    return null;
  }
  return open.dateKey !== todayKey ? open.checkInAt : null;
}
