import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, it } from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "file:./test.db";
process.env.JWT_SECRET = "x".repeat(40);

const wibAt = (hhmm: string, date = "2026-12-02") => new Date(`${date}T${hhmm}:00+07:00`); // Rabu

describe("fungsi murni", () => {
  it("awardedPoints: akumulatif dan tidak ada yang hilang", async () => {
    const { awardedPoints: p } = await import("../src/services/points");
    assert.equal(p(0, 1, 2, 1), 0); // sampah: baru 1 dari 2
    assert.equal(p(1, 1, 2, 1), 1); // genap 2 -> 1 poin
    assert.equal(p(0, 25, 25, 5), 5); // 25 komputer -> 5 poin
    assert.equal(p(0, 10, 25, 5), 0);
    assert.equal(p(10, 15, 25, 5), 5); // 10 + 15 = 25
    assert.equal(p(24, 2, 25, 5), 5);
    assert.equal(p(0, 60, 25, 5), 10); // lewat dua kelipatan
    assert.equal(p(8, 1, 9, 3), 3); // PS: laporan ke-9
    assert.equal(p(9, 1, 9, 3), 0);
    assert.equal(p(0, 1, 1, 5), 5); // kasur lantai atas: tiap laporan
    assert.equal(p(0, 0, 2, 1), 0);
  });

  it("detectImageType membaca isi file, bukan nama", async () => {
    const { detectImageType: d } = await import("../src/lib/image");
    assert.equal(d(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]))?.ext, "jpg");
    assert.equal(d(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))?.ext, "png");
    assert.equal(d(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]))?.ext, "webp");
    assert.equal(d(Buffer.from("<?php echo 1; ?>")), null);
    assert.equal(d(Buffer.alloc(0)), null);
  });

  it("DiskPhotoStorage: simpan, buka, hapus, dan menolak key berbahaya", async () => {
    const { DiskPhotoStorage } = await import("../src/storage/photoStorage");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "warnet-"));
    try {
      const store = new DiskPhotoStorage(dir);
      const data = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
      const key = await store.save(data, "jpg", new Date("2026-12-02T00:00:00Z"));
      assert.match(key, /^2026\/12\/[0-9a-f-]{36}\.jpg$/);

      const opened = await store.open(key);
      assert.equal(opened?.contentType, "image/jpeg");
      assert.equal(opened?.size, data.length);
      const chunks: Buffer[] = [];
      for await (const c of opened!.stream) chunks.push(c as Buffer);
      assert.deepEqual(Buffer.concat(chunks), data);

      for (const bad of ["../../etc/passwd", "/etc/passwd", "2026/12/../../x.jpg", "2026/12/abc.jpg", ""]) {
        assert.equal(await store.open(bad), null, bad);
      }
      await store.delete(key);
      assert.equal(await store.open(key), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lapor kebersihan (tanpa database sungguhan)", () => {
  let baseUrl = "";
  let baseUrlNoStorage = "";
  let close: () => void;
  let clock = wibAt("20:00");
  const cookies: Record<string, string> = {};

  // ---- state fake db ----
  let reports: any[] = [];
  let ledger: any[] = [];
  let progress: any[] = [];
  let attendances: any[] = [];
  let failTx = false;
  const site = { id: 1, name: "Warnet", lat: -5.4, lng: 105.26, radiusM: 50 };
  const tasks = [
    { id: 1, slug: "tempat-sampah", name: "Tempat sampah", allowsQuantity: false, qtyPerAward: 2, pointsPerAward: 1, active: true, sortOrder: 0 },
    { id: 2, slug: "meja-komputer", name: "Meja komputer", allowsQuantity: true, qtyPerAward: 25, pointsPerAward: 5, active: true, sortOrder: 1 },
    { id: 3, slug: "tempat-ps", name: "Tempat PS", allowsQuantity: false, qtyPerAward: 9, pointsPerAward: 3, active: true, sortOrder: 2 },
    { id: 4, slug: "lama", name: "Tugas lama", allowsQuantity: false, qtyPerAward: 1, pointsPerAward: 1, active: false, sortOrder: 3 },
  ];

  // ---- storage di memori ----
  const files = new Map<string, Buffer>();
  let fileSeq = 0;
  const storage = {
    save: async (data: Buffer, ext: string) => {
      const key = `mem/${++fileSeq}.${ext}`;
      files.set(key, data);
      return key;
    },
    open: async (key: string) => {
      const data = files.get(key);
      return data ? { stream: Readable.from([data]), contentType: "image/jpeg", size: data.length } : null;
    },
    delete: async (key: string) => { files.delete(key); },
  };

  const jpeg = (size = 2000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size, 7)]);
  const HERE = { lat: "-5.4", lng: "105.26", accuracy: "10" };

  const send = (who: string, fields: Record<string, string>, photo: Buffer | null = jpeg(), url = baseUrl) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    if (photo) fd.append("photo", new Blob([new Uint8Array(photo)], { type: "image/jpeg" }), "foto.jpg");
    return fetch(url + "/reports", { method: "POST", headers: { cookie: cookies[who] ?? "" }, body: fd });
  };
  const get = (who: string, p: string) => fetch(baseUrl + p, { headers: { cookie: cookies[who] ?? "" } });
  const advance = (seconds = 60) => { clock = new Date(clock.getTime() + seconds * 1000); };

  before(async () => {
    const { hashPassword } = await import("../src/auth/password");
    const { createApp } = await import("../src/app");

    const pw = await hashPassword("password123");
    const mk = (id: number, username: string, role = "STAFF") => ({
      id, username, displayName: username, passwordHash: pw, role, mustChangePassword: false, active: true,
    });
    const users = [mk(1, "fafa"), mk(2, "xiuxiu"), mk(3, "admin", "ADMIN")];
    const shifts = Array.from({ length: 7 }, (_, d) => ({
      id: 100 + d, userId: 1, dayOfWeek: d, startMinute: 1170, endMinute: 1320, isFrontGuard: true,
    }));

    const matches = (row: any, where: any = {}) =>
      Object.entries(where).every(([k, v]: [string, any]) => {
        if (v !== null && typeof v === "object" && !(v instanceof Date)) {
          return Object.entries(v).every(([op, val]: [string, any]) =>
            op === "in" ? val.includes(row[k]) : op === "gte" ? row[k] >= val : op === "gt" ? row[k] > val : op === "lt" ? row[k] < val
              : op === "startsWith" ? String(row[k]).startsWith(val) : false);
        }
        return row[k] === v;
      });
    const pick = (row: any, select?: any) =>
      select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row };
    const withRelations = (r: any) => ({
      ...r,
      taskType: { name: tasks.find((t) => t.id === r.taskTypeId)!.name },
      user: { displayName: users.find((u) => u.id === r.userId)!.displayName },
    });

    const db: any = {
      user: { findUnique: async ({ where, select }: any) => {
        const u = users.find((x) => (where.id !== undefined ? x.id === where.id : x.username === where.username));
        return u ? pick(u, select) : null;
      } },
      siteSetting: { findUnique: async () => site },
      shift: { findMany: async ({ where }: any) => shifts.filter((s) => matches(s, where)) },
      attendance: { findFirst: async ({ where }: any) => [...attendances].reverse().find((a) => matches(a, where)) ?? null },
      taskType: {
        findUnique: async ({ where }: any) => tasks.find((t) => t.id === where.id) ?? null,
        findMany: async ({ where }: any) => tasks.filter((t) => matches(t, where)),
      },
      taskProgress: {
        findMany: async ({ where }: any) => progress.filter((p) => matches(p, where)),
        upsert: async ({ where, create, update }: any) => {
          const { userId, taskTypeId } = where.userId_taskTypeId;
          const found = progress.find((p) => p.userId === userId && p.taskTypeId === taskTypeId);
          if (found) { found.totalQty += update.totalQty.increment; return { ...found }; }
          const row = { id: progress.length + 1, ...create };
          progress.push(row);
          return { ...row };
        },
      },
      cleaningReport: {
        create: async ({ data }: any) => { const row = { id: reports.length + 1, ...data }; reports.push(row); return row; },
        findFirst: async ({ where }: any) => reports.find((r) => matches(r, where)) ?? null,
        findUnique: async ({ where, select }: any) => {
          const r = reports.find((x) => x.id === where.id);
          return r ? pick(r, select) : null;
        },
        findMany: async ({ where, take }: any) =>
          reports.filter((r) => matches(r, where)).sort((a, b) => b.id - a.id).slice(0, take).map(withRelations),
      },
      pointLedger: {
        create: async ({ data }: any) => { const row = { id: ledger.length + 1, createdAt: clock, ...data }; ledger.push(row); return row; },
        aggregate: async ({ where }: any) => {
          const rows = ledger.filter((l) => matches(l, where));
          return { _sum: { delta: rows.length ? rows.reduce((s, l) => s + l.delta, 0) : null } };
        },
      },
      $transaction: async (fn: any) => {
        if (failTx) { failTx = false; throw new Error("boom"); }
        return fn(db);
      },
    };

    const a = createApp({ db, loginMaxAttempts: 50, now: () => clock, storage }).listen(0);
    const b = createApp({ db, loginMaxAttempts: 50, now: () => clock, storage: null }).listen(0);
    baseUrl = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
    baseUrlNoStorage = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
    close = () => { a.close(); b.close(); };

    for (const u of users) {
      for (const [url, suffix] of [[baseUrl, ""], [baseUrlNoStorage, ":nostorage"]] as const) {
        const res = await fetch(url + "/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: u.username, password: "password123" }),
        });
        cookies[u.username + suffix] = (res.headers.get("set-cookie") ?? "").split(";")[0];
      }
    }
  });
  after(() => close());
  beforeEach(() => {
    reports = []; ledger = []; progress = []; files.clear(); fileSeq = 0; failTx = false;
    clock = wibAt("20:00");
    attendances = [
      { id: 1, userId: 1, dateKey: "2026-12-02", shiftId: 103, checkInAt: wibAt("19:35"), checkOutAt: null },
      { id: 2, userId: 2, dateKey: "2026-12-02", shiftId: null, checkInAt: wibAt("09:00"), checkOutAt: null },
    ];
  });

  it("wajib login; wajib sudah absen", async () => {
    assert.equal((await send("nobody", { taskTypeId: "1", ...HERE })).status, 401);
    const res = await send("admin", { taskTypeId: "1", ...HERE }); // admin tidak punya absen
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "NOT_CHECKED_IN");
    assert.equal(files.size, 0);
  });

  it("shift sudah lewat (lupa check-out) -> tidak bisa lapor", async () => {
    clock = wibAt("22:30");
    const res = await send("fafa", { taskTypeId: "1", ...HERE });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "NOT_CHECKED_IN");
  });

  it("sampah: laporan ke-1 belum dapat poin, ke-2 dapat 1 poin", async () => {
    const first = await send("fafa", { taskTypeId: "1", ...HERE });
    assert.equal(first.status, 201);
    const a = await first.json();
    assert.equal(a.report.pointsAwarded, 0);
    assert.deepEqual(a.progress, { totalQty: 1, qtyPerAward: 2, remainder: 1, untilNext: 1 });
    assert.equal(a.balance, 0);
    assert.equal(files.size, 1);
    assert.equal(reports[0].attendanceId, 1);
    assert.equal(reports[0].distanceM, 0);

    advance();
    const b = await (await send("fafa", { taskTypeId: "1", ...HERE })).json();
    assert.equal(b.report.pointsAwarded, 1);
    assert.equal(b.balance, 1);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].reason, "REPORT");
  });

  it("meja komputer: 25 unit = 5 poin; jumlah akumulatif antar laporan", async () => {
    const big = await (await send("fafa", { taskTypeId: "2", quantity: "25", ...HERE })).json();
    assert.equal(big.report.pointsAwarded, 5);
    advance();
    const ten = await (await send("fafa", { taskTypeId: "2", quantity: "10", ...HERE })).json();
    assert.equal(ten.report.pointsAwarded, 0);
    assert.equal(ten.progress.remainder, 10);
    advance();
    const fifteen = await (await send("fafa", { taskTypeId: "2", quantity: "15", ...HERE })).json();
    assert.equal(fifteen.report.pointsAwarded, 5);
    assert.equal(fifteen.balance, 10);
  });

  it("jumlah tidak dipakai untuk tugas tanpa jumlah", async () => {
    const res = await send("fafa", { taskTypeId: "1", quantity: "3", ...HERE });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "QUANTITY_NOT_ALLOWED");
    assert.equal(files.size, 0);
  });

  it("geofence: terlalu jauh 403, akurasi buruk 422; foto tidak tersimpan", async () => {
    const far = await send("fafa", { taskTypeId: "1", lat: "-5.401", lng: "105.26", accuracy: "10" });
    assert.equal(far.status, 403);
    assert.equal((await far.json()).code, "OUTSIDE_GEOFENCE");
    const bad = await send("fafa", { taskTypeId: "1", ...HERE, accuracy: "90" });
    assert.equal(bad.status, 422);
    assert.equal(files.size, 0);
    assert.equal(reports.length, 0);
  });

  it("validasi foto dan input", async () => {
    const text = await fetch(baseUrl + "/reports", {
      method: "POST",
      headers: { cookie: cookies.fafa },
      body: (() => {
        const fd = new FormData();
        for (const [k, v] of Object.entries({ taskTypeId: "1", ...HERE })) fd.append(k, v);
        fd.append("photo", new Blob(["<?php evil(); ?>"], { type: "image/jpeg" }), "foto.jpg");
        return fd;
      })(),
    });
    assert.equal(text.status, 400);
    assert.equal((await text.json()).code, "INVALID_IMAGE");

    const none = await send("fafa", { taskTypeId: "1", ...HERE }, null);
    assert.equal(none.status, 400);
    assert.equal((await none.json()).code, "PHOTO_REQUIRED");

    const huge = await send("fafa", { taskTypeId: "1", ...HERE }, jpeg(9 * 1024 * 1024));
    assert.equal(huge.status, 413);

    assert.equal((await send("fafa", { taskTypeId: "abc", ...HERE })).status, 400);
    assert.equal(files.size, 0);
  });

  it("jenis tugas tidak ada / nonaktif -> 404; kirim berulang cepat -> 429", async () => {
    assert.equal((await send("fafa", { taskTypeId: "99", ...HERE })).status, 404);
    assert.equal((await send("fafa", { taskTypeId: "4", ...HERE })).status, 404);

    assert.equal((await send("fafa", { taskTypeId: "3", ...HERE })).status, 201);
    const dup = await send("fafa", { taskTypeId: "3", ...HERE });
    assert.equal(dup.status, 429);
    assert.equal((await dup.json()).code, "TOO_FAST");
    assert.equal((await send("fafa", { taskTypeId: "1", ...HERE })).status, 201); // jenis lain tidak terblokir
  });

  it("transaksi gagal -> foto dibuang, tidak ada data setengah jadi", async () => {
    failTx = true;
    const res = await send("fafa", { taskTypeId: "1", ...HERE });
    assert.equal(res.status, 500);
    assert.equal(files.size, 0);
    assert.equal(reports.length, 0);
    assert.equal(ledger.length, 0);
  });

  it("server tanpa storage -> 503", async () => {
    const res = await send("fafa:nostorage", { taskTypeId: "1", ...HERE }, jpeg(), baseUrlNoStorage);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "STORAGE_DISABLED");
  });

  it("riwayat: staf hanya miliknya, admin semua, paginasi kursor", async () => {
    await send("fafa", { taskTypeId: "1", ...HERE });
    await send("xiuxiu", { taskTypeId: "1", ...HERE });
    advance();
    await send("fafa", { taskTypeId: "3", ...HERE });

    const mine = await (await get("fafa", "/reports")).json();
    assert.equal(mine.items.length, 2);
    assert.ok(mine.items.every((i: any) => i.user === "fafa"));
    assert.match(mine.items[0].photoUrl, /^\/reports\/\d+\/photo$/);

    assert.equal((await get("fafa", "/reports?userId=2")).status, 403);

    const all = await (await get("admin", "/reports")).json();
    assert.equal(all.items.length, 3);
    const onlyXiu = await (await get("admin", "/reports?userId=2")).json();
    assert.deepEqual(onlyXiu.items.map((i: any) => i.user), ["xiuxiu"]);

    const p1 = await (await get("admin", "/reports?limit=2")).json();
    assert.equal(p1.items.length, 2);
    assert.ok(p1.nextCursor);
    const p2 = await (await get("admin", `/reports?limit=2&cursor=${p1.nextCursor}`)).json();
    assert.equal(p2.items.length, 1);
    assert.equal(p2.nextCursor, null);
  });

  it("foto: hanya pemilik dan admin; header aman untuk <img> lintas origin dev", async () => {
    await send("fafa", { taskTypeId: "1", ...HERE }, jpeg(1234));
    const owner = await get("fafa", "/reports/1/photo");
    assert.equal(owner.status, 200);
    assert.equal(owner.headers.get("content-type"), "image/jpeg");
    assert.equal(owner.headers.get("cross-origin-resource-policy"), "same-site");
    assert.equal((await owner.arrayBuffer()).byteLength, 1234 + 4);

    assert.equal((await get("admin", "/reports/1/photo")).status, 200);
    assert.equal((await get("xiuxiu", "/reports/1/photo")).status, 404);
    assert.equal((await get("fafa", "/reports/999/photo")).status, 404);
    assert.equal((await get("fafa", "/reports/abc/photo")).status, 404);
    assert.equal((await get("nobody", "/reports/1/photo")).status, 401);
  });

  it("ringkasan poin: saldo, perolehan bulan ini, progres per tugas", async () => {
    await send("fafa", { taskTypeId: "2", quantity: "30", ...HERE }); // 5 poin, sisa 5
    advance();
    await send("fafa", { taskTypeId: "1", ...HERE }); // sisa 1/2
    const s = await (await get("fafa", "/points/summary")).json();
    assert.equal(s.balance, 5);
    assert.equal(s.earnedThisMonth, 5);
    const pc = s.progress.find((p: any) => p.taskTypeId === 2);
    assert.deepEqual([pc.totalQty, pc.remainder, pc.untilNext], [30, 5, 20]);
    const sampah = s.progress.find((p: any) => p.taskTypeId === 1);
    assert.deepEqual([sampah.remainder, sampah.untilNext], [1, 1]);
    assert.equal(s.progress.length, 3); // tugas nonaktif tidak ikut

    const other = await (await get("xiuxiu", "/points/summary")).json();
    assert.equal(other.balance, 0);
  });
});
