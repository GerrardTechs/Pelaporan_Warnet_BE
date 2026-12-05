// Database tiruan di memori untuk tes. Hanya mendukung method dan operator yang dipakai aplikasi.
// Perilaku niat: mirip Prisma (id otomatis, null untuk kolom kosong, relasi yang di-include).

type Row = Record<string, any>;

export function createFakeDb(clock: () => Date) {
  const state = {
    users: [] as Row[],
    shifts: [] as Row[],
    site: { id: 1, name: "Warnet", lat: -5.4, lng: 105.26, radiusM: 50 } as Row | null,
    tasks: [] as Row[],
    rewards: [] as Row[],
    attendances: [] as Row[],
    reports: [] as Row[],
    progress: [] as Row[],
    ledger: [] as Row[],
    redemptions: [] as Row[],
    subs: [] as Row[],
    logs: [] as Row[],
    txError: null as (Error & { code?: string }) | null, // dilempar sekali oleh $transaction berikutnya
  };

  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]: [string, any]) => {
      if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
      if (v !== null && typeof v === "object" && !(v instanceof Date)) {
        return Object.entries(v).every(([op, val]: [string, any]) =>
          op === "in" ? val.includes(row[k])
            : op === "gte" ? row[k] >= val
            : op === "gt" ? row[k] > val
            : op === "lt" ? row[k] < val
            : op === "startsWith" ? String(row[k]).startsWith(val)
            : false);
      }
      return row[k] === v;
    });
  const pick = (row: Row, select?: Row) =>
    select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row };
  // Seperti autoincrement Postgres: id tidak dipakai ulang walau baris dihapus
  const counters = new WeakMap<Row[], number>();
  const nextId = (rows: Row[]) => {
    const next = Math.max(counters.get(rows) ?? 0, rows.reduce((m, r) => Math.max(m, r.id ?? 0), 0)) + 1;
    counters.set(rows, next);
    return next;
  };
  const byIdDesc = (a: Row, b: Row) => b.id - a.id;

  const withReport = (r: Row) => ({
    ...r,
    taskType: state.tasks.find((t) => t.id === r.taskTypeId),
    user: { displayName: state.users.find((u) => u.id === r.userId)?.displayName },
  });
  const withRedemption = (r: Row) => ({
    ...r,
    reward: state.rewards.find((x) => x.id === r.rewardId),
    user: { displayName: state.users.find((u) => u.id === r.userId)?.displayName },
  });

  const db: any = {
    user: {
      findUnique: async ({ where, select }: any) => {
        const u = state.users.find((x) => (where.id !== undefined ? x.id === where.id : x.username === where.username));
        return u ? pick(u, select) : null;
      },
      findMany: async ({ where, select }: any) => state.users.filter((u) => matches(u, where)).map((u) => pick(u, select)),
    },
    siteSetting: { findUnique: async () => state.site },
    shift: {
      findMany: async ({ where }: any = {}) =>
        state.shifts.filter((s) => matches(s, where)).map((s) => ({
          ...s,
          user: { displayName: state.users.find((u) => u.id === s.userId)?.displayName },
          handoffTo: s.handoffToId ? { displayName: state.users.find((u) => u.id === s.handoffToId)?.displayName } : null,
        })),
    },
    notificationLog: {
      create: async ({ data }: any) => {
        const dup = state.logs.some((l) => ["userId", "shiftId", "dateKey", "type"].every((k) => l[k] === data[k]));
        if (dup) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        const row = { id: nextId(state.logs), ...data };
        state.logs.push(row);
        return row;
      },
    },
    attendance: {
      findMany: async ({ where, select }: any) => state.attendances.filter((a) => matches(a, where)).map((a) => pick(a, select)),
      findFirst: async ({ where }: any) => [...state.attendances].reverse().find((a) => matches(a, where)) ?? null,
    },
    taskType: {
      findUnique: async ({ where }: any) => state.tasks.find((t) => t.id === where.id) ?? null,
      findMany: async ({ where }: any) => state.tasks.filter((t) => matches(t, where)),
    },
    reward: {
      findUnique: async ({ where }: any) => state.rewards.find((r) => r.id === where.id) ?? null,
      findMany: async ({ where }: any) => state.rewards.filter((r) => matches(r, where)),
    },
    taskProgress: {
      findMany: async ({ where }: any) => state.progress.filter((p) => matches(p, where)),
      upsert: async ({ where, create, update }: any) => {
        const { userId, taskTypeId } = where.userId_taskTypeId;
        const found = state.progress.find((p) => p.userId === userId && p.taskTypeId === taskTypeId);
        if (found) { found.totalQty += update.totalQty.increment; return { ...found }; }
        const row = { id: nextId(state.progress), ...create };
        state.progress.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const { userId, taskTypeId } = where.userId_taskTypeId;
        const found = state.progress.find((p) => p.userId === userId && p.taskTypeId === taskTypeId);
        if (!found) throw Object.assign(new Error("not found"), { code: "P2025" });
        if (data.totalQty?.decrement) found.totalQty -= data.totalQty.decrement;
        return { ...found };
      },
    },
    cleaningReport: {
      create: async ({ data }: any) => {
        const row = {
          id: nextId(state.reports), status: "COMPLETED", quantity: 1, pointsAwarded: 0,
          photoAfterPath: null, photoAfterSha: null, photoBeforeSha: null, completedAt: null,
          voidedAt: null, voidReason: null, voidedById: null, ...data,
        };
        state.reports.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const r = state.reports.find((x) => x.id === where.id);
        if (!r) throw Object.assign(new Error("not found"), { code: "P2025" });
        return Object.assign(r, data);
      },
      delete: async ({ where }: any) => {
        const i = state.reports.findIndex((x) => x.id === where.id);
        if (i < 0) throw Object.assign(new Error("not found"), { code: "P2025" });
        return state.reports.splice(i, 1)[0];
      },
      findFirst: async ({ where }: any) => state.reports.find((r) => matches(r, where)) ?? null,
      findUnique: async ({ where, select }: any) => {
        const r = state.reports.find((x) => x.id === where.id);
        return r ? (select ? pick(r, select) : withReport(r)) : null;
      },
      findMany: async ({ where, take }: any) =>
        state.reports.filter((r) => matches(r, where)).sort(byIdDesc).slice(0, take).map(withReport),
      updateMany: async ({ where, data }: any) => {
        const rows = state.reports.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    pointLedger: {
      create: async ({ data }: any) => {
        const row = { id: nextId(state.ledger), createdAt: clock(), ...data };
        state.ledger.push(row);
        return row;
      },
      aggregate: async ({ where }: any) => {
        const rows = state.ledger.filter((l) => matches(l, where));
        return { _sum: { delta: rows.length ? rows.reduce((s, l) => s + l.delta, 0) : null } };
      },
      groupBy: async ({ where }: any) => {
        const sums = new Map<number, number>();
        for (const l of state.ledger.filter((x) => matches(x, where))) sums.set(l.userId, (sums.get(l.userId) ?? 0) + l.delta);
        return [...sums].map(([userId, delta]) => ({ userId, _sum: { delta } }));
      },
    },
    redemption: {
      create: async ({ data }: any) => {
        const row = { id: nextId(state.redemptions), status: "PENDING", createdAt: clock(), resolvedAt: null, ...data };
        state.redemptions.push(row);
        return row;
      },
      findUnique: async ({ where }: any) => {
        const r = state.redemptions.find((x) => x.id === where.id);
        return r ? withRedemption(r) : null;
      },
      findMany: async ({ where, take }: any) =>
        state.redemptions.filter((r) => matches(r, where)).sort(byIdDesc).slice(0, take).map(withRedemption),
      updateMany: async ({ where, data }: any) => {
        const rows = state.redemptions.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    pushSubscription: {
      findMany: async ({ where }: any) => state.subs.filter((s) => matches(s, where)),
      delete: async ({ where }: any) => { state.subs = state.subs.filter((s) => s.id !== where.id); },
    },
    $transaction: async (fn: any) => {
      if (state.txError) { const e = state.txError; state.txError = null; throw e; }
      // Transaksi sungguhan membatalkan semua perubahan kalau gagal; tiruan ini meniru dengan snapshot.
      const before = { r: structuredClone(state.reports), p: structuredClone(state.progress), l: structuredClone(state.ledger), d: structuredClone(state.redemptions) };
      try {
        return await fn(db);
      } catch (err) {
        state.reports = before.r; state.progress = before.p; state.ledger = before.l; state.redemptions = before.d;
        throw err;
      }
    },
  };

  return { db, state };
}
