import { createClient } from "@supabase/supabase-js";
import type { PushSender } from "./services/notifier";
import { config } from "./config";
import { prisma } from "./db";
import { createWebPushSender } from "./services/notifier";
import { DiskPhotoStorage, type PhotoStorage } from "./storage/photoStorage";
import { SupabasePhotoStorage } from "./storage/supabaseStorage";

// Merakit dependensi sungguhan dari environment. Dipakai server lokal dan Vercel.
export function createRuntimeDeps() {
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = config;

  const push: PushSender | null =
    VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && VAPID_SUBJECT
      ? createWebPushSender({ publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY, subject: VAPID_SUBJECT })
      : null;

  let storage: PhotoStorage | null;
  if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
    const client = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    storage = new SupabasePhotoStorage(client, config.SUPABASE_BUCKET);
  } else if (process.env.VERCEL) {
    // Filesystem Vercel tidak permanen: lebih baik menolak upload daripada kehilangan foto diam-diam
    console.warn("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum diisi: upload foto dinonaktifkan.");
    storage = null;
  } else {
    storage = new DiskPhotoStorage(config.UPLOAD_DIR);
  }

  return { db: prisma, push, storage };
}
