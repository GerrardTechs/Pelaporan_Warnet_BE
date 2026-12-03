import * as webpush from "web-push";
import type { Db } from "../db";

export interface PushPayload {
  title: string;
  body: string;
  tag?: string; // notifikasi dengan tag sama saling menggantikan
  url?: string; // halaman yang dibuka saat notifikasi diketuk
}

export type SendResult = "ok" | "gone" | "error";

export interface PushSender {
  publicKey: string;
  send(sub: { endpoint: string; p256dh: string; auth: string }, payload: PushPayload): Promise<SendResult>;
}

export function createWebPushSender(opts: { publicKey: string; privateKey: string; subject: string }): PushSender {
  webpush.setVapidDetails(opts.subject, opts.publicKey, opts.privateKey);
  return {
    publicKey: opts.publicKey,
    async send(sub, payload) {
      try {
        // TTL 10 menit: pengingat jam jaga tidak berguna kalau terlambat lebih dari itu
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload),
          { TTL: 600, urgency: "high" },
        );
        return "ok";
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) return "gone"; // langganan sudah tidak berlaku
        console.error("web-push gagal:", status ?? err);
        return "error";
      }
    },
  };
}

// Kirim ke semua perangkat milik user; langganan yang sudah mati dihapus otomatis.
export async function sendToUser(db: Db, sender: PushSender, userId: number, payload: PushPayload) {
  const subs = await db.pushSubscription.findMany({ where: { userId } });
  let delivered = 0;
  for (const sub of subs) {
    const result = await sender.send({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, payload);
    if (result === "ok") delivered++;
    if (result === "gone") await db.pushSubscription.delete({ where: { id: sub.id } });
  }
  return { devices: subs.length, delivered };
}

// Endpoint langganan akan dipanggil oleh server, jadi hanya terima layanan push resmi browser (cegah SSRF).
const ALLOWED_PUSH_HOSTS = [
  /(^|\.)googleapis\.com$/, // Chrome, Edge, Samsung (FCM)
  /(^|\.)push\.services\.mozilla\.com$/, // Firefox
  /(^|\.)push\.apple\.com$/, // Safari / iOS
  /(^|\.)notify\.windows\.com$/, // Edge lama (WNS)
];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && ALLOWED_PUSH_HOSTS.some((re) => re.test(url.hostname));
  } catch {
    return false;
  }
}
