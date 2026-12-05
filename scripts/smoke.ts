/**
 * Uji end-to-end ke database ASLI (Supabase) dan storage asli.
 *
 *   npx tsx scripts/smoke.ts                      -> menyalakan app di proses ini (tidak perlu `npm run dev`)
 *   set SMOKE_BASE=https://api-mu.vercel.app      -> menguji server yang sudah di-deploy (CMD; PowerShell: $env:SMOKE_BASE="...")
 *   npx tsx scripts/smoke.ts
 *
 * Skrip membuat dua akun sementara (__smoke_staff, __smoke_admin) dengan jadwal sepanjang hari ini,
 * menjalankan alur lengkap, lalu MENGHAPUS semua data milik dua akun itu (termasuk foto di storage).
 * Akun dan data asli (Erin, Xiu-Xiu, Fafa, admin) tidak disentuh.
 * Kalau koordinat warnet belum diisi, skrip memakai koordinat sementara dan mengembalikannya ke kosong.
 */
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { hashPassword } from "../src/auth/password";
import { prisma } from "../src/db";
import { wib } from "../src/lib/time";

const STAFF = "__smoke_staff";
const ADMIN = "__smoke_admin";

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? `  -> ${detail}` : ""}`);
  }
};
const section = (title: string) => console.log(`\n${title}`);

class Client {
  cookie = "";
  constructor(private base: string) {}

  async raw(path: string, init: { method?: string; json?: unknown; form?: FormData } = {}) {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    let body: BodyInit | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    if (init.form) body = init.form;
    const res = await fetch(this.base + path, { method: init.method ?? "GET", headers, body });
    const set = res.headers.get("set-cookie")?.match(/sid=[^;]+/);
    if (set) this.cookie = set[0];
    return res;
  }

  async req(path: string, init: { method?: string; json?: unknown; form?: FormData } = {}) {
    const res = await this.raw(path, init);
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* bukan JSON */
    }
    return { status: res.status, json, text };
  }
}

// Isi foto palsu: server hanya memeriksa magic bytes JPEG, jadi ini cukup untuk uji alur.
const fakePhoto = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(1500)]);

const HERE_DEFAULT: { value: { lat: number; lng: number; accuracy: number } } = { value: { lat: 0, lng: 0, accuracy: 10 } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function cleanup(storage: { delete(key: string): Promise<void> } | null) {
  const users = await prisma.user.findMany({ where: { username: { in: [STAFF, ADMIN] } }, select: { id: true } });
  const ids = users.map((u: { id: number }) => u.id);
  if (ids.length === 0) return;
  const reports = await prisma.cleaningReport.findMany({
    where: { userId: { in: ids } },
    select: { photoBeforePath: true, photoAfterPath: true },
  });
  for (const r of reports) {
    await storage?.delete(r.photoBeforePath).catch(() => {});
    if (r.photoAfterPath) await storage?.delete(r.photoAfterPath).catch(() => {});
  }
  await prisma.redemption.deleteMany({ where: { userId: { in: ids } } });
  await prisma.pointLedger.deleteMany({ where: { userId: { in: ids } } });
  await prisma.cleaningReport.deleteMany({ where: { userId: { in: ids } } });
  await prisma.taskProgress.deleteMany({ where: { userId: { in: ids } } });
  await prisma.attendance.deleteMany({ where: { userId: { in: ids } } });
  await prisma.notificationLog.deleteMany({ where: { userId: { in: ids } } });
  await prisma.pushSubscription.deleteMany({ where: { userId: { in: ids } } });
  await prisma.shift.deleteMany({ where: { OR: [{ userId: { in: ids } }, { handoffToId: { in: ids } }] } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}

async function main() {
  const external = process.env.SMOKE_BASE?.replace(/\/$/, "");
  // App lokal: jeda foto sebelum-sesudah dimatikan agar uji cepat. Server yang di-deploy memakai jedanya sendiri.
  if (!external) process.env.REPORT_MIN_DURATION_SECONDS = "0";
  const { createApp } = await import("../src/app");
  const { createRuntimeDeps } = await import("../src/bootstrap");
  const deps = createRuntimeDeps();
  let server: ReturnType<ReturnType<typeof createApp>["listen"]> | null = null;
  let base: string;
  if (external) {
    base = external;
  } else {
    server = createApp(deps).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  console.log(`Menguji: ${base}${external ? " (server yang di-deploy; uji bisa lebih lama karena jeda foto sebelum-sesudah)" : " (app dinyalakan di proses ini)"}`);
  if (!deps.storage) console.log("PERINGATAN: storage foto tidak aktif di konfigurasi lokal; uji upload akan gagal.");

  const site0 = await prisma.siteSetting.findUnique({ where: { id: 1 } });
  const siteWasEmpty = !site0 || site0.lat === null || site0.lng === null;
  if (siteWasEmpty) {
    await prisma.siteSetting.upsert({
      where: { id: 1 },
      update: { lat: -5.4, lng: 105.26, radiusM: 50 },
      create: { id: 1, name: "Warnet", lat: -5.4, lng: 105.26, radiusM: 50 },
    });
  }
  const site = (await prisma.siteSetting.findUnique({ where: { id: 1 } }))!;
  const HERE = { lat: site.lat!, lng: site.lng!, accuracy: 10 };
  HERE_DEFAULT.value = HERE;

  try {
    // ---------- persiapan ----------
    await cleanup(deps.storage);
    const password = crypto.randomBytes(12).toString("hex");
    const passwordHash = await hashPassword(password);
    const staff = await prisma.user.create({
      data: { username: STAFF, displayName: "Smoke Staff", passwordHash, role: "STAFF", mustChangePassword: false },
    });
    await prisma.user.create({
      data: { username: ADMIN, displayName: "Smoke Admin", passwordHash, role: "ADMIN", mustChangePassword: false },
    });
    await prisma.shift.create({
      data: { userId: staff.id, dayOfWeek: wib(new Date()).dayOfWeek, startMinute: 0, endMinute: 1440, isFrontGuard: false },
    });

    const s = new Client(base);
    const a = new Client(base);

    section("Dasar");
    const health = await s.req("/health");
    check("GET /health", health.status === 200 && health.json?.ok === true, `status ${health.status}`);
    const noAuth = await s.req("/auth/me");
    check("endpoint terlindungi menolak tanpa login", noAuth.status === 401, `status ${noAuth.status}`);
    const l1 = await s.req("/auth/login", { method: "POST", json: { username: STAFF, password } });
    const l2 = await a.req("/auth/login", { method: "POST", json: { username: ADMIN, password } });
    check("login staf + admin", l1.status === 200 && l2.status === 200 && !!s.cookie && !!a.cookie, `${l1.status}/${l2.status}`);
    const bad = await new Client(base).req("/auth/login", { method: "POST", json: { username: STAFF, password: "salah" } });
    check("login salah ditolak", bad.status === 401, `status ${bad.status}`);

    const tasksRes = await s.req("/task-types");
    const tasks: any[] = tasksRes.json?.items ?? [];
    const task = (slug: string) => tasks.find((t) => t.slug === slug);
    const expected = (t: any, qty: number) => Math.floor(qty / t.qtyPerAward) * t.pointsPerAward;
    const kasur = task("kasur-lantai-atas");
    const meja = task("meja-komputer");
    const sampah = task("tempat-sampah");
    check("katalog tugas (hasil seed) tersedia", !!(kasur && meja && sampah), `ditemukan ${tasks.length} tugas`);
    if (!(kasur && meja && sampah)) throw new Error("Seed belum dijalankan? Jalankan: npm run db:seed");
    const rewardsRes = await s.req("/rewards");
    const rewards: any[] = (rewardsRes.json?.items ?? []).sort((x: any, y: any) => x.costPoints - y.costPoints);
    check("daftar rewards tersedia", rewards.length > 0);
    const cheapest = rewards[0];

    section("Absen + geofence");
    const far = await s.req("/attendance/check-in", { method: "POST", json: { ...HERE, lat: HERE.lat + 0.01 } });
    check("di luar radius -> 403 OUTSIDE_GEOFENCE", far.status === 403 && far.json?.code === "OUTSIDE_GEOFENCE", `${far.status} ${far.json?.code}`);
    const lowAcc = await s.req("/attendance/check-in", { method: "POST", json: { ...HERE, accuracy: 500 } });
    check("akurasi GPS buruk -> 422", lowAcc.status === 422, `status ${lowAcc.status}`);
    const early = await start(s, kasur.id);
    check("mulai laporan sebelum absen -> 403 NOT_CHECKED_IN", early.status === 403 && early.json?.code === "NOT_CHECKED_IN", `${early.status} ${early.json?.code}`);
    const ci = await s.req("/attendance/check-in", { method: "POST", json: HERE });
    check("check-in di lokasi -> 201", ci.status === 201, `${ci.status} ${ci.text.slice(0, 120)}`);
    const dup = await s.req("/attendance/check-in", { method: "POST", json: HERE });
    check("check-in kedua -> 409", dup.status === 409, `status ${dup.status}`);
    const st = await s.req("/attendance/status");
    check("status: sudah absen, hari bulan ini >= 1", st.json?.checkedIn !== null && st.json?.daysThisMonth >= 1, JSON.stringify(st.json));

    section("Lapor kebersihan: foto sebelum dan sesudah");
    const ps = task("tempat-ps");
    const beforeKasur = fakePhoto();
    const k1 = await start(s, kasur.id, HERE, beforeKasur);
    check("mulai (foto sebelum) -> 201 IN_PROGRESS", k1.status === 201 && k1.json?.report?.status === "IN_PROGRESS", `${k1.status} ${k1.text.slice(0, 160)}`);
    const kDup = await start(s, kasur.id);
    check("mulai tugas yang sama saat masih terbuka -> 409", kDup.status === 409 && kDup.json?.code === "OPEN_REPORT_EXISTS", `${kDup.status} ${kDup.json?.code}`);
    const same = await complete(s, k1.json?.report?.id, HERE, {}, beforeKasur);
    check("foto sesudah sama dengan sebelum -> 400 SAME_PHOTO", same.status === 400 && same.json?.code === "SAME_PHOTO", `${same.status} ${same.json?.code}`);
    const afterKasur = fakePhoto();
    const k2 = await complete(s, k1.json?.report?.id, HERE, {}, afterKasur);
    check("selesai (foto sesudah) -> poin sesuai aturan", k2.status === 200 && k2.json?.report?.pointsAwarded === expected(kasur, 1), `${k2.status} ${k2.text.slice(0, 160)}`);
    const k3 = await complete(s, k1.json?.report?.id);
    check("selesai dua kali -> 409", k3.status === 409, `status ${k3.status}`);

    const m1 = await start(s, meja.id);
    const mNoQty = await complete(s, m1.json?.report?.id);
    check("meja komputer tanpa jumlah -> 400 QUANTITY_REQUIRED", mNoQty.status === 400 && mNoQty.json?.code === "QUANTITY_REQUIRED", `${mNoQty.status} ${mNoQty.json?.code}`);
    const m2 = await complete(s, m1.json?.report?.id, HERE, { quantity: 25 });
    check("selesai 25 meja komputer -> poin sesuai aturan", m2.status === 200 && m2.json?.report?.pointsAwarded === expected(meja, 25), `${m2.status} ${m2.text.slice(0, 160)}`);

    const sm1 = await start(s, sampah.id);
    const sm2 = await complete(s, sm1.json?.report?.id);
    check("sampah 1x -> belum cukup, progres tersimpan", sm2.status === 200 && sm2.json?.report?.pointsAwarded === expected(sampah, 1), `${sm2.status} ${sm2.text.slice(0, 160)}`);

    // Laporan yang dibiarkan terbuka: uji lokasi, foto buruk, pembatalan, dan hak akses
    const bogus = new FormData();
    appendFields(bogus, ps.id, HERE);
    bogus.append("photo", new Blob(["<?php evil(); ?>"], { type: "image/jpeg" }), "x.jpg");
    const bogusRes = await s.req("/reports", { method: "POST", form: bogus });
    check("mulai dengan file bukan gambar -> 400 INVALID_IMAGE", bogusRes.status === 400 && bogusRes.json?.code === "INVALID_IMAGE", `${bogusRes.status} ${bogusRes.json?.code}`);
    const farStart = await start(s, ps.id, { ...HERE, lat: HERE.lat + 0.01 });
    check("mulai di luar radius -> 403", farStart.status === 403, `status ${farStart.status}`);
    const beforePs = fakePhoto();
    const p1 = await start(s, ps.id, HERE, beforePs);
    check("mulai tempat PS -> 201", p1.status === 201, `${p1.status} ${p1.text.slice(0, 120)}`);
    const psId = p1.json?.report?.id;
    const reuse = await complete(s, psId, HERE, {}, afterKasur);
    check("foto bekas laporan lain dipakai ulang -> 400 PHOTO_REUSED", reuse.status === 400 && reuse.json?.code === "PHOTO_REUSED", `${reuse.status} ${reuse.json?.code}`);
    const farDone = await complete(s, psId, { ...HERE, lat: HERE.lat + 0.01 });
    check("selesai di luar radius -> 403, laporan tetap terbuka", farDone.status === 403, `status ${farDone.status}`);

    const open = await s.req("/reports?status=IN_PROGRESS");
    check("daftar laporan terbuka memuat tempat PS", open.json?.items?.length === 1 && open.json.items[0].id === psId, JSON.stringify(open.json?.items?.map((i: any) => i.id)));
    const beforeOpen = await s.raw(`/reports/${psId}/photo/before`);
    const afterOpen = await s.raw(`/reports/${psId}/photo/after`);
    check("foto sebelum ada, foto sesudah belum ada (404) selama terbuka", beforeOpen.status === 200 && afterOpen.status === 404, `${beforeOpen.status}/${afterOpen.status}`);
    const voidOpen = await a.req(`/reports/${psId}/void`, { method: "POST", json: { reason: "uji otomatis" } });
    check("admin tidak bisa membatalkan laporan yang belum selesai -> 409", voidOpen.status === 409, `status ${voidOpen.status}`);
    const cancel = await s.req(`/reports/${psId}`, { method: "DELETE" });
    check("pembatalan laporan terbuka oleh pemilik -> 200", cancel.status === 200, `status ${cancel.status}`);
    const gone = await s.raw(`/reports/${psId}/photo/before`);
    check("foto laporan yang dibatalkan ikut hilang (404)", gone.status === 404, `status ${gone.status}`);

    const reportId = k1.json?.report?.id;
    const mejaReportId = m1.json?.report?.id;
    const picB = await s.raw(`/reports/${reportId}/photo/before`);
    const picA = await s.raw(`/reports/${reportId}/photo/after`);
    const bytesB = Buffer.from(await picB.arrayBuffer());
    const bytesA = Buffer.from(await picA.arrayBuffer());
    check("foto sebelum dan sesudah bisa diunduh dengan isi yang sama", picB.status === 200 && picA.status === 200 && bytesB.equals(beforeKasur) && bytesA.equals(afterKasur), `${picB.status}/${picA.status}`);
    const anon = await new Client(base).raw(`/reports/${reportId}/photo/before`);
    check("foto tanpa login -> 401", anon.status === 401, `status ${anon.status}`);
    const asAdmin = await a.raw(`/reports/${reportId}/photo/after`);
    check("admin boleh melihat foto", asAdmin.status === 200, `status ${asAdmin.status}`);

    const earned = expected(kasur, 1) + expected(meja, 25) + expected(sampah, 1);
    const hist = await s.req("/reports?status=COMPLETED");
    check("riwayat selesai memuat 3 laporan dengan URL foto sebelum dan sesudah", hist.json?.items?.length === 3 && hist.json.items.every((i: any) => i.photoBeforeUrl && i.photoAfterUrl), `jumlah ${hist.json?.items?.length}`);
    const sum1 = await s.req("/points/summary");
    check(`saldo = ${earned}`, sum1.json?.balance === earned, `saldo ${sum1.json?.balance}`);
    const lb = await s.req("/leaderboard");
    const me = lb.json?.items?.find((i: any) => i.isMe);
    check("leaderboard memuat poin yang diperoleh", me?.points === earned, JSON.stringify(me));

    section("Tukar poin");
    check("syarat uji: saldo cukup untuk reward termurah", earned >= cheapest.costPoints, `saldo ${earned} < ${cheapest.costPoints}`);
    const red = await s.req("/redemptions", { method: "POST", json: { rewardId: cheapest.id } });
    check("tukar reward termurah -> 201 PENDING, saldo berkurang", red.status === 201 && red.json?.redemption?.status === "PENDING" && red.json?.balance === earned - cheapest.costPoints, `${red.status} ${red.text.slice(0, 160)}`);
    const pending = await a.req("/redemptions?status=PENDING");
    check("admin melihat penukaran PENDING", pending.json?.items?.some((i: any) => i.id === red.json?.redemption?.id), `status ${pending.status}`);
    const staffDone = await s.req(`/redemptions/${red.json?.redemption?.id}`, { method: "PATCH", json: { status: "DONE" } });
    check("staf tidak bisa menyelesaikan -> 403", staffDone.status === 403, `status ${staffDone.status}`);
    const done = await a.req(`/redemptions/${red.json?.redemption?.id}`, { method: "PATCH", json: { status: "DONE" } });
    check("admin menyelesaikan -> 200", done.status === 200, `${done.status} ${done.text.slice(0, 120)}`);
    const again = await a.req(`/redemptions/${red.json?.redemption?.id}`, { method: "PATCH", json: { status: "CANCELLED" } });
    check("sudah DONE tidak bisa dibatalkan -> 409", again.status === 409, `status ${again.status}`);

    section("Batal laporan oleh admin");
    const before = (await s.req("/points/summary")).json?.balance as number;
    const voidRes = await a.req(`/reports/${mejaReportId}/void`, { method: "POST", json: { reason: "uji otomatis" } });
    check("admin membatalkan laporan -> poin ditarik", voidRes.status === 200 && voidRes.json?.pointsReversed === expected(meja, 25), `${voidRes.status} ${voidRes.text.slice(0, 120)}`);
    const after = (await s.req("/points/summary")).json?.balance as number;
    check("saldo turun sebesar poin yang ditarik (boleh negatif)", after === before - expected(meja, 25), `${before} -> ${after}`);
    const voidAgain = await a.req(`/reports/${mejaReportId}/void`, { method: "POST", json: { reason: "uji otomatis" } });
    check("batal dua kali -> 409", voidAgain.status === 409, `status ${voidAgain.status}`);
    const staffVoid = await s.req(`/reports/${reportId}/void`, { method: "POST", json: { reason: "uji otomatis" } });
    check("staf tidak boleh membatalkan -> 403", staffVoid.status === 403, `status ${staffVoid.status}`);

    section("Dua penukaran bersamaan (uji transaksi Serializable)");
    await prisma.pointLedger.create({
      data: { userId: staff.id, delta: cheapest.costPoints - after, reason: "ADJUST", note: "uji otomatis" },
    });
    const [x, y] = await Promise.all([
      s.req("/redemptions", { method: "POST", json: { rewardId: cheapest.id } }),
      s.req("/redemptions", { method: "POST", json: { rewardId: cheapest.id } }),
    ]);
    const ok = [x, y].filter((r) => r.status === 201).length;
    const rejected = [x, y].filter((r) => r.status === 422 || r.status === 409).length;
    check("hanya satu yang berhasil, satunya ditolak (422/409)", ok === 1 && rejected === 1, `${x.status} dan ${y.status}`);
    const finalBalance = (await s.req("/points/summary")).json?.balance;
    check("saldo akhir tepat 0 (tidak minus karena balapan)", finalBalance === 0, `saldo ${finalBalance}`);

    section("Check-out dan pemicu notifikasi");
    const co = await s.req("/attendance/check-out", { method: "POST" });
    check("check-out -> 200", co.status === 200, `${co.status} ${co.text.slice(0, 120)}`);
    const afterOut = await start(s, kasur.id);
    check("mulai laporan setelah check-out -> 403", afterOut.status === 403, `status ${afterOut.status}`);
    const tick = await new Client(base).req("/internal/tick");
    check("/internal/tick tanpa rahasia ditolak (401, atau 503 kalau belum diaktifkan)", tick.status === 401 || tick.status === 503, `status ${tick.status}`);
  } finally {
    section("Membersihkan data uji");
    try {
      await cleanup(deps.storage);
      console.log("  data akun uji dan foto uji dihapus");
    } catch (err) {
      console.log("  GAGAL membersihkan, hapus manual akun __smoke_staff / __smoke_admin:", err);
    }
    if (siteWasEmpty) {
      await prisma.siteSetting.update({ where: { id: 1 }, data: { lat: null, lng: null } }).catch(() => {});
      console.log("  koordinat warnet sementara dikembalikan ke kosong");
    }
    server?.close();
    await prisma.$disconnect();
  }

  console.log(`\nHasil: ${passed} lulus, ${failed} gagal`);
  process.exit(failed === 0 ? 0 : 1);
}

function appendFields(fd: FormData, taskTypeId: number, geo: { lat: number; lng: number; accuracy: number }) {
  fd.append("taskTypeId", String(taskTypeId));
  fd.append("lat", String(geo.lat));
  fd.append("lng", String(geo.lng));
  fd.append("accuracy", String(geo.accuracy));
}

const fileOf = (photo: Buffer) => new Blob([new Uint8Array(photo)], { type: "image/jpeg" });

// Tahap 1: mulai laporan dengan foto sebelum
function start(c: Client, taskTypeId: number, geo = HERE_DEFAULT.value, photo = fakePhoto()) {
  const fd = new FormData();
  appendFields(fd, taskTypeId, geo);
  fd.append("photo", fileOf(photo), "sebelum.jpg");
  return c.req("/reports", { method: "POST", form: fd });
}

// Tahap 2: selesaikan dengan foto sesudah. Kalau server menolak karena jeda minimal (TOO_FAST), tunggu lalu coba lagi.
async function complete(c: Client, id: number, geo = HERE_DEFAULT.value, extra: Record<string, number> = {}, photo = fakePhoto()) {
  let res = await attempt();
  for (let i = 0; i < 3 && res.json?.code === "TOO_FAST"; i++) {
    const wait = Number(/(\d+) detik/.exec(res.json?.error ?? "")?.[1] ?? 5);
    console.log(`    (menunggu ${wait} detik: jeda minimal foto sebelum-sesudah di server)`);
    await sleep((wait + 1) * 1000);
    res = await attempt();
  }
  return res;

  function attempt() {
    const fd = new FormData();
    fd.append("lat", String(geo.lat));
    fd.append("lng", String(geo.lng));
    fd.append("accuracy", String(geo.accuracy));
    for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
    fd.append("photo", fileOf(photo), "sesudah.jpg");
    return c.req(`/reports/${id}/complete`, { method: "POST", form: fd });
  }
}

main().catch(async (err) => {
  console.error("\nSkrip berhenti karena error tak terduga:", err);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
