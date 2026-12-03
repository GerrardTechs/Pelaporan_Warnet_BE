import bcrypt from "bcryptjs";

const COST = 12;

export const hashPassword = (plain: string) => bcrypt.hash(plain, COST);
export const verifyPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);

// Dipakai agar waktu respons login sama baik username ada maupun tidak
let dummy: string | null = null;
export function dummyHash(): string {
  if (!dummy) dummy = bcrypt.hashSync("tidak-dipakai", COST);
  return dummy;
}
