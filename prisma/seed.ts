import crypto from "node:crypto";
import { PrismaClient, RewardCategory, Role } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

const minutes = (h: number, m = 0) => h * 60 + m;

const USERS = [
  { username: "admin", displayName: "Admin", role: Role.ADMIN },
  { username: "erin", displayName: "Erin", role: Role.STAFF },
  { username: "xiuxiu", displayName: "Xiu-Xiu", role: Role.STAFF },
  { username: "fafa", displayName: "Fafa", role: Role.STAFF },
];

// qtyPerAward x -> pointsPerAward poin. Akumulatif, jadi 25 unit komputer = 5 poin, dst.
const TASK_TYPES = [
  { slug: "tempat-sampah", name: "Tempat sampah", allowsQuantity: false, unitLabel: null, qtyPerAward: 2, pointsPerAward: 1 },
  { slug: "meja-komputer", name: "Meja komputer", allowsQuantity: true, unitLabel: "unit", qtyPerAward: 25, pointsPerAward: 5 },
  { slug: "tempat-ps", name: "Tempat PS", allowsQuantity: false, unitLabel: null, qtyPerAward: 9, pointsPerAward: 3 },
  { slug: "sapu-pel-warnet", name: "Nyapu + ngepel bagian warnet", allowsQuantity: false, unitLabel: null, qtyPerAward: 3, pointsPerAward: 2 },
  { slug: "kasur-lantai-atas", name: "Beberes area kasur lantai atas", allowsQuantity: false, unitLabel: null, qtyPerAward: 1, pointsPerAward: 5 },
  { slug: "sapu-pel-dapur", name: "Nyapu + ngepel bagian dapur", allowsQuantity: false, unitLabel: null, qtyPerAward: 2, pointsPerAward: 2 },
];

const REWARDS = [
  { code: "komputer-1j", category: RewardCategory.KOMPUTER, label: "Komputer 1 jam", costPoints: 20 },
  { code: "komputer-2j", category: RewardCategory.KOMPUTER, label: "Komputer 2 jam", costPoints: 35 },
  { code: "komputer-3j", category: RewardCategory.KOMPUTER, label: "Komputer 3 jam", costPoints: 55 }, // teks awal tertulis 50, daftar tertulis 55
  { code: "ps4-1j", category: RewardCategory.PS4, label: "PS4 1 jam", costPoints: 10 },
  { code: "ps4-2j", category: RewardCategory.PS4, label: "PS4 2 jam", costPoints: 20 },
  { code: "jajan-10", category: RewardCategory.JAJAN, label: "Jajan Rp10.000", costPoints: 10 },
  { code: "jajan-20", category: RewardCategory.JAJAN, label: "Jajan Rp20.000", costPoints: 20 },
  { code: "jajan-30", category: RewardCategory.JAJAN, label: "Jajan Rp30.000", costPoints: 25 },
  { code: "jajan-40", category: RewardCategory.JAJAN, label: "Jajan Rp40.000", costPoints: 35 },
];

async function seedUsers() {
  const created: { username: string; password: string }[] = [];
  for (const u of USERS) {
    const exists = await prisma.user.findUnique({ where: { username: u.username } });
    if (exists) {
      await prisma.user.update({ where: { id: exists.id }, data: { displayName: u.displayName, role: u.role } });
      continue;
    }
    const password = crypto.randomBytes(9).toString("base64url"); // 12 karakter acak
    await prisma.user.create({
      data: { ...u, passwordHash: await bcrypt.hash(password, 12), mustChangePassword: true },
    });
    created.push({ username: u.username, password });
  }
  return created;
}

// Jadwal dianggap sama setiap hari (Minggu-Sabtu). Hanya diisi kalau tabel masih kosong.
async function seedShifts() {
  if ((await prisma.shift.count()) > 0) return false;
  const [xiu, fafa] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { username: "xiuxiu" } }),
    prisma.user.findUniqueOrThrow({ where: { username: "fafa" } }),
  ]);
  const data = [];
  for (let day = 0; day <= 6; day++) {
    data.push(
      { userId: xiu.id, dayOfWeek: day, startMinute: minutes(9, 30), endMinute: minutes(19, 30), isFrontGuard: true, handoffToId: fafa.id },
      { userId: fafa.id, dayOfWeek: day, startMinute: minutes(19, 30), endMinute: minutes(22), isFrontGuard: true, handoffToId: xiu.id },
      { userId: xiu.id, dayOfWeek: day, startMinute: minutes(22), endMinute: minutes(24), isFrontGuard: true, handoffToId: null },
    );
  }
  await prisma.shift.createMany({ data });
  return true;
}

async function main() {
  const createdUsers = await seedUsers();
  const shiftsCreated = await seedShifts();

  await prisma.siteSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1, name: "Warnet", radiusM: 50 }, // lat/lng diisi nanti di tahap geofencing
  });

  for (const [i, t] of TASK_TYPES.entries()) {
    await prisma.taskType.upsert({
      where: { slug: t.slug },
      update: { ...t, sortOrder: i },
      create: { ...t, sortOrder: i },
    });
  }
  for (const [i, r] of REWARDS.entries()) {
    await prisma.reward.upsert({
      where: { code: r.code },
      update: { ...r, sortOrder: i },
      create: { ...r, sortOrder: i },
    });
  }

  console.log(`Seed selesai: ${TASK_TYPES.length} jenis tugas, ${REWARDS.length} rewards${shiftsCreated ? ", jadwal shift dibuat" : ""}.`);
  if (createdUsers.length) {
    console.log("\nPassword awal (hanya tampil sekali, wajib diganti saat login pertama):");
    for (const u of createdUsers) console.log(`  ${u.username.padEnd(8)} ${u.password}`);
  } else {
    console.log("Semua user sudah ada, password tidak diubah.");
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
