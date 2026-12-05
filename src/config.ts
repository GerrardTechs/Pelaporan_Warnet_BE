import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, "JWT_SECRET minimal 32 karakter"),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Web Push (opsional; kalau kosong, notifikasi nonaktif). Buat dengan: npm run vapid:generate
  VAPID_PUBLIC_KEY: z.string().optional().transform((v) => v || undefined),
  VAPID_PRIVATE_KEY: z.string().optional().transform((v) => v || undefined),
  VAPID_SUBJECT: z.string().optional().transform((v) => v || undefined), // mailto:kamu@email.com
  // Foto laporan. Supabase Storage dipakai kalau SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY terisi, kalau tidak: folder lokal.
  UPLOAD_DIR: z.string().default("./uploads"),
  // Vercel membatasi body request fungsi ~4,5 MB, jadi default 4 MB. Frontend sebaiknya mengompres foto < 1 MB.
  MAX_PHOTO_MB: z.coerce.number().positive().default(4),
  SUPABASE_URL: z.string().optional().transform((v) => v || undefined),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional().transform((v) => v || undefined),
  SUPABASE_BUCKET: z.string().default("report-photos"),
  // Pemicu notifikasi dari luar (serverless tidak punya proses yang hidup terus)
  CRON_SECRET: z.string().min(16, "CRON_SECRET minimal 16 karakter").optional().or(z.literal("").transform(() => undefined)),
  NOTIFY_CATCHUP_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  // Jeda minimal antara foto sebelum dan sesudah (cegah pasangan foto palsu yang dikirim beruntun)
  REPORT_MIN_DURATION_SECONDS: z.coerce.number().int().min(0).default(30),
  // Laporan yang belum diselesaikan lebih lama dari ini dianggap kedaluwarsa
  REPORT_OPEN_HOURS: z.coerce.number().positive().default(12),
  // Geofence & absen
  GEO_MAX_ACCURACY_M: z.coerce.number().positive().default(50), // tolak kalau akurasi GPS lebih buruk dari ini
  SHIFT_EARLY_MINUTES: z.coerce.number().int().min(0).default(30), // boleh absen sekian menit sebelum shift
  SHIFT_LATE_GRACE_MINUTES: z.coerce.number().int().min(0).default(10), // lewat sekian menit dianggap LATE
});

export const config = schema.parse(process.env);
