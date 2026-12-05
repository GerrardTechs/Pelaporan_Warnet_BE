import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakeDb } from "../test-utils/fakeDb";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://x:y@localhost:5432/z";
process.env.REPORT_MIN_DURATION_SECONDS = "0";
process.env.JWT_SECRET = "x".repeat(40);

const wibAt = (hhmm: string, date = "2026-12-02") => new Date(`${date}T${hhmm}:00+07:00`);

describe("leaderboard, tukar poin, dan pembatalan laporan (tanpa database sungguhan)", () => {
  let clock = wibAt("20:00");
  const { db, state } = createFakeDb(() => clock);
  let baseUrl = "";
  let close: () => void;
  const cookies: Record<string, string> = {};
  const pushed: { endpoint: string; title: string; body: string }[] = [];

  const sender = {
    publicKey: "K",
    send: async (sub: { endpoint: string }, p: { title: string; body: string }) => {
      pushed.push({ endpoint: sub.endpoint, title: p.title, body: p.body });
      return "ok" as const;
    },
  };
  const files = new Map<string, Buffer>();
  let seq = 0;
  const storage = {
    save: async (data: Buffer, ext: string) => { const k = `mem/${++seq}.${ext}`; files.set(k, data); return k; },
    open: async (k: string) => { const d = files.get(k); return d ? { stream: Readable.from([d]), contentType: "image/jpeg", size: d.length } : null; },
    delete: async (k: string) => { files.delete(k); },
  };

  const req = (who: string, path: string, method = "GET", json?: unknown) =>
    fetch(baseUrl + path, {
      method,
      headers: { "content-type": "application/json", cookie: cookies[who] ?? "" },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
  // Laporan dua tahap (jeda minimal 0 detik di tes ini). Mengembalikan respons tahap "selesai".
  const photoForm = (fields: Record<string, string>) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(500)]);
    fd.append("photo", new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), "f.jpg");
    return fd;
  };
  const report = async (who: string, taskTypeId: string, extra: Record<string, string> = {}) => {
    const geo = { lat: "-5.4", lng: "105.26", accuracy: "10" };
    const started = await fetch(baseUrl + "/reports", {
      method: "POST", headers: { cookie: cookies[who] }, body: photoForm({ taskTypeId, ...geo }),
    });
    const id = (await started.json()).report.id;
    return fetch(baseUrl + `/reports/${id}/complete`, {
      method: "POST", headers: { cookie: cookies[who] }, body: photoForm({ ...geo, ...extra }),
    });
  };
  const advance = (s = 60) => { clock = new Date(clock.getTime() + s * 1000); };
  const ledger = (userId: number, reason: string, delta: number, createdAt = clock) =>
    state.ledger.push({ id: state.ledger.length + 1, userId, reason, delta, createdAt });
  const balanceOf = (userId: number) => state.ledger.filter((l) => l.userId === userId).reduce((s, l) => s + l.delta, 0);

  before(async () => {
    const { hashPassword } = await import("../src/auth/password");
    const { createApp } = await import("../src/app");
    const pw = await hashPassword("password123");
    const mk = (id: number, username: string, displayName: string, role = "STAFF") => ({
      id, username, displayName, passwordHash: pw, role, mustChangePassword: false, active: true,
    });
    state.users = [mk(1, "fafa", "Fafa"), mk(2, "xiuxiu", "Xiu-Xiu"), mk(3, "erin", "Erin"), mk(4, "admin", "Admin", "ADMIN")];
    state.tasks = [
      { id: 1, name: "Tempat sampah", allowsQuantity: false, qtyPerAward: 2, pointsPerAward: 1, active: true, sortOrder: 0 },
      { id: 2, name: "Meja komputer", allowsQuantity: true, qtyPerAward: 25, pointsPerAward: 5, active: true, sortOrder: 1 },
    ];
    state.rewards = [
      { id: 1, code: "komputer-1j", category: "KOMPUTER", label: "Komputer 1 jam", costPoints: 20, active: true, sortOrder: 0 },
      { id: 2, code: "ps4-1j", category: "PS4", label: "PS4 1 jam", costPoints: 10, active: true, sortOrder: 1 },
      { id: 3, code: "lama", category: "JAJAN", label: "Reward lama", costPoints: 5, active: false, sortOrder: 2 },
    ];
    const server = createApp({ db, loginMaxAttempts: 100, now: () => clock, push: sender, storage }).listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
    for (const u of state.users) {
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
    clock = wibAt("20:00");
    state.reports = []; state.progress = []; state.ledger = []; state.redemptions = []; state.txError = null;
    state.attendances = [
      { id: 1, userId: 1, dateKey: "2026-12-02", shiftId: null, checkInAt: wibAt("09:00"), checkOutAt: null },
      { id: 2, userId: 2, dateKey: "2026-12-02", shiftId: null, checkInAt: wibAt("09:00"), checkOutAt: null },
    ];
    state.subs = [
      { id: 1, userId: 4, endpoint: "https://fcm.googleapis.com/admin-hp", p256dh: "p", auth: "a" },
      { id: 2, userId: 1, endpoint: "https://fcm.googleapis.com/fafa-hp", p256dh: "p", auth: "a" },
    ];
    pushed.length = 0; files.clear(); seq = 0;
  });

  // ---------------- leaderboard ----------------
  it("leaderboard: pakai poin yang diperoleh (bukan saldo), admin tidak ikut, skor sama = peringkat sama", async () => {
    ledger(1, "REPORT", 12);
    ledger(1, "REDEEM", -5); // menukar poin tidak menurunkan peringkat
    ledger(1, "REFUND", 5); // refund tidak menaikkan peringkat
    ledger(2, "REPORT", 12);
    ledger(3, "REPORT", 3);
    ledger(3, "REPORT", 50, wibAt("10:00", "2026-11-20")); // bulan lalu
    ledger(4, "REPORT", 99); // admin tidak ikut

    const month = await (await req("fafa", "/leaderboard")).json();
    assert.equal(month.period, "month");
    assert.equal(month.monthKey, "2026-12");
    assert.deepEqual(month.items.map((i: any) => [i.name, i.points, i.rank]), [["Fafa", 12, 1], ["Xiu-Xiu", 12, 1], ["Erin", 3, 3]]);
    assert.deepEqual(month.items.map((i: any) => i.isMe), [true, false, false]);

    const all = await (await req("xiuxiu", "/leaderboard?period=all")).json();
    assert.deepEqual(all.items.map((i: any) => [i.name, i.points]), [["Erin", 53], ["Fafa", 12], ["Xiu-Xiu", 12]]);

    assert.equal((await req("fafa", "/leaderboard?period=tahun")).status, 400);
    assert.equal((await req("nobody", "/leaderboard")).status, 401);
    assert.equal((await (await req("fafa", "/leaderboard?limit=1")).json()).items.length, 1);
  });

  // ---------------- tukar poin ----------------
  it("tukar poin: ditolak kalau poin kurang, tidak ada yang berubah", async () => {
    ledger(1, "REPORT", 15);
    const res = await req("fafa", "/redemptions", "POST", { rewardId: 1 }); // butuh 20
    assert.equal(res.status, 422);
    assert.equal((await res.json()).code, "INSUFFICIENT_POINTS");
    assert.equal(state.redemptions.length, 0);
    assert.equal(balanceOf(1), 15);
  });

  it("tukar poin: sukses -> PENDING, saldo berkurang, admin dikabari", async () => {
    ledger(1, "REPORT", 25);
    const res = await req("fafa", "/redemptions", "POST", { rewardId: 1 });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.redemption.status, "PENDING");
    assert.equal(body.balance, 5);
    assert.equal(balanceOf(1), 5);
    const last = state.ledger[state.ledger.length - 1];
    assert.deepEqual([last.reason, last.delta, last.refId], ["REDEEM", -20, body.redemption.id]);

    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].endpoint, "https://fcm.googleapis.com/admin-hp");
    assert.match(pushed[0].body, /Fafa.*Komputer 1 jam/);
  });

  it("tukar poin: reward tidak ada / nonaktif 404; input salah 400; bentrok transaksi 409", async () => {
    ledger(1, "REPORT", 100);
    assert.equal((await req("fafa", "/redemptions", "POST", { rewardId: 99 })).status, 404);
    assert.equal((await req("fafa", "/redemptions", "POST", { rewardId: 3 })).status, 404);
    assert.equal((await req("fafa", "/redemptions", "POST", { rewardId: "x" })).status, 400);

    state.txError = Object.assign(new Error("serialization"), { code: "P2034" });
    const res = await req("fafa", "/redemptions", "POST", { rewardId: 2 });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "CONFLICT");
    assert.equal(balanceOf(1), 100);
  });

  it("daftar penukaran: staf miliknya, admin semua + filter + paginasi", async () => {
    ledger(1, "REPORT", 100); ledger(2, "REPORT", 100);
    await req("fafa", "/redemptions", "POST", { rewardId: 2 });
    await req("xiuxiu", "/redemptions", "POST", { rewardId: 2 });
    await req("fafa", "/redemptions", "POST", { rewardId: 1 });

    const mine = await (await req("fafa", "/redemptions")).json();
    assert.deepEqual(mine.items.map((i: any) => i.reward), ["Komputer 1 jam", "PS4 1 jam"]);
    assert.equal((await req("fafa", "/redemptions?userId=2")).status, 403);

    const all = await (await req("admin", "/redemptions")).json();
    assert.equal(all.items.length, 3);
    assert.equal((await (await req("admin", "/redemptions?userId=2")).json()).items.length, 1);
    assert.equal((await (await req("admin", "/redemptions?status=DONE")).json()).items.length, 0);

    const p1 = await (await req("admin", "/redemptions?limit=2")).json();
    assert.ok(p1.nextCursor);
    const p2 = await (await req("admin", `/redemptions?limit=2&cursor=${p1.nextCursor}`)).json();
    assert.equal(p2.items.length, 1);
    assert.equal(p2.nextCursor, null);
  });

  it("konfirmasi: staf tidak bisa DONE; pemilik bisa batal (refund sekali saja); admin DONE lalu pemilik dikabari", async () => {
    ledger(1, "REPORT", 40);
    const r1 = (await (await req("fafa", "/redemptions", "POST", { rewardId: 1 })).json()).redemption.id;
    const r2 = (await (await req("fafa", "/redemptions", "POST", { rewardId: 1 })).json()).redemption.id;
    assert.equal(balanceOf(1), 0);
    pushed.length = 0;

    assert.equal((await req("fafa", `/redemptions/${r1}`, "PATCH", { status: "DONE" })).status, 403);
    assert.equal((await req("xiuxiu", `/redemptions/${r1}`, "PATCH", { status: "CANCELLED" })).status, 404);
    assert.equal((await req("admin", `/redemptions/${r1}`, "PATCH", { status: "SELESAI" })).status, 400);

    // pemilik membatalkan -> poin kembali
    assert.equal((await req("fafa", `/redemptions/${r1}`, "PATCH", { status: "CANCELLED" })).status, 200);
    assert.equal(balanceOf(1), 20);
    const refund = state.ledger[state.ledger.length - 1];
    assert.deepEqual([refund.reason, refund.delta], ["REFUND", 20]);
    const again = await req("fafa", `/redemptions/${r1}`, "PATCH", { status: "CANCELLED" });
    assert.equal(again.status, 409);
    assert.equal(balanceOf(1), 20); // tidak refund dobel

    // admin menyelesaikan
    const done = await req("admin", `/redemptions/${r2}`, "PATCH", { status: "DONE" });
    assert.equal(done.status, 200);
    assert.equal(state.redemptions.find((r) => r.id === r2)!.status, "DONE");
    assert.ok(state.redemptions.find((r) => r.id === r2)!.resolvedAt);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].endpoint, "https://fcm.googleapis.com/fafa-hp");
    assert.equal(pushed[0].title, "Penukaran selesai");

    // sudah DONE -> tidak bisa dibatalkan lagi
    assert.equal((await req("admin", `/redemptions/${r2}`, "PATCH", { status: "CANCELLED" })).status, 409);
    assert.equal(balanceOf(1), 20);
  });

  it("admin membatalkan penukaran milik staf -> refund dan staf dikabari", async () => {
    ledger(1, "REPORT", 20);
    const id = (await (await req("fafa", "/redemptions", "POST", { rewardId: 1 })).json()).redemption.id;
    pushed.length = 0;
    assert.equal((await req("admin", `/redemptions/${id}`, "PATCH", { status: "CANCELLED" })).status, 200);
    assert.equal(balanceOf(1), 20);
    assert.equal(pushed[0].title, "Penukaran dibatalkan");
  });

  // ---------------- pembatalan laporan oleh admin ----------------
  it("batal laporan: poin ditarik, progres dikoreksi, total poin tetap konsisten", async () => {
    await report("fafa", "1"); // sampah #1 -> 0 poin
    advance();
    await report("fafa", "1"); // sampah #2 -> +1 poin
    assert.equal(balanceOf(1), 1);

    assert.equal((await req("fafa", "/reports/1/void", "POST", { reason: "foto lama" })).status, 403);
    assert.equal((await req("admin", "/reports/1/void", "POST", { reason: "x" })).status, 400);
    assert.equal((await req("admin", "/reports/99/void", "POST", { reason: "foto lama" })).status, 404);

    const res = await req("admin", "/reports/1/void", "POST", { reason: "foto lama" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual([body.pointsReversed, body.progressTotal], [1, 1]);
    assert.equal(balanceOf(1), 0);
    const v = state.ledger[state.ledger.length - 1];
    assert.deepEqual([v.reason, v.delta], ["VOID", -1]);
    assert.equal(state.reports[0].voidedById, 4);

    assert.equal((await req("admin", "/reports/1/void", "POST", { reason: "foto lama" })).status, 409);
    assert.equal(balanceOf(1), 0); // tidak ditarik dua kali

    // laporan baru: total valid sekarang 2 -> tepat 1 poin, bukan 2
    advance();
    await report("fafa", "1");
    assert.equal(balanceOf(1), 1);

    const history = await (await req("fafa", "/reports")).json();
    const voided = history.items.find((i: any) => i.id === 1);
    assert.equal(voided.voided, true);
    assert.equal(voided.voidReason, "foto lama");
    assert.equal(history.items.find((i: any) => i.id === 2).voided, false);
  });

  it("batal laporan tanpa poin: hanya progres yang turun, tidak ada entri ledger", async () => {
    await report("fafa", "2", { quantity: "10" }); // 10 unit -> 0 poin
    const before = state.ledger.length;
    const res = await (await req("admin", "/reports/1/void", "POST", { reason: "jumlah dibesar-besarkan" })).json();
    assert.deepEqual([res.pointsReversed, res.progressTotal], [0, 0]);
    assert.equal(state.ledger.length, before);
  });

  it("batal laporan memengaruhi leaderboard, dan saldo boleh negatif kalau poin sudah ditukar", async () => {
    await report("fafa", "2", { quantity: "25" }); // +5 poin
    ledger(1, "REPORT", 15); // total diperoleh 20
    const id = (await (await req("fafa", "/redemptions", "POST", { rewardId: 1 })).json()).redemption.id; // -20
    assert.ok(id);
    assert.equal(balanceOf(1), 0);

    await req("admin", "/reports/1/void", "POST", { reason: "tidak sah" }); // tarik 5 poin
    assert.equal(balanceOf(1), -5);
    const lb = await (await req("fafa", "/leaderboard")).json();
    assert.equal(lb.items.find((i: any) => i.name === "Fafa").points, 15);

    const summary = await (await req("fafa", "/points/summary")).json();
    assert.equal(summary.balance, -5);
    assert.equal(summary.earnedThisMonth, 15);
  });

  it("ringkasan poin: refund tidak dihitung sebagai poin yang diperoleh", async () => {
    ledger(1, "REPORT", 10);
    ledger(1, "REFUND", 20);
    const s = await (await req("fafa", "/points/summary")).json();
    assert.equal(s.balance, 30);
    assert.equal(s.earnedThisMonth, 10);
  });
});
