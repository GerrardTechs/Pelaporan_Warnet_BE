import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

export interface StoredPhoto {
  stream: Readable;
  contentType: string;
  size: number;
}

// Lapisan storage. Sekarang disk; kalau nanti pindah ke S3/R2 cukup buat implementasi lain.
export interface PhotoStorage {
  save(data: Buffer, ext: "jpg" | "png" | "webp", at?: Date): Promise<string>; // mengembalikan key
  open(key: string): Promise<StoredPhoto | null>;
  delete(key: string): Promise<void>;
}

export const KEY_RE = /^\d{4}\/\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;
const CONTENT_TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
export const contentTypeOf = (key: string) => CONTENT_TYPES[key.slice(key.lastIndexOf(".") + 1)];
export const isValidPhotoKey = (key: string) => KEY_RE.test(key);

// Key selalu berbentuk YYYY/MM/uuid.ext
export function makePhotoKey(ext: "jpg" | "png" | "webp", at: Date = new Date()): string {
  return `${at.getUTCFullYear()}/${String(at.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.${ext}`;
}

export class DiskPhotoStorage implements PhotoStorage {
  private root: string;
  constructor(root: string) {
    this.root = path.resolve(root);
  }

  // Key hanya boleh berbentuk YYYY/MM/uuid.ext, jadi tidak mungkin keluar dari folder upload
  private resolve(key: string): string | null {
    if (!KEY_RE.test(key)) return null;
    const full = path.resolve(this.root, key);
    return full.startsWith(this.root + path.sep) ? full : null;
  }

  async save(data: Buffer, ext: "jpg" | "png" | "webp", at: Date = new Date()) {
    const key = makePhotoKey(ext, at);
    const full = this.resolve(key)!;
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data, { flag: "wx", mode: 0o640 });
    return key;
  }

  async open(key: string): Promise<StoredPhoto | null> {
    const full = this.resolve(key);
    if (!full) return null;
    try {
      const stat = await fs.stat(full);
      return { stream: createReadStream(full), contentType: contentTypeOf(key), size: stat.size };
    } catch {
      return null;
    }
  }

  async delete(key: string) {
    const full = this.resolve(key);
    if (full) await fs.rm(full, { force: true });
  }
}
