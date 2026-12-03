import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "file:./test.db";
process.env.JWT_SECRET = "x".repeat(40);

const wibAt = (hhmm: string, date = "2026-12-02") => new Date(`${date}T${hhmm}:00+07:00`); // Rabu

const FAFA = { id: 10, userId: 1, dayOfWeek: 3, startMinute: 1170, endMinute: 1320, handoffToId: 2, ownerName: "Fafa", handoffName: "Xiu-Xiu" };
const XIU_NIGHT = { id: 20, userId: 2, dayOfWeek: 3, startMinute: 1320, endMinute: 1440, handoffToId: null, ownerName: "Xiu-Xiu", handoffName: null };
const FAFA_IN = new Set(["1:10:2026-12-02"]);

describe("dueNotifications (fungsi murni)", () => {
  const due = async (hhmm: string, checkedIn = FAFA_IN, date?: string) => {
    const { dueNotifications } = await import("../src/services/handoff");
    return dueNotifications({ shifts: [FAFA, XIU_NIGHT], at: wibAt(hhmm, date), checkedIn });
  };
  const summary = (list: Awaited<ReturnType<typeof due>>) => list.map((d) => `${d.type}:${d.userId}`).sort();

  it("15 menit sebelum selesai -> pengingat ke Fafa, hanya kalau sedang absen", async () => {
    const list = await due("21:45");
    assert.deepEqual(summary(list), ["ENDING_SOON:1"]);
    assert.match(list[0].payload.body, /22:00/);
    assert.match(list[0].payload.body, /Xiu-Xiu/);
    assert.deepEqual(await due("21:45", new Set()), []);
  });

  it("jam 22.00 -> Fafa diberi tahu shift selesai, Xiu-Xiu diberi tahu giliran jaga", async () => {
    const list = await due("22:00");
    assert.deepEqual(summary(list), ["ENDED:1", "HANDOFF_START:2"]);
    assert.match(list.find((d) => d.userId === 1)!.payload.body, /Xiu-Xiu/);
    assert.match(list.find((d) => d.userId === 2)!.payload.body, /Fafa/);
  });

  it("Xiu-Xiu tetap diberi tahu giliran jaga walau Fafa tidak pernah absen", async () => {
    assert.deepEqual(summary(await due("22:00", new Set())), ["HANDOFF_START:2"]);
  });

  it("pengingat ulang +5 dan +10 menit selama belum check-out", async () => {
    assert.deepEqual(summary(await due("22:05")), ["OVERDUE_5:1"]);
    assert.deepEqual(summary(await due("22:10")), ["OVERDUE_10:1"]);
    assert.deepEqual(await due("22:05", new Set()), []);
  });

  it("tick terlambat masih terkejar dalam 5 menit, setelah itu tidak", async () => {
    assert.deepEqual(summary(await due("22:03")), ["ENDED:1", "HANDOFF_START:2"]);
    assert.deepEqual(summary(await due("22:06")), ["OVERDUE_5:1"]);
  });

  it("shift yang selesai 24:00 jatuh tempo tepat 00:00 hari berikutnya", async () => {
    const list = await due("00:00", new Set(["2:20:2026-12-02"]), "2026-12-03");
    assert.deepEqual(summary(list), ["ENDED:2"]);
    assert.equal(list[0].dateKey, "2026-12-02");
    assert.match(list[0].payload.body, /check-out/);
  });

  it("di luar waktu notifikasi -> kosong", async () => {
    assert.deepEqual(await due("20:30"), []);
  });
});

describe("runTick + route push (tanpa database sungguhan)", () => {
  type Sub = { id: number; userId: number; endpoint: string; p256dh: string; auth: string; device: string | null };
  let subs: Sub[] = [];
  let logs: string[] = [];
  let openAttendance: any[] = [];
  let sent: { endpoint: string; title: string; tag?: string }[] = [];
  let goneEndpoints = new Set<string>();

  const FCM = (id: string) => `https://fcm.googleapis.com/fcm/send/${id}`;
  const sender = {
    publicKey: "PUBLIC_KEY_TES",
    send: async (sub: { endpoint: string }, payload: { title: string; tag?: string }) => {
      sent.push({ endpoint: sub.endpoint, title: payload.title, tag: payload.tag });
      return goneEndpoints.has(sub.endpoint) ? ("gone" as const) : ("ok" as const);
    },
  };

  const shiftRows = [FAFA, XIU_NIGHT].map((s) => ({
    ...s, user: { displayName: s.ownerName }, handoffTo: s.handoffName ? { displayName: s.handoffName } : null,
  }));

  let nextId = 1;
  const db: any = {
    user: {
      findUnique: async ({ where }: any) => USERS.find((u) => u.id === where.id || u.username === where.username) ?? null,
    },
    shift: { findMany: async () => shiftRows },
    attendance: { findMany: async () => openAttendance },
    notificationLog: {
      create: async ({ data }: any) => {
        const key = `${data.userId}|${data.shiftId}|${data.dateKey}|${data.type}`;
        if (logs.includes(key)) throw Object.assign(new Error("unique"), { code: "P2002" });
        logs.push(key);
        return data;
      },
    },
    pushSubscription: {
      findMany: async ({ where }: any) => subs.filter((s) => s.userId === where.userId),
      delete: async ({ where }: any) => { subs = subs.filter((s) => s.id !== where.id); },
      deleteMany: async ({ where }: any) => { subs = subs.filter((s) => !(s.endpoint === where.endpoint && s.userId === where.userId)); },
      upsert: async ({ where, update, create }: any) => {
        const found = subs.find((s) => s.endpoint === where.endpoint);
        if (found) return Object.assign(found, update);
        const row = { id: nextId++, ...create };
        subs.push(row);
        return row;
      },
    },
  };

  let USERS: any[] = [];
  let baseUrl = "";
  let baseUrlNoPush = "";
  let close: () => void;
  const cookies: Record<string, string> = {};

  const call = (who: string, path: string, method = "GET", json?: unknown, url = baseUrl) =>
    fetch(url + path, {
      method,
      headers: { "content-type": "application/json", cookie: cookies[who] ?? "" },
      body: json === undefined ? undefined : JSON.stringify(json),
    });
  const subBody = (id: string) => ({ endpoint: FCM(id), keys: { p256dh: "pk", auth: "ak" } });

  before(async () => {
    const { hashPassword } = await import("../src/auth/password");
    const { createApp } = await import("../src/app");
    const pw = await hashPassword("password123");
    USERS = [
      { id: 1, username: "fafa", displayName: "Fafa", passwordHash: pw, role: "STAFF", mustChangePassword: false, active: true },
      { id: 2, username: "xiuxiu", displayName: "Xiu-Xiu", passwordHash: pw, role: "STAFF", mustChangePassword: false, active: true },
    ];
    const a = createApp({ db, loginMaxAttempts: 50, push: sender }).listen(0);
    const b = createApp({ db, loginMaxAttempts: 50, push: null }).listen(0);
    baseUrl = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
    baseUrlNoPush = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
    close = () => { a.close(); b.close(); };
    for (const u of USERS) {
      for (const url of [baseUrl, baseUrlNoPush]) {
        const res = await fetch(url + "/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: u.username, password: "password123" }),
        });
        cookies[u.username + (url === baseUrl ? "" : ":nopush")] = (res.headers.get("set-cookie") ?? "").split(";")[0];
      }
    }
  });
  after(() => close());
  beforeEach(() => {
    subs = []; logs = []; sent = []; goneEndpoints = new Set(); nextId = 1;
    openAttendance = [{ userId: 1, shiftId: 10, dateKey: "2026-12-02" }];
  });

  const sub = (userId: number, id: string): Sub => ({ id: nextId++, userId, endpoint: FCM(id), p256dh: "p", auth: "a", device: null });

  it("runTick: jam 22.00 mengirim ke Fafa dan Xiu-Xiu; tick kedua tidak mengirim ulang", async () => {
    const { runTick } = await import("../src/jobs/scheduler");
    subs = [sub(1, "fafa-hp"), sub(2, "xiu-hp")];
    await runTick({ db, sender, now: () => wibAt("22:00") });
    assert.deepEqual(sent.map((s) => s.endpoint).sort(), [FCM("fafa-hp"), FCM("xiu-hp")]);
    assert.deepEqual(sent.map((s) => s.title).sort(), ["Giliran kamu jaga", "Shift sudah selesai"]);

    sent = [];
    await runTick({ db, sender, now: () => wibAt("22:01") });
    assert.equal(sent.length, 0);
  });

  it("runTick: langganan yang sudah mati (410) dihapus", async () => {
    const { runTick } = await import("../src/jobs/scheduler");
    subs = [sub(1, "mati"), sub(1, "hidup")];
    goneEndpoints.add(FCM("mati"));
    await runTick({ db, sender, now: () => wibAt("22:00") });
    assert.deepEqual(subs.map((s) => s.endpoint), [FCM("hidup")]);
  });

  it("route: butuh login, public-key tersedia", async () => {
    assert.equal((await call("nobody", "/push/public-key")).status, 401);
    const body = await (await call("fafa", "/push/public-key")).json();
    assert.deepEqual(body, { enabled: true, publicKey: "PUBLIC_KEY_TES" });
  });

  it("subscribe: endpoint di luar layanan push resmi ditolak (cegah SSRF)", async () => {
    for (const endpoint of ["https://evil.example.com/x", "http://fcm.googleapis.com/x", "http://localhost:3000/x", "bukan-url"]) {
      const res = await call("fafa", "/push/subscribe", "POST", { endpoint, keys: { p256dh: "p", auth: "a" } });
      assert.equal(res.status, 400, endpoint);
    }
    assert.equal(subs.length, 0);
  });

  it("subscribe: tersimpan; perangkat yang sama dipakai user lain -> berpindah pemilik", async () => {
    assert.equal((await call("fafa", "/push/subscribe", "POST", subBody("hp1"))).status, 201);
    assert.equal(subs[0].userId, 1);
    assert.equal((await call("xiuxiu", "/push/subscribe", "POST", subBody("hp1"))).status, 201);
    assert.equal(subs.length, 1);
    assert.equal(subs[0].userId, 2);
  });

  it("unsubscribe hanya menghapus milik sendiri", async () => {
    subs = [sub(1, "a"), sub(2, "b")];
    await call("fafa", "/push/unsubscribe", "POST", { endpoint: FCM("b") });
    assert.equal(subs.length, 2);
    await call("fafa", "/push/unsubscribe", "POST", { endpoint: FCM("a") });
    assert.deepEqual(subs.map((s) => s.userId), [2]);
  });

  it("test: 404 kalau belum ada perangkat, 200 dan terkirim kalau ada", async () => {
    const none = await call("fafa", "/push/test", "POST");
    assert.equal(none.status, 404);
    assert.equal((await none.json()).code, "NO_SUBSCRIPTION");

    subs = [sub(1, "hp1")];
    const ok = await call("fafa", "/push/test", "POST");
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { devices: 1, delivered: 1 });
    assert.equal(sent[0].title, "Tes notifikasi");
  });

  it("server tanpa VAPID: public-key enabled=false, subscribe -> 503", async () => {
    const key = await (await call("fafa:nopush", "/push/public-key", "GET", undefined, baseUrlNoPush)).json();
    assert.deepEqual(key, { enabled: false, publicKey: null });
    const res = await call("fafa:nopush", "/push/subscribe", "POST", subBody("x"), baseUrlNoPush);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "PUSH_DISABLED");
  });
});
