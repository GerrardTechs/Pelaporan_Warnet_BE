// Panggil dari tombol "Aktifkan notifikasi" setelah user login (harus dari klik user, bukan otomatis).
// Mengasumsikan frontend dan API bisa saling akses dengan cookie (credentials: "include").

const API_URL: string = (import.meta as any).env?.VITE_API_URL ?? "";

export type EnablePushResult = "ok" | "unsupported" | "denied" | "server-disabled" | "error";

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export async function enablePush(): Promise<EnablePushResult> {
  // iPhone: hanya tersedia kalau PWA sudah di-"Add to Home Screen" (iOS 16.4+)
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return "unsupported";
  }

  const keyRes = await fetch(`${API_URL}/push/public-key`, { credentials: "include" });
  const { enabled, publicKey } = await keyRes.json();
  if (!enabled || !publicKey) return "server-disabled";

  const permission = await Notification.requestPermission();
  if (permission !== "granted") return "denied";

  const registration = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;

  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    }));

  const res = await fetch(`${API_URL}/push/subscribe`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...subscription.toJSON(), device: navigator.userAgent.slice(0, 100) }),
  });
  return res.ok ? "ok" : "error";
}

export async function sendTestPush(): Promise<boolean> {
  const res = await fetch(`${API_URL}/push/test`, { method: "POST", credentials: "include" });
  return res.ok;
}
