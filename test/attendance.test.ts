import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "file:./test.db";
process.env.JWT_SECRET = "x".repeat(40);

// 2026-12-02 adalah hari Rabu (dayOfWeek = 3). WIB = UTC+7.
const wibAt = (hhmm: string, date = "2026-12-02") => new Date(`${date}T${hhmm}:00+07:00`);

describe("fungsi murni", () => {
  it("wib(), wibDateTime(), hhmm()", async () => {
    const { wib, wibDateTime, hhmm } = await import("../src/lib/time");
    assert.deepEqual(wib(new Date("2026-12-02T17:30:00Z")), {
      dateKey: "2026-12-03", monthKey: "2026-12", dayOfWeek: 4, minuteOfDay: 30,
    });
    assert.equal(wibDateTime("2026-12-02", 1440).toISOString(), "2026-12-02T17:00:00.000Z");
    assert.equal(hhmm(570), "09:30");
  });

  it("haversine", async () => {
    const { haversineMeters } = await import("../src/lib/geo");
    assert.equal(haversineMeters(-5.4, 105.26, -5.4, 105.26), 0);
    const d = haversineMeters(0, 0, 0.001, 0);
    assert.ok(d > 110 && d < 112, String(d));
  });

  it("resolveShift & isLate", async () => {
    const { resolveShift, isLate } = await import("../src/services/shiftRules");
    const mk = (id: number, s: number, e: number) => ({ id, dayOfWeek: 3, startMinute: s, endMinute: e, isFrontGuard: true });
    const xiu = [mk(1, 570, 1170), mk(3, 1320, 1440)];
    assert.equal(resolveShift(xiu, 3, 540, 30)?.id, 1); // 09:00, dalam jendela awal
    assert.equal(resolveShift(xiu, 3, 530, 30), null); // 08:50, terlalu awal
    assert.equal(resolveShift(xiu, 3, 1200, 30), null); // 20:00, jeda antar shift
    assert.equal(resolveShift(xiu, 3, 1300, 30)?.id, 3); // 21:40
    assert.equal(resolveShift(xiu, 4, 600, 30), null); // hari lain
    assert.equal(isLate(mk(1, 1170, 1320), 1180, 10), false);
    assert.equal(isLate(mk(1, 1170, 1320), 1181, 10), true);
  });
});

describe("absen + geofence + admin site (tanpa database sungguhan)", () => {
  let baseUrl = "";
  let close: () => void;
  let clock = wibAt("19:40");
  const cookies: Record<string, string> = {};

  // state fake db
  let attendances: any[] = [];
  let site: any = null;
  const SITE = { id: 1, name: "Warnet", lat: -5.4, lng: 105.26, radiusM: 50 };
  const HERE = { lat: -5.4, lng: 105.26, accuracy: 10 };

  const call = (who: string, path: string, method = "GET", json?: unknown) =>
    fetch(baseUrl + path, {
      method,
      headers: { "content-type": "application/json", cookie: cookies[who] },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
  const checkIn = (who: string, body: object = HERE) => call(who, "/attendance/check-in", "POST", body);

  before(async () => {
    const { hashPassword } = await import("../src/auth/password");
    const { createApp } = await import("../src/app");

    const pw = await hashPassword("password123");
    const mkUser = (id: number, username: string, role = "STAFF") => ({
      id, username, displayName: username, passwordHash: pw, role, mustChangePassword: false, active: true,
    });
    const users = [mkUser(1, "fafa"), mkUser(2, "xiuxiu"), mkUser(3, "erin"), mkUser(4, "admin", "ADMIN")];

    const shifts: any[] = [];
    for (let d = 0; d <= 6; d++) {
      shifts.push(
        { id: 100 + d, userId: 1, dayOfWeek: d, startMinute: 1170, endMinute: 1320, isFrontGuard: true },
        { id: 200 + d, userId: 2, dayOfWeek: d, startMinute: 570, endMinute: 1170, isFrontGuard: true },
        { id: 300 + d, userId: 2, dayOfWeek: d, startMinute: 1320, endMinute: 1440, isFrontGuard: true },
      );
    }

    const matches = (row: any, where: any = {}) =>
      Object.entries(where).every(([k, v]: [string, any]) =>
        v !== null && typeof v === "object" && "startsWith" in v ? String(row[k]).startsWith(v.startsWith) : row[k] === v,
      );
    const pick = (row: any, select?: any) =>
      select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row };

    const db: any = {
      user: {
        findUnique: async ({ where, select }: any) => {
          const u = users.find((x: any) => (where.id !== undefined ? x.id === where.id : x.username === where.username));
          return u ? pick(u, select) : null;
        },
      },
      shift: { findMany: async ({ where }: any) => shifts.filter((s) => matches(s, where)) },
      siteSetting: {
        findUnique: async () => site,
        upsert: async ({ update, create }: any) => (site = site ? { ...site, ...update } : { ...create }),
      },
      attendance: {
        findFirst: async ({ where }: any) => [...attendances].reverse().find((a) => matches(a, where)) ?? null,
        findMany: async ({ where, select }: any) => attendances.filter((a) => matches(a, where)).map((a) => pick(a, select)),
        create: async ({ data }: any) => {
          const row = { id: attendances.length + 1, checkOutAt: null, ...data };
          attendances.push(row);
          return row;
        },
        update: async ({ where, data }: any) => Object.assign(attendances.find((a) => a.id === where.id), data),
      },
    };

    const server = createApp({ db, loginMaxAttempts: 50, now: () => clock }).listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();

    for (const u of users) {
      const res = await fetch(baseUrl + "/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: u.username, password: "password123" }),
      });
      cookies[u.username] = (res.headers.get("set-cookie") ?? "").split(";")[0];
    }
  });
  after(() => close());
  beforeEach(() => {
    attendances = [];
    site = { ...SITE };
    clock = wibAt("19:40");
  });

  it("lokasi warnet belum diatur -> 503", async () => {
    site = null;
    const res = await checkIn("fafa");
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "SITE_NOT_CONFIGURED");
  });

  it("geofence: terlalu jauh -> 403, akurasi buruk -> 422, input salah -> 400", async () => {
    const far = await checkIn("fafa", { lat: -5.401, lng: 105.26, accuracy: 10 }); // ~111 m
    assert.equal(far.status, 403);
    assert.equal((await far.json()).code, "OUTSIDE_GEOFENCE");

    const bad = await checkIn("fafa", { ...HERE, accuracy: 80 });
    assert.equal(bad.status, 422);
    assert.equal((await bad.json()).code, "LOW_ACCURACY");

    assert.equal((await checkIn("fafa", { lat: "x" })).status, 400);
  });

  it("jadwal: di luar jam -> 403; dalam jendela awal -> ON_TIME; telat -> LATE", async () => {
    clock = wibAt("18:00");
    const early = await checkIn("fafa");
    assert.equal(early.status, 403);
    assert.equal((await early.json()).code, "OUTSIDE_SHIFT");

    clock = wibAt("19:05"); // 25 menit sebelum shift
    const ok = await checkIn("fafa");
    assert.equal(ok.status, 201);
    const body = await ok.json();
    assert.equal(body.attendance.status, "ON_TIME");
    assert.equal(body.shift.start, "19:30");

    attendances = [];
    clock = wibAt("19:45");
    assert.equal((await (await checkIn("fafa")).json()).attendance.status, "LATE");
  });

  it("tidak bisa absen dua kali; check-out lalu check-out lagi -> 404", async () => {
    assert.equal((await checkIn("fafa")).status, 201);
    const dup = await checkIn("fafa");
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).code, "ALREADY_CHECKED_IN");

    clock = wibAt("21:00");
    const out = await call("fafa", "/attendance/check-out", "POST");
    assert.equal(out.status, 200);
    assert.equal((await out.json()).durationMinutes, 80);

    assert.equal((await call("fafa", "/attendance/check-out", "POST")).status, 404);
    // shift yang sama di hari yang sama tidak bisa diulang
    assert.equal((await checkIn("fafa")).status, 409);
  });

  it("user tanpa jadwal (Erin) tidak bisa absen sampai punya shift", async () => {
    clock = wibAt("03:00");
    const res = await checkIn("erin");
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "OUTSIDE_SHIFT");
    assert.equal(attendances.length, 0);
  });

  it("lupa check-out shift pagi: ditutup otomatis di jam selesai shift saat absen shift malam", async () => {
    clock = wibAt("10:00");
    assert.equal((await checkIn("xiuxiu")).status, 201);

    clock = wibAt("21:50");
    const res = await checkIn("xiuxiu");
    assert.equal(res.status, 201);
    assert.equal(attendances[0].checkOutAt.toISOString(), wibAt("19:30").toISOString());
    assert.equal(attendances[1].shiftId, 303);
  });

  it("status: jumlah hari unik bulan ini + shift sekarang", async () => {
    clock = wibAt("09:35", "2026-12-01");
    await checkIn("xiuxiu");
    await call("xiuxiu", "/attendance/check-out", "POST");
    clock = wibAt("09:35");
    await checkIn("xiuxiu");
    // baris bulan lain tidak dihitung
    attendances.push({ id: 99, userId: 2, dateKey: "2026-11-30", shiftId: 200, checkOutAt: new Date() });

    clock = wibAt("12:00");
    const body = await (await call("xiuxiu", "/attendance/status")).json();
    assert.equal(body.daysThisMonth, 2);
    assert.equal(body.checkedIn.status, "ON_TIME");
    assert.equal(body.currentShift.start, "09:30");
    assert.equal(body.hasSchedule, true);
  });

  it("admin: atur lokasi; staf ditolak; input salah ditolak; /site tidak membocorkan koordinat", async () => {
    const body = { lat: -5.41, lng: 105.27, radiusM: 30 };
    assert.equal((await call("fafa", "/admin/site", "PUT", body)).status, 403);
    assert.equal((await call("admin", "/admin/site", "PUT", { ...body, lat: 200 })).status, 400);
    assert.equal((await call("admin", "/admin/site", "PUT", { ...body, radiusM: 5 })).status, 400);

    const ok = await call("admin", "/admin/site", "PUT", body);
    assert.equal(ok.status, 200);
    assert.equal(site.radiusM, 30);

    const pub = await (await call("fafa", "/site")).json();
    assert.deepEqual(pub, { name: "Warnet", radiusM: 30, configured: true });
  });
});