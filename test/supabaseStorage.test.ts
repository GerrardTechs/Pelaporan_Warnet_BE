import assert from "node:assert/strict";
import { describe, it } from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://x:y@localhost:5432/z";
process.env.JWT_SECRET = "x".repeat(40);

type Err = { message: string; status?: number } | null;

function fakeClient() {
  const objects = new Map<string, { data: Buffer; contentType: string }>();
  const calls: string[] = [];
  let failWith: Err = null;
  const client = {
    storage: {
      from: (bucket: string) => ({
        upload: async (path: string, body: Buffer, opts: { contentType: string; upsert: boolean }) => {
          calls.push(`upload:${bucket}:${opts.upsert}`);
          if (failWith) return { error: failWith };
          objects.set(path, { data: body, contentType: opts.contentType });
          return { error: null };
        },
        download: async (path: string) => {
          calls.push(`download:${bucket}`);
          if (failWith) return { data: null, error: failWith };
          const o = objects.get(path);
          return o
            ? { data: new Blob([new Uint8Array(o.data)]), error: null }
            : { data: null, error: { message: "Object not found", status: 404 } };
        },
        remove: async (paths: string[]) => {
          calls.push(`remove:${bucket}`);
          paths.forEach((p) => objects.delete(p));
          return { error: null };
        },
      }),
    },
  };
  return { client, objects, calls, fail: (e: Err) => { failWith = e; } };
}

describe("SupabasePhotoStorage", () => {
  it("simpan -> buka -> hapus; upsert dimatikan; content type benar; bucket yang dipilih", async () => {
    const { SupabasePhotoStorage } = await import("../src/storage/supabaseStorage");
    const f = fakeClient();
    const store = new SupabasePhotoStorage(f.client, "report-photos");
    const data = Buffer.from([0xff, 0xd8, 0xff, 9, 8, 7]);

    const key = await store.save(data, "jpg", new Date("2026-12-02T00:00:00Z"));
    assert.match(key, /^2026\/12\/[0-9a-f-]{36}\.jpg$/);
    assert.equal(f.objects.get(key)?.contentType, "image/jpeg");
    assert.ok(f.calls.includes("upload:report-photos:false"));

    const opened = await store.open(key);
    assert.equal(opened?.contentType, "image/jpeg");
    assert.equal(opened?.size, data.length);
    const chunks: Buffer[] = [];
    for await (const c of opened!.stream) chunks.push(c as Buffer);
    assert.deepEqual(Buffer.concat(chunks), data);

    await store.delete(key);
    assert.equal(f.objects.size, 0);
    assert.equal(await store.open(key), null); // sudah tidak ada -> null (404 di API)
  });

  it("key berbahaya ditolak tanpa menyentuh storage", async () => {
    const { SupabasePhotoStorage } = await import("../src/storage/supabaseStorage");
    const f = fakeClient();
    const store = new SupabasePhotoStorage(f.client, "report-photos");
    for (const bad of ["../../etc/passwd", "2026/12/abc.jpg", "", "/x"]) {
      assert.equal(await store.open(bad), null, bad);
      await store.delete(bad);
    }
    assert.deepEqual(f.calls, []);
  });

  it("error storage selain 'tidak ditemukan' dilempar (bukan disamarkan jadi 404)", async () => {
    const { SupabasePhotoStorage } = await import("../src/storage/supabaseStorage");
    const f = fakeClient();
    const store = new SupabasePhotoStorage(f.client, "report-photos");
    const key = await store.save(Buffer.from([0xff, 0xd8, 0xff, 1]), "jpg");

    f.fail({ message: "upstream timeout", status: 504 });
    await assert.rejects(() => store.open(key), /upstream timeout/);
    await assert.rejects(() => store.save(Buffer.from([0xff, 0xd8, 0xff, 1]), "jpg"), /Gagal menyimpan foto/);
  });
});
