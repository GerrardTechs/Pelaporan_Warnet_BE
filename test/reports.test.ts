import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakeDb } from "../test-utils/fakeDb";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://x:y@localhost:5432/z";
process.env.JWT_SECRET = "x".repeat(40);
process.env.REPORT_MIN_DURATION_SECONDS = "30";
process.env.REPORT_OPEN_HOURS = "12";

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

describe("lapor kebersihan dua tahap: foto sebelum dan sesudah (tanpa database sungguhan)", () => {
  let clock = wibAt("20:00");
  const { db, state } = createFakeDb(() => clock);
  let baseUrl = "";
  let baseUrlNoStorage = "";
  let close: () => void;
  const cookies: Record<string, string> = {};

  const files = new Map<string, Buffer>();
  let fileSeq = 0;
  const storage = {
    save: async (data: Buffer, ext: string) => { const k = `mem/${++fileSeq}.${ext}`; files.set(k, data); return k; },
    open: async (k: string) => { const d = files.get(k); return d ? { stream: Readable.from([d]), contentType: "image/jpeg", size: d.length } : null; },
    delete: async (k: string) => { files.delete(k); },
  };

  const HERE = { lat: "-5.4", lng: "105.26", accuracy: "10" };
  // Isi acak supaya tiap foto unik (server menolak foto yang dipakai ulang)
  const jpeg = (size = 2000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(size)]);

  const post = (who: string, p: string, fields: Record<string, string>, photo: Buffer | null = jpeg(), url = baseUrl) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    if (photo) fd.append("photo", new Blob([new Uint8Array(photo)], { type: "image/jpeg" }), "foto.jpg");
    return fetch(url + p, { method: "POST", headers: { cookie: cookies[who] ?? "" }, body: fd });
  };
  const start = (who: string, taskTypeId: number | string, extra: Record<string, string> = {}, photo?: Buffer | null) =>
    post(who, "/reports", { taskTypeId: String(taskTypeId), ...HERE, ...extra }, photo);
  const complete = (who: string, id: number, extra: Record<string, string> = {}, photo?: Buffer | null) =>
    post(who, `/reports/${id}/complete`, { ...HERE, ...extra }, photo);
  const get = (who: string, p: string) => fetch(baseUrl + p, { headers: { cookie: cookies[who] ?? "" } });
  const del = (who: string, p: string) => fetch(baseUrl + p, { method: "DELETE", headers: { cookie: cookies[who] ?? "" } });
  const advance = (seconds = 31) => { clock = new Date(clock.getTime() + seconds * 1000); };

  // mulai -> tunggu -> selesai
  const finish = async (who: string, taskTypeId: number, extra: Record<string, string> = {}) => {
    const s = await start(who, taskTypeId);
    assert.equal(s.status, 201, `start gagal: ${await s.clone().text()}`);
    const id = (await s.json()).report.id as number;
    advance();
    const c = await complete(who, id, extra);
    return { id, res: c };
  };
  const balanceOf = (userId: number) => state.ledger.filter((l) => l.userId === userId).reduce((s, l) => s + l.delta, 0);

  before(async () => {
    const { hashPassword } = await import("../src/auth/password");
    const { createApp } = await import("../src/app");
    const pw = await hashPassword("password123");
    const mk = (id: number, username: string, role = "STAFF") => ({
      id, username, displayName: username, passwordHash: pw, role, mustChangePassword: false, active: true,
    });
    state.users = [mk(1, "fafa"), mk(2, "xiuxiu"), mk(3, "admin", "ADMIN")];
    state.shifts = Array.from({ length: 7 }, (_, d) => ({
      id: 100 + d, userId: 1, dayOfWeek: d, startMinute: 1170, endMinute: 1320, isFrontGuard: true,
    }));
    state.tasks = [
      { id: 1, slug: "tempat-sampah", name: "Tempat sampah", allowsQuantity: false, qtyPerAward: 2, pointsPerAward: 1, active: true, sortOrder: 0 },
      { id: 2, slug: "meja-komputer", name: "Meja komputer", allowsQuantity: true, qtyPerAward: 25, pointsPerAward: 5, active: true, sortOrder: 1 },
      { id: 3, slug: "tempat-ps", name: "Tempat PS", allowsQuantity: false, qtyPerAward: 9, pointsPerAward: 3, active: true, sortOrder: 2 },
      { id: 4, slug: "lama", name: "Tugas lama", allowsQuantity: false, qtyPerAward: 1, pointsPerAward: 1, active: false, sortOrder: 3 },
    ];
    const a = createApp({ db, loginMaxAttempts: 100, now: () => clock, storage }).listen(0);
    const b = createApp({ db, loginMaxAttempts: 100, now: () => clock, storage: null }).listen(0);
    baseUrl = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
    baseUrlNoStorage = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
    close = () => { a.close(); b.close(); };
    for (const u of state.users) {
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
    state.reports = []; state.progress = []; state.ledger = []; state.txError = null;
    files.clear(); fileSeq = 0;
    clock = wibAt("20:00");
    state.attendances = [
      { id: 1, userId: 1, dateKey: "2026-12-02", shiftId: 103, checkInAt: wibAt("19:35"), checkOutAt: null },
      { id: 2, userId: 2, dateKey: "2026-12-02", shiftId: null, checkInAt: wibAt("09:00"), checkOutAt: null },
    ];
  });

  // ---------------- tahap 1: mulai ----------------
  it("mulai: wajib login dan sudah absen; shift yang sudah lewat tidak bisa", async () => {
    assert.equal((await start("nobody", 1)).status, 401);
    const noAtt = await start("admin", 1); // admin tidak punya absen
    assert.equal(noAtt.status, 403);
    assert.equal((await noAtt.json()).code, "NOT_CHECKED_IN");

    clock = wibAt("22:30"); // shift Fafa 19:30-22:00 sudah lewat
    const late = await start("fafa", 1);
    assert.equal(late.status, 403);
    assert.equal((await late.json()).code, "NOT_CHECKED_IN");
    assert.equal(files.size, 0);
  });

  it("mulai: foto sebelum tersimpan, laporan IN_PROGRESS, belum ada poin", async () => {
    const res = await start("fafa", 1);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.report.status, "IN_PROGRESS");
    assert.equal(files.size, 1);
    const row = state.reports[0];
    assert.equal(row.status, "IN_PROGRESS");
    assert.equal(row.attendanceId, 1);
    assert.equal(row.distanceM, 0);
    assert.ok(row.photoBeforeSha);
    assert.equal(row.photoAfterPath, null);
    assert.equal(state.ledger.length, 0);
  });

  it("mulai: satu laporan terbuka per jenis tugas; jenis lain boleh", async () => {
    assert.equal((await start("fafa", 1)).status, 201);
    const dup = await start("fafa", 1);
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).code, "OPEN_REPORT_EXISTS");
    assert.equal((await start("fafa", 3)).status, 201);
    assert.equal(files.size, 2); // percobaan kedua tidak meninggalkan foto
  });

  it("mulai: geofence, akurasi, foto tidak valid, jenis tidak ada/nonaktif", async () => {
    const far = await start("fafa", 1, { lat: "-5.401" });
    assert.equal(far.status, 403);
    assert.equal((await far.json()).code, "OUTSIDE_GEOFENCE");
    assert.equal((await start("fafa", 1, { accuracy: "90" })).status, 422);

    const notImage = await start("fafa", 1, {}, Buffer.from("<?php evil(); ?>"));
    assert.equal(notImage.status, 400);
    assert.equal((await notImage.json()).code, "INVALID_IMAGE");
    const none = await start("fafa", 1, {}, null);
    assert.equal((await none.json()).code, "PHOTO_REQUIRED");
    assert.equal((await start("fafa", 1, {}, jpeg(5 * 1024 * 1024))).status, 413);
    assert.equal((await start("fafa", "abc")).status, 400);
    assert.equal((await start("fafa", 99)).status, 404);
    assert.equal((await start("fafa", 4)).status, 404);
    assert.equal(files.size, 0);
    assert.equal(state.reports.length, 0);
  });

  it("mulai: foto yang sama persis tidak boleh dipakai ulang", async () => {
    const same = jpeg();
    assert.equal((await start("fafa", 1, {}, same)).status, 201);
    const reuse = await start("xiuxiu", 1, {}, same); // user lain pun tidak boleh
    assert.equal(reuse.status, 400);
    assert.equal((await reuse.json()).code, "PHOTO_REUSED");
  });

  // ---------------- tahap 2: selesai ----------------
  it("selesai: terlalu cepat -> 429; setelah jeda -> poin diberikan", async () => {
    const id = (await (await start("fafa", 3)).json()).report.id;
    advance(5);
    const fast = await complete("fafa", id);
    assert.equal(fast.status, 429);
    assert.equal((await fast.json()).code, "TOO_FAST");
    assert.equal(state.reports[0].status, "IN_PROGRESS");
    assert.equal(files.size, 1); // foto sesudah yang ditolak tidak tersimpan

    advance(30);
    const ok = await complete("fafa", id);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.report.status, "COMPLETED");
    assert.equal(body.report.durationSeconds, 35);
    assert.equal(body.report.pointsAwarded, 0); // PS: 1 dari 9
    assert.deepEqual(body.progress, { totalQty: 1, qtyPerAward: 9, remainder: 1, untilNext: 8 });
    assert.equal(files.size, 2);
    const row = state.reports[0];
    assert.equal(row.status, "COMPLETED");
    assert.ok(row.photoAfterPath && row.afterDistanceM === 0 && row.completedAt);
  });

  it("sampah: laporan ke-1 belum dapat poin, ke-2 dapat 1 poin", async () => {
    const a = await (await (await finish("fafa", 1)).res).json();
    assert.equal(a.report.pointsAwarded, 0);
    assert.equal(a.balance, 0);
    const b = await (await finish("fafa", 1)).res.json();
    assert.equal(b.report.pointsAwarded, 1);
    assert.equal(b.balance, 1);
    assert.deepEqual([state.ledger[0].reason, state.ledger[0].delta], ["REPORT", 1]);
  });

  it("meja komputer: jumlah wajib; 25 unit = 5 poin; akumulatif antar laporan", async () => {
    const id = (await (await start("fafa", 2)).json()).report.id;
    advance();
    const noQty = await complete("fafa", id);
    assert.equal(noQty.status, 400);
    assert.equal((await noQty.json()).code, "QUANTITY_REQUIRED");
    assert.equal((await complete("fafa", id, { quantity: "0" })).status, 400);
    const ok = await (await complete("fafa", id, { quantity: "25" })).json();
    assert.equal(ok.report.pointsAwarded, 5);

    const ten = await (await finish("fafa", 2, { quantity: "10" })).res.json();
    assert.equal(ten.report.pointsAwarded, 0);
    const fifteen = await (await finish("fafa", 2, { quantity: "15" })).res.json();
    assert.equal(fifteen.report.pointsAwarded, 5);
    assert.equal(fifteen.balance, 10);
  });

  it("jumlah tidak dipakai untuk tugas tanpa jumlah", async () => {
    const id = (await (await start("fafa", 1)).json()).report.id;
    advance();
    const res = await complete("fafa", id, { quantity: "3" });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "QUANTITY_NOT_ALLOWED");
    assert.equal((await complete("fafa", id, { quantity: "1" })).status, 200); // 1 boleh
  });

  it("selesai: foto sesudah sama dengan sebelum / dipakai ulang / tidak valid / lokasi jauh -> ditolak", async () => {
    const before = jpeg();
    const id = (await (await start("fafa", 1, {}, before)).json()).report.id;
    advance();

    const same = await complete("fafa", id, {}, before);
    assert.equal(same.status, 400);
    assert.equal((await same.json()).code, "SAME_PHOTO");

    const old = jpeg();
    await start("xiuxiu", 3, {}, old); // foto milik laporan lain
    const reuse = await complete("fafa", id, {}, old);
    assert.equal((await reuse.json()).code, "PHOTO_REUSED");

    assert.equal((await complete("fafa", id, {}, Buffer.from("bukan gambar"))).status, 400);
    assert.equal((await complete("fafa", id, {}, null)).status, 400);
    const far = await complete("fafa", id, { lat: "-5.401" });
    assert.equal(far.status, 403);
    assert.equal((await complete("fafa", id, { accuracy: "90" })).status, 422);

    assert.equal(state.reports.find((r) => r.id === id)!.status, "IN_PROGRESS"); // tetap bisa diselesaikan
    assert.equal(files.size, 2); // hanya dua foto "sebelum"
    assert.equal((await complete("fafa", id)).status, 200);
  });

  it("selesai: milik orang lain 404; dua kali 409; id tidak valid 404", async () => {
    const id = (await (await start("fafa", 1)).json()).report.id;
    advance();
    assert.equal((await complete("xiuxiu", id)).status, 404);
    assert.equal((await complete("admin", id)).status, 404);
    assert.equal((await complete("fafa", id)).status, 200);
    const again = await complete("fafa", id);
    assert.equal(again.status, 409);
    assert.equal((await again.json()).code, "ALREADY_COMPLETED");
    assert.equal((await complete("fafa", 999)).status, 404);
    assert.equal((await post("fafa", "/reports/abc/complete", HERE, jpeg())).status, 404);
    assert.equal(state.ledger.length, 0); // sampah baru 1 dari 2, tidak ada entri ganda
  });

  it("laporan kedaluwarsa: tidak bisa diselesaikan, dan dibuang otomatis saat mulai lagi", async () => {
    const id = (await (await start("fafa", 1)).json()).report.id;
    const oldKey = state.reports[0].photoBeforePath;
    clock = new Date(clock.getTime() + 13 * 3_600_000);
    state.attendances[0].dateKey = "2026-12-03";
    state.attendances[0].shiftId = null; // absen "hari ini" tanpa batas shift, hanya untuk menguji kedaluwarsa

    const expired = await complete("fafa", id);
    assert.equal(expired.status, 410);
    assert.equal((await expired.json()).code, "REPORT_EXPIRED");

    const fresh = await start("fafa", 1);
    assert.equal(fresh.status, 201);
    assert.equal(state.reports.length, 1);
    assert.notEqual(state.reports[0].id, id); // laporan baru, id tidak dipakai ulang
    assert.equal(files.has(oldKey), false); // foto lama ikut dibuang
  });

  it("transaksi gagal saat selesai -> foto sesudah dibuang, laporan tetap bisa diselesaikan", async () => {
    const id = (await (await start("fafa", 1)).json()).report.id;
    advance();
    state.txError = new Error("boom");
    assert.equal((await complete("fafa", id)).status, 500);
    assert.equal(files.size, 1);
    assert.equal(state.reports[0].status, "IN_PROGRESS");
    assert.equal((await complete("fafa", id)).status, 200);
  });

  // ---------------- batalkan laporan terbuka ----------------
  it("batalkan laporan yang belum selesai: milik sendiri saja; yang selesai tidak bisa", async () => {
    const id = (await (await start("fafa", 1)).json()).report.id;
    assert.equal((await del("xiuxiu", `/reports/${id}`)).status, 404);
    assert.equal((await del("fafa", `/reports/${id}`)).status, 200);
    assert.equal(state.reports.length, 0);
    assert.equal(files.size, 0);

    const done = await finish("fafa", 3);
    assert.equal(done.res.status, 200);
    const refuse = await del("fafa", `/reports/${done.id}`);
    assert.equal(refuse.status, 409);
    assert.equal((await refuse.json()).code, "NOT_IN_PROGRESS");
    assert.equal(state.reports.length, 1);
    assert.equal((await start("fafa", 3)).status, 201); // setelah selesai, boleh mulai lagi
  });

  it("server tanpa storage -> 503", async () => {
    const res = await post("fafa:nostorage", "/reports", { taskTypeId: "1", ...HERE }, jpeg(), baseUrlNoStorage);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "STORAGE_DISABLED");
  });

  // ---------------- riwayat dan foto ----------------
  it("riwayat: status, URL foto sebelum/sesudah, filter, hak akses, paginasi", async () => {
    await finish("fafa", 1);
    await finish("xiuxiu", 1);
    await start("fafa", 3); // masih terbuka

    const mine = await (await get("fafa", "/reports")).json();
    assert.equal(mine.items.length, 2);
    const open = mine.items.find((i: any) => i.status === "IN_PROGRESS");
    assert.equal(open.photoAfterUrl, null);
    assert.equal(open.after, null);
    assert.match(open.photoBeforeUrl, /^\/reports\/\d+\/photo\/before$/);
    const done = mine.items.find((i: any) => i.status === "COMPLETED");
    assert.match(done.photoAfterUrl, /^\/reports\/\d+\/photo\/after$/);
    assert.equal(done.durationSeconds, 31);
    assert.equal(done.after.distanceM, 0);

    const onlyOpen = await (await get("fafa", "/reports?status=IN_PROGRESS")).json();
    assert.deepEqual(onlyOpen.items.map((i: any) => i.task), ["Tempat PS"]);
    assert.equal((await get("fafa", "/reports?userId=2")).status, 403);

    const all = await (await get("admin", "/reports")).json();
    assert.equal(all.items.length, 3);
    assert.equal((await (await get("admin", "/reports?userId=2")).json()).items.length, 1);
    assert.equal((await get("fafa", "/reports?status=APA")).status, 400);

    const p1 = await (await get("admin", "/reports?limit=2")).json();
    assert.ok(p1.nextCursor);
    const p2 = await (await get("admin", `/reports?limit=2&cursor=${p1.nextCursor}`)).json();
    assert.equal(p2.items.length, 1);
    assert.equal(p2.nextCursor, null);
  });

  it("foto: sebelum tersedia sejak mulai, sesudah baru setelah selesai; hanya pemilik dan admin", async () => {
    const beforeBytes = jpeg(1234);
    const id = (await (await start("fafa", 1, {}, beforeBytes)).json()).report.id;

    const b = await get("fafa", `/reports/${id}/photo/before`);
    assert.equal(b.status, 200);
    assert.equal(b.headers.get("content-type"), "image/jpeg");
    assert.equal(b.headers.get("cross-origin-resource-policy"), "same-site");
    assert.deepEqual(Buffer.from(await b.arrayBuffer()), beforeBytes);
    assert.equal((await get("fafa", `/reports/${id}/photo/after`)).status, 404); // belum selesai

    advance();
    const afterBytes = jpeg(777);
    assert.equal((await complete("fafa", id, {}, afterBytes)).status, 200);
    const a = await get("fafa", `/reports/${id}/photo/after`);
    assert.equal(a.status, 200);
    assert.deepEqual(Buffer.from(await a.arrayBuffer()), afterBytes);

    assert.equal((await get("admin", `/reports/${id}/photo/after`)).status, 200);
    assert.equal((await get("xiuxiu", `/reports/${id}/photo/before`)).status, 404);
    assert.equal((await get("fafa", `/reports/${id}/photo/tengah`)).status, 404);
    assert.equal((await get("fafa", "/reports/999/photo/before")).status, 404);
    assert.equal((await get("fafa", "/reports/abc/photo/before")).status, 404);
    assert.equal((await get("nobody", `/reports/${id}/photo/before`)).status, 401);
  });

  it("ringkasan poin: saldo, perolehan bulan ini, progres per tugas", async () => {
    await finish("fafa", 2, { quantity: "30" }); // 5 poin, sisa 5
    await finish("fafa", 1); // sisa 1/2
    const s = await (await get("fafa", "/points/summary")).json();
    assert.equal(s.balance, 5);
    assert.equal(s.earnedThisMonth, 5);
    const pc = s.progress.find((p: any) => p.taskTypeId === 2);
    assert.deepEqual([pc.totalQty, pc.remainder, pc.untilNext], [30, 5, 20]);
    const sampah = s.progress.find((p: any) => p.taskTypeId === 1);
    assert.deepEqual([sampah.remainder, sampah.untilNext], [1, 1]);
    assert.equal(s.progress.length, 3); // tugas nonaktif tidak ikut
    assert.equal((await (await get("xiuxiu", "/points/summary")).json()).balance, 0);
    assert.equal(balanceOf(1), 5);
  });
});
