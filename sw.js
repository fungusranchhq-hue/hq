// Fungus Ranch HQ service worker: lets the app open with no signal.
// App files: network first (so updates show up), falling back to the saved copy.
// Firebase SDK + fonts: saved once and reused (their URLs are versioned).
// Data itself is cached by Firestore's own offline storage, not here.
const VERSION = "frhq-2026-12-07-34";
const SHELL = ["./", "index.html", "assets/site.css", "assets/app.css", "assets/logo-light.png", "assets/logo.png",
  "assets/icon.png", "assets/icon-192.png", "js/app.js", "js/store.js", "js/csv.js", "js/firebase-config.js", "js/views2.js", "js/views3.js", "js/views4.js", "js/views5.js", "manifest.webmanifest"];
const SDK = ["firebase-app", "firebase-auth", "firebase-firestore", "firebase-storage"].map((m) => `https://www.gstatic.com/firebasejs/11.0.2/${m}.js`);

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    // cache: "reload" = take the files straight from GitHub, never the browser's older copy
    await c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })));
    await Promise.all(SDK.map((u) => c.add(new Request(u, { mode: "cors" })).catch(() => {})));
    self.skipWaiting();
  })());
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

const longLived = (url) => url.hostname === "www.gstatic.com" && url.pathname.startsWith("/firebasejs/")
  || url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com";

self.addEventListener("fetch", (e) => {
  const req = e.request; if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (longLived(url)) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok || res.type === "opaque") { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    })));
    return;
  }
  if (url.origin !== location.origin) return; // Firestore, auth etc. go straight to the network
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    try {
      // cache: "no-cache" makes the browser check GitHub for a newer file instead of reusing its own 10-minute copy
      // Page loads (mode "navigate") can't be re-fetched with options, so fetch the plain URL instead.
      const fresh = req.mode === "navigate" ? new Request(req.url, { cache: "no-cache", credentials: "same-origin" }) : new Request(req, { cache: "no-cache" });
      const res = await Promise.race([fetch(fresh), new Promise((_, rej) => setTimeout(() => rej(new Error("slow")), 8000))]);
      if (res.ok) c.put(req, res.clone());
      return res;
    } catch {
      return (await c.match(req, { ignoreSearch: true })) || (await c.match("index.html")) || Response.error();
    }
  })());
});
