// Mira Kart: aggiornamenti automatici + gioco anche offline.
// Con internet si prende sempre la versione nuova dal sito (se un file non è cambiato, il browser lo sa
// subito e non lo riscarica). Senza internet si usa la copia salvata. Non serve più reinstallare il gioco.
const CACHE = "mirakart";
self.addEventListener("install", () => { self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== location.origin) return;
  if (req.headers.has("range")) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req, { cache: "no-cache" });   // chiede sempre al sito se c'è una versione nuova
      if (res && res.status === 200) {
        const old = await cache.match(req, { ignoreSearch: true });
        const same = old && res.headers.get("etag") && old.headers.get("etag") === res.headers.get("etag");
        if (!same) cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
