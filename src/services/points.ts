/**
 * Poin akumulatif. Tiap kelipatan `qtyPerAward` (total sepanjang waktu, per user per jenis tugas)
 * menghasilkan `pointsPerAward` poin. Contoh: sampah (2 -> 1 poin), meja komputer (25 unit -> 5 poin).
 * Hasilnya poin bulat, dan pekerjaan yang "belum cukup" tidak hilang: tersimpan sebagai progres.
 */
export function awardedPoints(prevTotal: number, addedQty: number, qtyPerAward: number, pointsPerAward: number): number {
  if (qtyPerAward <= 0 || addedQty <= 0) return 0;
  const before = Math.floor(prevTotal / qtyPerAward);
  const after = Math.floor((prevTotal + addedQty) / qtyPerAward);
  return (after - before) * pointsPerAward;
}
