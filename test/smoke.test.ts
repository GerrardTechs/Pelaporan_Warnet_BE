import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "file:./test.db";
process.env.JWT_SECRET = "x".repeat(40);

// Fake in-memory db: hanya method yang dipakai tahap 1
type FakeUser = {
  id: number; username: string; displayName: string; passwordHash: string;
  role: "STAFF" | "ADMIN"; mustChangePassword: boolean; active: boolean;
};

describe("auth + catalog (tanpa database sungguhan)", () => {
  let baseUrl = "";
  let close: () => void;
  let makeApp: (max: number) => import("node:http").Server;
  let cookie = "";

  const call = (path: string, init: RequestInit & { json?: unknown } = {}) =>
    fetch(baseUrl + path, {
      method: init.method,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    });

  before(async () => {
    const { hashPassword } = await import("../src/auth/password");
    const { createApp } = await import("../src/app");

    const users: FakeUser[] = [
      { id: 1, username: "fafa", displayName: "Fafa", passwordHash: await hashPassword("rahasia-awal"), role: "STAFF", mustChangePassword: true, active: true },
      { id: 2, username: "nonaktif", displayName: "X", passwordHash: await hashPassword("rahasia-awal"), role: "STAFF", mustChangePassword: false, active: false },
    ];
    const pick = (u: FakeUser, select?: Record<string, boolean>) =>
      select ? Object.fromEntries(Object.keys(select).map((k) => [k, (u as any)[k]])) : { ...u };

    const db: any = {
      user: {
        findUnique: async ({ where, select }: any) => {
          const u = users.find((x) => (where.id !== undefined ? x.id === where.id : x.username === where.username));
          return u ? pick(u, select) : null;
        },
        update: async ({ where, data }: any) => Object.assign(users.find((x) => x.id === where.id)!, data),
      },
      taskType: { findMany: async () => [{ id: 1, slug: "tempat-sampah", name: "Tempat sampah" }] },
      reward: { findMany: async () => [{ id: 1, code: "ps4-1j", costPoints: 10 }] },
    };

    makeApp = (max) => createApp({ db, loginMaxAttempts: max }).listen(0);
    const server = makeApp(50);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  after(() => close());

  it("health ok, endpoint terlindungi menolak tanpa login", async () => {
    assert.equal((await call("/health")).status, 200);
    assert.equal((await call("/auth/me")).status, 401);
    assert.equal((await call("/task-types")).status, 401);
  });

  it("login salah / user tidak ada / user nonaktif ditolak dengan pesan sama", async () => {
    for (const body of [
      { username: "fafa", password: "salah" },
      { username: "tidakada", password: "rahasia-awal" },
      { username: "nonaktif", password: "rahasia-awal" },
    ]) {
      const res = await call("/auth/login", { method: "POST", json: body });
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error, "Username atau password salah");
    }
  });

  it("input tidak valid -> 400", async () => {
    assert.equal((await call("/auth/login", { method: "POST", json: { username: "" } })).status, 400);
  });

  it("login sukses set cookie httpOnly, tapi wajib ganti password dulu", async () => {
    const res = await call("/auth/login", { method: "POST", json: { username: "FAFA", password: "rahasia-awal" } });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /sid=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    cookie = setCookie.split(";")[0];
    const body = await res.json();
    assert.equal(body.user.mustChangePassword, true);
    assert.equal("passwordHash" in body.user, false);

    const blocked = await call("/task-types");
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).code, "PASSWORD_CHANGE_REQUIRED");
  });

  it("ganti password: validasi lalu sukses, katalog terbuka", async () => {
    const bad = (json: unknown) => call("/auth/change-password", { method: "POST", json });
    assert.equal((await bad({ currentPassword: "salah", newPassword: "passwordbaru1" })).status, 400);
    assert.equal((await bad({ currentPassword: "rahasia-awal", newPassword: "pendek" })).status, 400);
    assert.equal((await bad({ currentPassword: "rahasia-awal", newPassword: "rahasia-awal" })).status, 400);
    assert.equal((await bad({ currentPassword: "rahasia-awal", newPassword: "passwordbaru1" })).status, 200);

    assert.equal((await call("/task-types")).status, 200);
    assert.equal((await call("/rewards")).status, 200);
    assert.equal((await (await call("/auth/me")).json()).user.mustChangePassword, false);
  });

  it("cookie palsu ditolak; logout menghapus cookie", async () => {
    const saved = cookie;
    cookie = "sid=token.palsu.sekali";
    assert.equal((await call("/auth/me")).status, 401);
    cookie = saved;

    const out = await call("/auth/logout", { method: "POST" });
    assert.equal(out.status, 200);
    assert.match(out.headers.get("set-cookie") ?? "", /sid=;/);
  });

  it("rate limit login: gagal berulang -> 429", async () => {
    const server = makeApp(3);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/login`;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "fafa", password: "salah" }),
        });
        statuses.push(res.status);
      }
      assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    } finally {
      server.close();
    }
  });
});
