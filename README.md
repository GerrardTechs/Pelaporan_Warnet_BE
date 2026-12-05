# warnet-api

Backend aplikasi pelaporan kebersihan warnet: login, absen + geofence, lapor kebersihan + foto + poin,
leaderboard, tukar poin, notifikasi jam jaga. Belum ada: frontend.

## Arsitektur deploy

```
Vercel project "web"  (frontend, nanti)  --rewrite /api/*-->  Vercel project "api" (repo ini, Express)
                                                                   |-- Supabase Postgres (data)
                                                                   |-- Supabase Storage (foto, bucket private)
Pemicu tiap menit (Vercel Cron Pro / Supabase pg_cron / cron eksternal) --> GET /internal/tick (notifikasi)
```
Frontend memanggil `/api/...` pada domainnya sendiri, jadi cookie login tetap satu situs (tanpa CORS, aman di Safari/iPhone).

## 1. Siapkan Supabase
1. Buat project (pilih region terdekat, mis. Singapore). Simpan password database.
2. Dashboard -> **Connect**, salin dua string koneksi:
   - **Transaction pooler** (port 6543) -> `DATABASE_URL`, tambahkan `?pgbouncer=true&connection_limit=1` di ujungnya.
   - **Session pooler** (port 5432) -> `DIRECT_URL` (dipakai untuk migrasi).
3. Storage -> **New bucket** bernama `report-photos`, biarkan **Private**.
4. Project Settings -> API: salin **Project URL** (`SUPABASE_URL`) dan **service_role key** (`SUPABASE_SERVICE_ROLE_KEY`).
   Service role key itu rahasia: hanya di environment server, jangan di frontend dan jangan di-commit.

## 2. Lokal: migrasi dan data awal
```bash
npm install                      # otomatis menjalankan prisma generate
cp .env.example .env             # isi JWT_SECRET, DATABASE_URL, DIRECT_URL, SUPABASE_*, CRON_SECRET
npx prisma migrate dev --name init   # sudah punya migrasi sebelumnya? jalankan: npx prisma migrate dev --name before-after-photos
npm run db:seed                  # catat password awal tiap akun, hanya muncul sekali
npm run vapid:generate           # salin kunci ke VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY
npm run dev                      # http://localhost:3000 (scheduler notifikasi jalan di dalam proses)
npm test                         # 73 tes, tidak butuh database
```
Kalau tidak mengisi `SUPABASE_*`, saat dev foto disimpan di folder `uploads/`.

**Kunci tabel dari Data API Supabase (disarankan).** Supabase membuka tabel di schema `public` lewat Data API.
Kita tidak memakainya, jadi aktifkan Row Level Security tanpa policy supaya kunci anon tidak bisa membaca apa pun.
Jalankan sekali di SQL Editor (koneksi Prisma memakai role pemilik tabel sehingga tidak terpengaruh):
```sql
do $$ declare r record; begin
  for r in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', r.tablename);
  end loop;
end $$;
```
Lihat isi database: Supabase Dashboard -> **Table Editor**.

## 3. Deploy backend ke Vercel
1. Vercel -> Add New Project -> pilih repo ini (Root Directory = folder proyek ini). Framework: Express (terdeteksi otomatis; `src/index.ts` mengekspor app).
2. Settings -> Environment Variables: semua isi `.env` kecuali `PORT`. Set `NODE_ENV=production` dan `TRUST_PROXY=1`.
3. Settings -> Functions -> Function Region: samakan dengan region Supabase (mis. Singapore).
4. Deploy, lalu cek `https://NAMA-APIMU.vercel.app/health` -> `{"ok":true}`.
5. Migrasi database dijalankan manual dari komputermu (langkah 2), bukan saat build.
6. Login sebagai `admin` lalu `PUT /admin/site` untuk koordinat warnet.

Belum diuji di Vercel dari sisi pengembangan: kalau build mengeluh soal entrypoint, kabari dengan pesan errornya.

## 4. Pemicu notifikasi jam jaga (wajib dipilih satu)
Serverless tidak punya proses yang hidup terus, jadi `setInterval` tidak bisa dipakai. Sesuatu dari luar harus memanggil
`GET /internal/tick` **tiap menit** dengan header `Authorization: Bearer <CRON_SECRET>`:

| Opsi | Catatan |
|---|---|
| Vercel Cron (paket Pro) | Tambahkan `"crons": [{"path": "/internal/tick", "schedule": "* * * * *"}]` ke `vercel.json`. Vercel otomatis mengirim `Authorization: Bearer $CRON_SECRET`. **Jangan** menaruhnya di paket Hobby: cron Hobby hanya sekali sehari dan deploy akan gagal. |
| Supabase `pg_cron` + `pg_net` | Gratis di tempat yang sama dengan database; belum kuuji. Contoh (SQL Editor): `select cron.schedule('warnet-tick', '* * * * *', $$ select net.http_get(url := 'https://NAMA-APIMU.vercel.app/internal/tick', headers := '{"Authorization": "Bearer ISI_CRON_SECRET"}'::jsonb) $$);` |
| Layanan cron eksternal | Harus bisa mengirim header kustom dan interval 1 menit. |

`NOTIFY_CATCHUP_MINUTES` (default 5): pemicu yang terlambat sampai sekian menit masih mengirim notifikasi. Setiap notifikasi hanya terkirim sekali.

## 5. Frontend (nanti)
Di `vercel.json` project frontend:
```json
{ "rewrites": [{ "source": "/api/:path*", "destination": "https://NAMA-APIMU.vercel.app/:path*" }] }
```
Frontend memanggil `/api/...` secara relatif. Foto dikompres di sisi klien (< 1 MB): fungsi Vercel menolak body di atas ~4,5 MB.

## Batasan paket gratis yang perlu diketahui
- Supabase Free menjeda project yang hampir tanpa aktivitas database selama seminggu. Pemicu tiap menit dan pemakaian harian biasanya cukup menjaganya, tapi tidak dijamin.
- Storage Supabase Free hanya 1 GB. Dengan foto ~300 KB itu sekitar 3.000 foto; pantau pemakaiannya.
- Vercel Hobby hanya untuk pemakaian pribadi non-komersial (cek ketentuan terbarunya); aplikasi untuk operasional usaha mungkin memerlukan Pro.
- Cold start fungsi serverless membuat request pertama setelah lama sepi terasa lebih lambat.

## Endpoint
| Method | Path | Keterangan |
|---|---|---|
| GET | /health | cek server |
| GET/POST | /internal/tick | pemicu notifikasi (Bearer `CRON_SECRET`) |
| POST | /auth/login | `{username, password}` -> cookie `sid` (httpOnly) |
| POST | /auth/logout | hapus cookie |
| GET | /auth/me | user yang login |
| POST | /auth/change-password | `{currentPassword, newPassword}` |
| GET | /task-types, /rewards | isi dropdown dan daftar rewards |
| GET | /attendance/status | jumlah hari absen bulan ini, absen berjalan, shift sekarang |
| POST | /attendance/check-in | `{lat, lng, accuracy}`, divalidasi geofence + jadwal |
| POST | /attendance/check-out | |
| GET | /site | nama + radius (tanpa koordinat) |
| GET/PUT | /admin/site | admin: atur koordinat dan radius warnet |
| POST | /reports | **mulai laporan** (foto SEBELUM): multipart `photo`, `taskTypeId`, `lat`, `lng`, `accuracy` -> status IN_PROGRESS |
| POST | /reports/:id/complete | **selesaikan** (foto SESUDAH): multipart `photo`, `lat`, `lng`, `accuracy`, `quantity` (wajib hanya untuk tugas berjumlah) -> poin diberikan |
| DELETE | /reports/:id | batalkan laporan milik sendiri yang belum selesai |
| GET | /reports | riwayat (staf: milik sendiri; admin: semua, `?userId=`), `?status=IN_PROGRESS\|COMPLETED`, `?limit=&cursor=` |
| GET | /reports/:id/photo/:kind | foto `before` atau `after`, hanya pemilik dan admin |
| POST | /reports/:id/void | admin: batalkan laporan `{reason}`, poin ditarik |
| GET | /points/summary | saldo, poin bulan ini, progres tiap jenis tugas |
| GET | /leaderboard | `?period=month` (default) atau `all`, `?limit=` |
| POST | /redemptions | `{rewardId}` tukar poin, status PENDING |
| GET | /redemptions | milik sendiri (admin: semua, `?status=` `?userId=`) |
| PATCH | /redemptions/:id | `{status: DONE\|CANCELLED}`: DONE hanya admin; pemilik boleh batalkan selama PENDING |
| GET | /push/public-key | kunci VAPID publik |
| POST | /push/subscribe, /push/unsubscribe, /push/test | langganan notifikasi |

Semua endpoint selain `/health`, `/auth/*`, dan `/internal/tick` wajib login dan sudah mengganti password awal.

## Aturan penting
- **Absen:** harus di dalam radius dan akurasi GPS cukup. User berjadwal (Xiu-Xiu, Fafa) hanya bisa absen di jendela shift
  (mulai 30 menit sebelum, telat > 10 menit = LATE). Erin tanpa jadwal bisa absen kapan saja. Absen yang lupa check-out ditutup otomatis di jam selesai shift.
- **Lapor (dua tahap):** (1) *mulai* dengan foto sebelum: wajib sudah absen dan shift belum lewat, di dalam radius, satu laporan terbuka per jenis tugas.
  (2) *selesai* dengan foto sesudah: di dalam radius, jeda minimal `REPORT_MIN_DURATION_SECONDS` sejak foto sebelum, jumlah wajib untuk tugas berjumlah.
  Poin hanya diberikan saat selesai. Setiap foto punya lokasi dan jam dari server. Laporan yang tidak diselesaikan dalam `REPORT_OPEN_HOURS` kedaluwarsa.
  Foto JPG/PNG/WebP (dicek dari isi file), maksimal `MAX_PHOTO_MB` per foto. Foto yang sama persis tidak bisa dipakai ulang (SHA-256), dan foto sesudah tidak boleh sama dengan foto sebelum.
  Satu foto per request, jadi tiap request jauh di bawah batas body ~4,5 MB fungsi Vercel.
- **Poin akumulatif** per user per jenis tugas: tiap kelipatan `qtyPerAward` dapat `pointsPerAward` poin. Sisa tersimpan sebagai progres.
- **Ledger:** saldo = jumlah seluruh entri (REPORT +, REDEEM -, REFUND +, VOID -, ADJUST). Leaderboard memakai REPORT + VOID saja.
- **Batal laporan (admin)** hanya untuk laporan yang sudah selesai; menarik poin sebesar kontribusi jumlah laporan itu terhadap total; saldo bisa negatif kalau poin sudah ditukar.
- **Tukar poin:** transaksi Serializable; admin dikabari lewat push, pemilik dikabari saat diproses.
- **Notifikasi jam jaga:** 15 menit sebelum selesai (pemilik shift, jika sedang absen), tepat selesai (pemilik + penerus), +5 dan +10 menit selama belum check-out.

## Konfigurasi opsional
`REPORT_MIN_DURATION_SECONDS` (30), `REPORT_OPEN_HOURS` (12), `GEO_MAX_ACCURACY_M` (50), `SHIFT_EARLY_MINUTES` (30), `SHIFT_LATE_GRACE_MINUTES` (10), `NOTIFY_CATCHUP_MINUTES` (5).
Jadwal shift di seed dianggap sama setiap hari; ubah di `prisma/seed.ts`. Komputer 3 jam diseed 55 poin.

## Frontend (nanti)
`client-snippets/sw.js` (service worker) dan `client-snippets/enablePush.ts` (tombol "Aktifkan notifikasi"). Belum dites di perangkat sungguhan.
Di iPhone, notifikasi hanya jalan kalau PWA sudah di-Add to Home Screen (iOS 16.4+).
