// Indonesia (WIB) = UTC+7 tanpa DST, jadi cukup pakai offset tetap.
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

const pad = (n: number) => String(n).padStart(2, "0");

export interface WibParts {
  dateKey: string; // YYYY-MM-DD
  monthKey: string; // YYYY-MM
  dayOfWeek: number; // 0 = Minggu ... 6 = Sabtu
  minuteOfDay: number; // 0..1439
}

export function wib(date: Date): WibParts {
  const d = new Date(date.getTime() + WIB_OFFSET_MS);
  const monthKey = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  return {
    dateKey: `${monthKey}-${pad(d.getUTCDate())}`,
    monthKey,
    dayOfWeek: d.getUTCDay(),
    minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

// Tanggal WIB (YYYY-MM-DD) + menit dari 00:00 -> Date (UTC). Menit 1440 = 00:00 hari berikutnya.
export function wibDateTime(dateKey: string, minute: number): Date {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, minute) - WIB_OFFSET_MS);
}

export function hhmm(minute: number): string {
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

// Rentang satu bulan WIB: [awal bulan ini, awal bulan berikutnya)
export function monthRange(monthKey: string): { start: Date; end: Date } {
  const [y, m] = monthKey.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
  return { start: wibDateTime(`${monthKey}-01`, 0), end: wibDateTime(`${next}-01`, 0) };
}
