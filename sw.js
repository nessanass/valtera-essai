// Valtera : garde l'application en cache pour l'ouvrir sans réseau.
// Les données (Firestore) ne passent jamais par ce cache : Firebase gère son propre stockage hors ligne.
// vt-v53 (2e conseil du 25/12/2026, choix d'Anass) :
//  - ouverture tout de suite depuis la copie du téléphone (cache d'abord) ; la nouvelle version se télécharge
//    en arrière-plan (installation du nouveau service worker) et ne remplace l'ancienne qu'en entier
//    (« Mettre à jour » dans l'appli, ou quand l'appli passe en arrière-plan) : jamais un mélange de deux versions ;
//  - tuiles de la carte satellite déjà vues gardées pour le hors ligne (cache « valtera-tuiles », plafonné),
//    seulement tant qu'il reste de la place : les photos des fiches (IndexedDB) passent avant.
// Source : build/sw.js du dépôt valtera-dev, écrit par build_vt.py (monter V à chaque déploiement).
const V = "vte-v55";   // copie d'essai : caches « vte-… »
const TILES = "valtera-tuiles";          // ne commence pas par « vt- » : gardé d'une version à l'autre
const TMAX = 3000;                       // ≈ 3000 tuiles (≈ 60-90 Mo de satellite) au plus
const TILE_HOSTS = ["server.arcgisonline.com", "ibasemaps-api.arcgis.com", "static-map-tiles-api.arcgis.com"];
const SHELL = ["./", "index.html", "boot.js", "style.css", "app.js", "config.js", "manifest.webmanifest",
  "vendor/leaflet/leaflet.js", "vendor/leaflet/leaflet.css",
  "vendor/firebase/firebase-app-compat.js", "vendor/jspdf/jspdf.umd.min.js", "vendor/jspdf/jspdf.plugin.autotable.min.js", "vendor/firebase/firebase-auth-compat.js", "vendor/firebase/firebase-firestore-compat.js",
  "icons/icon-192.png", "icons/icon-512.png",
  "vendor/fonts/inter-latin-400-normal.woff2", "vendor/fonts/inter-latin-500-normal.woff2", "vendor/fonts/inter-latin-600-normal.woff2", "vendor/fonts/inter-latin-700-normal.woff2"];
const SHELL_SET = new Set(SHELL.map(u => new URL(u, self.registration.scope).pathname));

// la nouvelle version est copiée en entier AVANT de servir (cache: "reload" = pas la copie HTTP du navigateur)
self.addEventListener("install", e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: "reload" })))));
});
// l'appli demande le passage à la nouvelle version (bouton « Mettre à jour » ou appli en arrière-plan)
self.addEventListener("message", e => { if (e.data && e.data.vt === "skip") self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V && k.startsWith("vte-")).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

function fromNet(req) {
  return fetch(req, { cache: "no-cache" }).then(r => { if (r.ok) { const cp = r.clone(); caches.open(V).then(c => c.put(req, cp)); } return r; });
}
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const u = new URL(e.request.url);
  if (u.origin === location.origin) {
    if (u.pathname.endsWith(".apk")) return;
    if (e.request.mode === "navigate") {
      // page de l'appli : la copie du téléphone tout de suite, le réseau seulement s'il n'y en a pas encore
      e.respondWith(caches.open(V).then(c => c.match("index.html")).then(r => r || fromNet(e.request))
        .catch(() => caches.match("index.html", { ignoreSearch: true })));
      return;
    }
    e.respondWith(caches.open(V).then(c => c.match(e.request, { ignoreSearch: true })).then(r => {
      if (r) {
        // fichier de la version installée : servi tel quel (il change avec la version) ;
        // autre fichier déjà vu (ex. vendor/exceljs) : servi, et rafraîchi en arrière-plan
        if (!SHELL_SET.has(u.pathname)) e.waitUntil(fromNet(e.request).catch(() => {}));
        return r;
      }
      return fromNet(e.request).catch(() => caches.match(e.request, { ignoreSearch: true }).then(x => x || Response.error()));
    }));
    return;
  }
  if (TILE_HOSTS.includes(u.hostname) && /\/tile\//.test(u.pathname)) {
    const key = tileKey(e.request.url);
    // demande « cors » : une réponse lisible (une réponse opaque compte ≈ 7 Mo de place dans le navigateur)
    const net = fetch(e.request.url, { mode: "cors", credentials: "omit" });
    e.waitUntil(net.then(r => { if (r.ok && r.type === "cors") return keep(key, r.clone()); }).catch(() => {}));
    e.respondWith(tile(e, key, net));
    return;
  }
  if (u.hostname === "fonts.googleapis.com" || u.hostname === "fonts.gstatic.com") {
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => { const cp = res.clone(); caches.open(V).then(c => c.put(e.request, cp)); return res; })));
  }
});

/* ---------- tuiles de la carte : réseau d'abord (au plus 4 s s'il y a une copie), sinon la copie déjà vue ---------- */
// nom de la tuile gardée : sans la clé Esri, et le même avec ou sans clé (server.arcgisonline.com / ibasemaps-api.arcgis.com)
const tileKey = url => { const u = new URL(url); u.searchParams.delete("token");
  const p = u.pathname.replace(/^.*?\/rest\/services\//i, ""); const q = u.searchParams.toString();
  return "https://valtera-tuiles.local/" + p + (q ? "?" + q : ""); };
let room = true, puts = 0;
async function checkRoom() {
  try {
    if (typeof navigator === "undefined" || !navigator.storage || !navigator.storage.estimate) return;
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    // les photos des fiches passent avant : on arrête de garder des tuiles au-delà de la moitié de la place,
    // ou s'il reste moins de 300 Mo ; on libère alors la moitié des tuiles gardées
    room = !(quota && (usage > quota * 0.5 || quota - usage < 300e6));
    if (!room) await trim(Math.floor(TMAX / 2));
  } catch (e) {}
}
async function trim(max) {
  const c = await caches.open(TILES), ks = await c.keys();
  for (let i = 0; i < ks.length - max; i++) await c.delete(ks[i]);   // les plus anciennes d'abord
}
async function keep(key, res) {
  if (puts++ % 50 === 0) { await checkRoom(); if (room) await trim(TMAX); }   // la place est vérifiée toutes les 50 tuiles (et à la 1re)
  if (!room) return;
  const c = await caches.open(TILES); await c.put(key, res);
}
async function tile(e, key, net) {
  const copy = await caches.open(TILES).then(c => c.match(key)).catch(() => null);
  if (!copy) return net.catch(() => fetch(e.request));   // serveur sans CORS : la tuile s'affiche quand même, sans être gardée
  const timer = new Promise(res => setTimeout(() => res(null), 4000));
  const r = await Promise.race([net.catch(() => null), timer]);
  return r && r.ok ? r : copy;
}

// Notification (nouvelle demande d'accès) : ouvre Valtera sur l'administration.
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "./#admin";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => {
    for (const c of cs) { if ("focus" in c) { c.postMessage({ vt: "admin" }); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
