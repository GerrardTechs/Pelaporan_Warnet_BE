import { PrismaClient } from "@prisma/client";

// Di serverless, modul bisa dimuat ulang; simpan client di globalThis agar koneksi tidak menumpuk.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient();
globalForPrisma.prisma = prisma;

export type Db = PrismaClient;
