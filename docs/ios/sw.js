// Works offline: everything is saved on the phone the first time it opens.
// Opens from the saved copy (instant, no signal needed) and quietly fetches
// updates in the background, so a new version shows up on the next launch.
// Bump CACHE when the list of files changes.
const CACHE = "hiragana-ios-6";
const FILES = [
  "./", "index.html", "app.js", "styles.css", "manifest.webmanifest", "apple-touch-icon.png",
  "../store.js", "../kana.js", "../data.js", "../icon-192.png",
  "../katakana-words.js", "../kanji.js", "../kanji-ui.js", "../kanji.css",
  "../lessons.js", "../lessons-ui.js", "../lessons.css",
  "translate-ui.js", "../translate/engine.js", "../translate/analyse.js", "../translate/models.js",
  "../translate/worker.js", "../translate/romaji.js", "../translate/notes.js",
  "../vendor/anthropic-sdk-1.11.0.js",
  // The dictionaries and the model runtime are big (about 60 MB), so they are saved the
  // first time the Translate tab uses them (see LAZY below) rather than at install.
  "../fonts/CrimsonPro-Italic.woff2",
  "../fonts/DotGothic16-Regular.woff2",
  "../fonts/KleeOne-Regular.woff2",
  "../fonts/KleeOne-SemiBold.woff2",
  "../fonts/KosugiMaru-Regular.woff2",
  "../fonts/NotoSansJP.woff2",
  "../fonts/NotoSerifJP.woff2",
  "../fonts/Yomogi-Regular.woff2",
  "../fonts/ZenKurenaido-Regular.woff2",
  "../fonts/fonts.css",
];
self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
});
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith("hiragana-ios-") && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
// Saved on first use, then served from the cache. Kept in their own cache so a new app
// version doesn't download them again: bump BIG when any of these files change.
const BIG = "jp-translate-files-v1";
const LAZY = /\/(translate\/data|vendor\/kuromoji|vendor\/onnxruntime|vendor\/tokenizers)\//;
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (LAZY.test(url.pathname)) {
    e.respondWith(caches.open(BIG).then(async (c) => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const key = e.request.mode === "navigate" ? new URL("./", location).href : e.request;
    const cached = await c.match(key, { ignoreSearch: true });
    const fresh = fetch(e.request, { cache: "no-cache" }).then((res) => {
      if (res.ok) c.put(key, res.clone());
      return res;
    });
    if (cached) { e.waitUntil(fresh.catch(() => {})); return cached; }
    return fresh;
  }));
});
