/* Service worker DropPhone — coque offline ; l'échec d'un cache n'empêche pas l'activation. */
const CACHE = "dropphone-shell-v13";
const INCOMING = "dropphone-incoming";
const SHELL = [
  "/",
  "/index.html",
  "/phone.html",
  "/style.css",
  "/app.js",
  "/phone.js",
  "/common.js",
  "/manifest.webmanifest",
  "/manifest-phone.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-192.png",
  "/icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.all(
        SHELL.map(async (url) => {
          try {
            const res = await fetch(url, { cache: "reload" });
            if (res.ok) await cache.put(url, res);
          } catch (_) {
            /* ignore — ne bloque pas l'installabilité PWA */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE && k !== INCOMING).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (_) {
    payload = {};
  }
  const note = payload.notification && typeof payload.notification === "object" ? payload.notification : payload;
  const title = note.title || "DropPhone";
  const body = note.body || "Un PC veut se connecter";
  const link = title.indexOf("veut se connecter") !== -1;
  const target = typeof note.navigate === "string" ? note.navigate : "/phone";
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: link ? "dropphone-link" : "dropphone-item",
      data: { url: target },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const action = event.action || "open";
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = all.find((c) => c.url.includes("/phone")) || all[0];
      if (client) {
        client.postMessage({ type: "dropphone-link", action });
        return client.focus();
      }
      const target = action === "accept" || action === "refuse" ? "/phone?decide=" + action : "/phone";
      return self.clients.openWindow(target);
    })()
  );
});

async function receiveShare(request) {
  const form = await request.formData();
  const cache = await caches.open(INCOMING);
  const keys = await cache.keys();
  await Promise.all(keys.map((key) => cache.delete(key)));
  const files = form.getAll("media").filter((file) => file && typeof file.arrayBuffer === "function" && file.size);
  const kept = [];
  for (let i = 0; i < files.length && i < 8; i++) {
    const file = files[i];
    const path = "/phone/share-file-" + i;
    const name = encodeURIComponent(file.name || "capture");
    await cache.put(
      path,
      new Response(file, {
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "X-DropPhone-Name": name,
        },
      })
    );
    kept.push(path);
  }
  const text = [form.get("title"), form.get("text"), form.get("url")].filter((part) => typeof part === "string" && part.trim()).join("\n");
  await cache.put(
    "/phone/share-pending",
    new Response(JSON.stringify({ files: kept, text }), { headers: { "Content-Type": "application/json" } })
  );
  return Response.redirect("/phone?share=1", 303);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method === "POST" && url.origin === self.location.origin && url.pathname === "/phone/share") {
    event.respondWith(receiveShare(req).catch(() => Response.redirect("/phone", 303)));
    return;
  }
  if (req.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    (async () => {
      try {
        const network = await fetch(req);
        if (
          network.ok &&
          (url.pathname === "/" ||
            url.pathname.endsWith(".html") ||
            url.pathname.endsWith(".js") ||
            url.pathname.endsWith(".css") ||
            url.pathname.endsWith(".webmanifest") ||
            url.pathname.startsWith("/icons/"))
        ) {
          const cache = await caches.open(CACHE);
          cache.put(req, network.clone());
        }
        return network;
      } catch (_) {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (url.pathname === "/phone" || url.pathname === "/phone/") {
          const phone = await caches.match("/phone.html");
          if (phone) return phone;
        }
        if (url.pathname === "/" || url.pathname === "") {
          const index = await caches.match("/index.html");
          if (index) return index;
        }
        throw _;
      }
    })()
  );
});
