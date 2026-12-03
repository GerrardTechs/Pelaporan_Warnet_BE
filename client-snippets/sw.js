// Service worker: letakkan di root frontend (mis. public/sw.js) supaya scope-nya "/".
// Penting: setiap event "push" HARUS menampilkan notifikasi (iOS/Safari mencabut izin kalau tidak).

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  event.waitUntil(
    self.registration.showNotification(data.title || "Warnet", {
      body: data.body || "",
      tag: data.tag, // tag sama = menggantikan notifikasi sebelumnya
      renotify: true, // tetap bunyi/getar walau menggantikan yang lama
      data: { url: data.url || "/" },
      // icon: "/icons/icon-192.png",
      // badge: "/icons/badge-72.png",
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ("focus" in client) {
          if ("navigate" in client) client.navigate(url);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
