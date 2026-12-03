import type { Db } from "../db";
import { dueNotifications, type NotifyShift } from "../services/handoff";
import { sendToUser, type PushSender } from "../services/notifier";

interface Deps {
  db: Db;
  sender: PushSender;
  now?: () => Date;
  catchUpMinutes?: number;
}

// Satu putaran pengecekan. Aman dijalankan berulang: NotificationLog (unik) memastikan tiap notifikasi hanya sekali.
export async function runTick({ db, sender, now = () => new Date(), catchUpMinutes }: Deps) {
  const at = now();

  const [rows, open] = await Promise.all([
    db.shift.findMany({
      include: { user: { select: { displayName: true } }, handoffTo: { select: { displayName: true } } },
    }),
    db.attendance.findMany({
      where: { checkOutAt: null },
      select: { userId: true, shiftId: true, dateKey: true },
    }),
  ]);

  const shifts: NotifyShift[] = rows.map((s: any) => ({
    id: s.id,
    userId: s.userId,
    dayOfWeek: s.dayOfWeek,
    startMinute: s.startMinute,
    endMinute: s.endMinute,
    handoffToId: s.handoffToId,
    ownerName: s.user.displayName,
    handoffName: s.handoffTo?.displayName ?? null,
  }));
  const checkedIn = new Set<string>(
    open
      .filter((a: { shiftId: number | null }) => a.shiftId !== null)
      .map((a: { userId: number; shiftId: number | null; dateKey: string }) => `${a.userId}:${a.shiftId}:${a.dateKey}`),
  );

  let sent = 0;
  for (const due of dueNotifications({ shifts, at, checkedIn, catchUpMinutes })) {
    // Klaim dulu, baru kirim: kalau sudah pernah diklaim (unique violation) berarti sudah terkirim
    try {
      await db.notificationLog.create({
        data: { userId: due.userId, shiftId: due.shiftId, dateKey: due.dateKey, type: due.type },
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") continue;
      throw err;
    }
    try {
      const res = await sendToUser(db, sender, due.userId, due.payload);
      if (res.delivered > 0) sent++;
    } catch (err) {
      console.error("Gagal mengirim notifikasi:", err);
    }
  }
  return { due: sent };
}

export function startScheduler(deps: Deps, intervalMs = 30_000) {
  let running = false;
  const tick = async () => {
    if (running) return; // jangan tumpang tindih
    running = true;
    try {
      await runTick(deps);
    } catch (err) {
      console.error("Scheduler error:", err);
    } finally {
      running = false;
    }
  };
  void tick(); // langsung jalan saat start, menutup notifikasi yang terlewat saat server mati sebentar
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}
