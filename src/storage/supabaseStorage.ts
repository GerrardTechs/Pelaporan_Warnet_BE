import { Readable } from "node:stream";
import { contentTypeOf, isValidPhotoKey, makePhotoKey, type PhotoStorage, type StoredPhoto } from "./photoStorage";

type StorageError = { message: string; status?: number; statusCode?: string | number } | null;

// Bagian minimal dari SupabaseClient yang dipakai (memudahkan tes dengan client palsu)
export interface SupabaseLike {
  storage: {
    from(bucket: string): {
      upload(path: string, body: Buffer, opts: { contentType: string; upsert: boolean }): PromiseLike<{ error: StorageError }>;
      download(path: string): PromiseLike<{ data: Blob | null; error: StorageError }>;
      remove(paths: string[]): PromiseLike<{ error: StorageError }>;
    };
  };
}

const isNotFound = (err: NonNullable<StorageError>) =>
  err.status === 404 || String(err.statusCode) === "404" || /not found/i.test(err.message);

// Penyimpanan foto di Supabase Storage (bucket PRIVATE). Foto tetap disajikan lewat API kita, jadi
// pengecekan hak akses (pemilik/admin) tetap berlaku. Gunakan service role key, hanya di server.
export class SupabasePhotoStorage implements PhotoStorage {
  constructor(
    private client: SupabaseLike,
    private bucket: string,
  ) {}

  async save(data: Buffer, ext: "jpg" | "png" | "webp", at: Date = new Date()) {
    const key = makePhotoKey(ext, at);
    const { error } = await this.client.storage
      .from(this.bucket)
      .upload(key, data, { contentType: contentTypeOf(key), upsert: false });
    if (error) throw new Error(`Gagal menyimpan foto ke storage: ${error.message}`);
    return key;
  }

  async open(key: string): Promise<StoredPhoto | null> {
    if (!isValidPhotoKey(key)) return null;
    const { data, error } = await this.client.storage.from(this.bucket).download(key);
    if (error) {
      if (isNotFound(error)) return null;
      throw new Error(`Gagal mengambil foto dari storage: ${error.message}`);
    }
    if (!data) return null;
    const buf = Buffer.from(await data.arrayBuffer());
    return { stream: Readable.from([buf]), contentType: contentTypeOf(key), size: buf.length };
  }

  async delete(key: string) {
    if (!isValidPhotoKey(key)) return;
    const { error } = await this.client.storage.from(this.bucket).remove([key]);
    if (error) throw new Error(`Gagal menghapus foto dari storage: ${error.message}`);
  }
}
