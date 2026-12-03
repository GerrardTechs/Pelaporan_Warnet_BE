// Server lokal: listen di port, dan menjalankan scheduler notifikasi di dalam proses (hanya untuk dev).
// Di Vercel, notifikasi dipicu dari luar lewat GET /internal/tick.
import app from "./index";
import { config } from "./config";
import { prisma } from "./db";
import { startScheduler } from "./jobs/scheduler";
import { createRuntimeDeps } from "./bootstrap";

const server = app.listen(config.PORT, () => {
  console.log(`API jalan di http://localhost:${config.PORT}`);
});

const { push } = createRuntimeDeps();
let stopScheduler = () => {};
if (push) {
  stopScheduler = startScheduler({ db: prisma, sender: push, catchUpMinutes: config.NOTIFY_CATCHUP_MINUTES });
  console.log("Scheduler notifikasi lokal aktif.");
} else {
  console.warn("VAPID_* belum diisi: notifikasi push dinonaktifkan. Jalankan `npm run vapid:generate`.");
}

async function shutdown() {
  stopScheduler();
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
