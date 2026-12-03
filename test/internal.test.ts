import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakeDb } from "../test-utils/fakeDb";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://x:y@localhost:5432/z";
process.env.JWT_SECRET = "x".repeat(40);
process.env.CRON_SECRET = "rahasia-cron-1234567890";

const wibAt = (hhmm: string, date = "2026-12-02") => new Date(`${date}T${hhmm}:00+07:00`); // Rabu

describe("GET/POST /internal/tick (pemicu notifikasi dari luar)", () => {
  let clock = wibAt("22:00");
  const { db, state } = createFakeDb(() => clock);
  const pushed: { endpoint: string; title: string }[] = [];
  const sender = {
    publicKey: "K",
    send: async (sub: { endpoint: string }, p: { title: string }) => {
      pushed.push({ endpoint: sub.endpoint, title: p.title });
      return "ok" as const;
    },
  };
  let baseUrl = "";
  let baseUrlNoPush = "";
  let close: () => void;
  const auth = { authorization: "Bearer rahasia-cron-1234567890" };
  const hit = (headers: Record<string, string> = auth, method = "GET", url = baseUrl) =>
    fetch(url + "/internal/tick", { method, headers });

  before(async () => {
    const { createApp } = await import("../src/app");
    const a = createApp({ db, now: () => clock, push: sender }).listen(0);
    const b = createApp({ db, now: () => clock, push: null }).listen(0);
    baseUrl = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
    baseUrlNoPush = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
    close = () => { a.close(); b.close(); };
  });
  after(() => close());
  beforeEach(() => {
    clock = wibAt("22:00");
    pushed.length = 0;
    state.users = [
      { id: 1, username: "fafa", displayName: "Fafa", role: "STAFF", active: true },
      { id: 2, username: "xiuxiu", displayName: "Xiu-Xiu", role: "STAFF", active: true },
    ];
    state.shifts = [
      { id: 10, userId: 1, dayOfWeek: 3, startMinute: 1170, endMinute: 1320, handoffToId: 2 },
      { id: 20, userId: 2, dayOfWeek: 3, startMinute: 1320, endMinute: 1440, handoffToId: null },
    ];
    state.attendances = [{ id: 1, userId: 1, dateKey: "2026-12-02", shiftId: 10, checkOutAt: null }];
    state.subs = [
      { id: 1, userId: 1, endpoint: "https://fcm.googleapis.com/fafa", p256dh: "p", auth: "a" },
      { id: 2, userId: 2, endpoint: "https://fcm.googleapis.com/xiu", p256dh: "p", auth: "a" },
    ];
    state.logs = [];
  });

  it("tanpa / dengan rahasia salah -> 401, tidak ada notifikasi terkirim", async () => {
    assert.equal((await hit({})).status, 401);
    assert.equal((await hit({ authorization: "Bearer salah" })).status, 401);
    assert.equal((await hit({ authorization: "rahasia-cron-1234567890" })).status, 401); // tanpa "Bearer"
    assert.equal(pushed.length, 0);
  });

  it("rahasia benar (GET seperti Vercel Cron): jam 22.00 mengirim ke Fafa dan Xiu-Xiu", async () => {
    const res = await hit();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.deepEqual(pushed.map((p) => p.title).sort(), ["Giliran kamu jaga", "Shift sudah selesai"]);
  });

  it("dipanggil berulang tiap menit tidak mengirim ganda; method POST juga boleh; PUT ditolak", async () => {
    await hit();
    assert.equal(pushed.length, 2);
    clock = wibAt("22:01");
    await hit(auth, "POST");
    assert.equal(pushed.length, 2);
    assert.equal((await hit(auth, "PUT")).status, 405);
  });

  it("pemicu terlambat 3 menit masih terkejar, 6 menit tidak (jendela 5 menit)", async () => {
    clock = wibAt("22:03");
    await hit();
    assert.equal(pushed.length, 2);

    pushed.length = 0;
    state.logs = [];
    clock = wibAt("22:06"); // lewat jendela ENDED, tersisa pengingat OVERDUE_5 (22:05)
    await hit();
    assert.deepEqual(pushed.map((p) => p.title), ["Segera check-out"]);
  });

  it("server tanpa VAPID -> 503 walau rahasia benar", async () => {
    const res = await hit(auth, "GET", baseUrlNoPush);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "CRON_DISABLED");
  });
});
