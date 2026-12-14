/**
 * Service worker — makes the explorer work offline once it has been opened
 * online at least once.
 *
 * Strategy by request type:
 *   - App shell (html/js/css/i18n/manifest/icon)  CACHE-FIRST
 *       → once cached, the code is served straight from the device and is NOT
 *         re-downloaded while online (no per-load ~1 MB refetch). Fresh code is
 *         pulled ONLY when VERSION changes: a new SW installs and precaches a new
 *         shell cache. It does NOT skipWaiting — the new version WAITS and only
 *         takes over on a full reload / app restart, so the running app stays on
 *         its local cached code until the user reloads from the server. *** This
 *         still makes bumping VERSION on every user-visible deploy mandatory —
 *         without it, returning users keep the cached app forever. ***
 *   - Big immutable data (model, labels, taxonomy) + vendored libs  cache-first
 *       → fetched once, then served instantly offline.
 *   - Map tiles  cache-first, capped (LRU-ish FIFO trim)
 *       → visited areas stay available offline without unbounded growth.
 *   - Geocode / Overpass / species APIs  network-first, cache fallback
 *       → fresh when online, last-known answer when offline.
 *
 * Bump VERSION to invalidate all caches on the next deploy.
 */
var VERSION = "v2273";
// The changelog shown under the lit "Reload to update" button in Settings.
// THIS RELEASE ONLY — replace it wholesale on every version bump, never append.
// A returning user wants to know what the update they are about to install changes,
// not a scroll of things they already have; the feature history lives in Settings →
// What's new, and the full record in CHANGES.md.
var NOTES = [
  "\u2022 Tides in the map menu are easier to read: two rows lined up as a grid \u2014 one wave with the low-water times, three waves with the high-water times."
].join("\n");
// RC channel isolation: an RC deployment (SW served from a "…-rc/" path) shares the
// browser ORIGIN with production, so its caches must be namespaced — and its activate
// cleanup must only ever delete its OWN namespace (else RC would wipe prod's caches).
// The tile pool + pinned offline areas + meta config are deliberately SHARED (they're
// URL-keyed, identical content — no point downloading tiles twice).
var RC_TAG = /-rc\//i.test(self.location.pathname) ? "rc-" : "";
var SHELL_CACHE = RC_TAG + "shell-" + VERSION;   // app code + small assets
// The data cache is keyed by DATA_REV, NOT by VERSION: model, labels, taxonomy
// and vendor libs (~11 MB) survive app updates instead of being re-downloaded on
// every deploy. Individual data files refresh automatically when their hash in
// files.json changes (see install); bumping DATA_REV is only the manual
// nuke-and-refetch-everything override.
var DATA_REV = "d3";
var DATA_CACHE = RC_TAG + "data-" + DATA_REV;    // model / labels / taxonomy / vendor libs
// version-INDEPENDENT shared pool: map tiles AND the app's computed range-data
// blob live here together, under one byte budget + one LRU. The app writes its
// range cache into this same cache (see MAP_POOL_CACHE in app.js), so it isn't
// wiped on a deploy and both compete for the same space.
var TILE_CACHE = "map-pool";            // the app's computed range data (+ tiles cached before v1935)
// Tiles are SHARDED over 16 caches by URL hash. One big pool broke its own LRU: with tens of
// thousands of tiles, cache.keys() threw "Operation too large" (2026-10-01), so the trim never
// ran and the pool only grew. A shard holds at most cap/16 entries, well inside the limit.
var TILE_SHARDS = 16, TILE_SHARD_PREFIX = "map-pool-s";
function tileShard(url) { var h = 0; for (var i = 0; i < url.length; i++) h = (h * 31 + url.charCodeAt(i)) | 0; return TILE_SHARD_PREFIX + ((h >>> 0) % TILE_SHARDS); }
// Species photos (the Images layout's Wikimedia thumbnails): version-independent
// and cache-first — a photo is downloaded once and then served from the device,
// surviving app updates; FIFO-capped by count (~40 KB per 500 px thumbnail).
// Cleared from Settings → Storage → "Species photos".
var IMG_CACHE = "species-images";
var IMG_CAP = 1500;
var XC_CACHE = "xc-clips";   // Xeno-canto clips and their sonograms, kept across versions so the clips play offline (owner, 2026-10-29); opaque since v2269 (older clips: CORS, sized)
var XC_CAP = 400;   // entries: a clip and its sonogram are two, trimmed together
var API_CACHE = RC_TAG + "api-" + VERSION;       // geocode / overpass / species lookups
var META_CACHE = "meta-config";         // version-independent: holds the user's cache-cap setting
// Files handed to us by the Android share sheet. The share target is a POST, which cannot be
// answered by a redirect alone -- the page has no way to read the body -- so the SW parks the
// files here and the page collects them on the next load. Version-independent, and emptied by
// the page as soon as it has them.
var SHARE_CACHE = RC_TAG + "shared-files";
var DEFAULT_MAX_TILES = 11000;          // fallback LRU tile cap before the app pushes its setting
var PINNED_PREFIX = "pinned-";          // explicitly downloaded offline areas (never auto-purged)
// The "Map cache buffer" (Settings) in tiles, set by the app via postMessage and
// persisted in META_CACHE so it survives SW restarts. ~22 KB per tile.
var tileCap = null;
function tilesForMB(mb) {
  mb = +mb;
  if (!isFinite(mb)) return DEFAULT_MAX_TILES;
  if (mb < 0) return Infinity;   // Unlimited — never trimmed
  if (mb === 0) return 0;        // Off — cache nothing
  return Math.max(20, Math.round(mb * 1024 * 1024 / 22000));
}
function getTileCap() {
  if (tileCap != null) return Promise.resolve(tileCap);
  return caches.open(META_CACHE).then(function (c) { return c.match("https://config.local/tilecap"); })
    .then(function (r) { return r ? r.text() : null; })
    .then(function (v) {
      var n = v == null ? NaN : parseInt(v, 10);   // "-1" persisted = Unlimited
      tileCap = isNaN(n) ? DEFAULT_MAX_TILES : (n < 0 ? Infinity : n);
      return tileCap;
    })
    .catch(function () { tileCap = DEFAULT_MAX_TILES; return tileCap; });
}
self.addEventListener("message", function (event) {
  var d = event.data || {};
  if (d.type === "getVersion") {
    // Report THIS worker's version. Reply on the MessageChannel port when one is
    // supplied (so the page can ask a specific worker — e.g. the *waiting* one
    // behind the update banner — and not just the active controller); otherwise
    // fall back to event.source (the startup popup asks the active worker).
    event.waitUntil(
      caches.open(SHELL_CACHE)
        .then(function (c) { return c.match(DL_KEY); })
        .then(function (r) { return r ? r.text() : ""; })
        .catch(function () { return ""; })
        .then(function (v) {
          try {
            var payload = { type: "version", version: VERSION, notes: NOTES, dlBytes: v ? +v : null };
            if (event.ports && event.ports[0]) event.ports[0].postMessage(payload);
            else if (event.source && event.source.postMessage) event.source.postMessage(payload);
          } catch (e) {}
        })
    );
    return;
  }
  if (d.type === "skipWaiting") {
    // User tapped "Reload" on the update banner — activate this waiting worker now.
    // (We never skipWaiting on install; only on this explicit user action.)
    self.skipWaiting();
    return;
  }
  if (d.type === "tileCacheMB") {
    var tiles = tilesForMB(d.mb);
    tileCap = tiles;
    caches.open(META_CACHE).then(function (c) { c.put("https://config.local/tilecap", new Response(tiles === Infinity ? "-1" : String(tiles))); });
    for (var si = 0; si < TILE_SHARDS; si++) (function (name) { caches.open(name).then(function (c) { trim(c, Math.ceil(tiles / TILE_SHARDS)); }); })(TILE_SHARD_PREFIX + si);   // shrink now if the new cap is smaller
  }
});

// Rarity-alert notifications (shown via reg.showNotification from the page):
// clicking one focuses an open app window — telling it to pan to the sighting —
// or opens a fresh one.
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var d = event.notification.data || {};
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    if (list.length) {
      list[0].focus();
      if (d.lat != null) list[0].postMessage({ type: "rarityFocus", lat: d.lat, lon: d.lon });
      return;
    }
    return self.clients.openWindow("./");
  }));
});

// Precached on install so the very next (possibly offline) load has the shell.
var SHELL = [
  "./",
  "index.html",
  "f/index.html",      // short link (QR poster) → forwards to the full shortcut URL
  "sw-register.js",
  "splash-lang.js",   // splash text + <html lang> before app.js — must be in the shell or an offline cold start loses it
  "app.js",
  "rarity.js",
  "offline-maps.js",
  "points-lists.js",
  "site-overlays.js",
  "share-links.js",
  "field-checklist.js",
  "app-shell.js",
  "species-images.js",
  "species-compare.js",
  "ref-links.js",
  "sync-data.js",
  "inference.js",
  "place-search.js",
  "app.css",
  "analysis.js",
  "state.js",
  "idb.js",
  "gdrive-sync.js",
  "sources.js",
  "geo.js",
  "fetch.js",
  "normalize.js",
  "aggregate.js",
  "i18n/strings.js",
  "app-data.js",
  "whats-new.js",
  "countries-lite.json",
  "manifest.webmanifest",
  "icon.svg",
  "qr-app.svg",
  "icon-192.png",
  "icon-512.png",
  "apple-touch-icon.png",
  "vendor/leaflet/leaflet.css",
  "vendor/leaflet/leaflet.js",
  "vendor/maplibre/maplibre-gl.js",
  "vendor/maplibre/maplibre-gl.css",
  "vendor/maplibre/leaflet-maplibre-gl.js",
  "vendor/h3-js.js",
  "vendor/leaflet/images/marker-icon.png",
  "vendor/leaflet/images/marker-icon-2x.png",
  "vendor/leaflet/images/marker-shadow.png",
  "vendor/leaflet/images/layers.png",
  "vendor/leaflet/images/layers-2x.png",
];

// Large files + inference runtime: cache-first, but precache too so a fully
// offline first reload can still run inference (worth the one-time download
// the user already accepted by choosing "full offline").
var DATA = [
  "inference-worker.js",
  "geomodel_fp16.onnx",
  "labels.txt",
  "taxonomy-base.csv",
  "families.csv",
  "vendor/ort/ort.wasm.min.js",
  "vendor/ort/ort-wasm-simd-threaded.mjs.js",
  "vendor/ort/ort-wasm-simd-threaded.wasm",
  "birding-spots/index.json",
  "best-sites/index.json",
  "vendor/leaflet/images/marker-icon.png",      // the map pin — otherwise fetched on the FIRST pin placement
  "vendor/leaflet/images/marker-icon-2x.png",
  "vendor/leaflet/images/marker-shadow.png",
];
// (Per-language species-name packs under i18n/names/ and the birding-spot
// quadtree tiles under birding-spots/ are runtime-cached into DATA_CACHE on
// first use — offline keeps every language/area you've opened once.)
// On-demand SHELL files: never precached (fetched on first use by shellCacheFirst),
// but hashed in files.json so an install can CARRY an unchanged one over from the
// previous version's cache. Without this every update re-downloaded the UI-language
// pack on the next load (and the UI flashed English until it arrived).
var LAZY = [
  "i18n/lang/cs.json", "i18n/lang/da.json", "i18n/lang/de.json", "i18n/lang/es.json", "i18n/lang/et.json",
  "i18n/lang/fi.json", "i18n/lang/fr.json", "i18n/lang/it.json", "i18n/lang/lt.json", "i18n/lang/nl.json",
  "i18n/lang/no.json", "i18n/lang/pl.json", "i18n/lang/pt.json", "i18n/lang/sv.json",
];

// Every basemap / overlay tile host the app can draw from. A host missing here is never
// intercepted: its tiles bypass the cache entirely, so they re-download on every view and
// a downloaded offline area can never serve them (CycloSM and MapTiler were missing).
var TILE_HOSTS = /(\.basemaps\.cartocdn\.com|\.tile\.openstreetmap\.org|\.tile-cyclosm\.openstreetmap\.fr|\.tile\.opentopomap\.org|api\.maptiler\.com|server\.arcgisonline\.com|data-gis\.unep-wcmc\.org|bio\.discomap\.eea\.europa\.eu)/;
var API_HOSTS = /(nominatim\.openstreetmap\.org|photon\.komoot\.io|overpass-api\.de|api\.inaturalist\.org|api\.gbif\.org|api\.ebird\.org|artskart\.artsdatabanken\.no|api\.artdatabanken\.se|wikipedia\.org|wikidata\.org|wikimedia\.org)/;

// ---- Incremental updates ---------------------------------------------------
// app/files.json (regenerated by .githooks/pre-commit via tools/
// gen-files-manifest.mjs) maps every SHELL/DATA file to a content hash. On
// install, files whose hash is unchanged are COPIED from the previous version's
// caches and only changed files are downloaded. If the manifest is missing or
// its _version doesn't match this sw.js (regeneration forgotten), we fall back
// to a full download — never to stale code.
// A manifest with the previous version's _version is the edge still serving the old file
// (GitHub Pages caches each file for up to ten minutes, independently of sw.js): it is fetched
// once more past the edge (?v=VERSION is a new cache key) and, still old, reported as STALE —
// the install then fails rather than download an unverifiable mix (see fetchVerified).
function fetchManifest(bust) {
  return fetch(reload(bust ? "files.json?v=" + VERSION : "files.json")).then(function (r) {
    if (!r.ok) return null;
    return r.clone().json().then(function (m) {
      if (m && m._version === VERSION) return { man: m, res: r };
      return bust ? { stale: (m && m._version) || "?" } : fetchManifest(true);
    });
  }).catch(function () { return bust ? null : fetchManifest(true); });
}
// The previous version's shell cache holds the files.json it installed with —
// that's the "before" side of the diff. Only OUR channel's caches are candidates.
function prevShellManifest() {
  return caches.keys().then(function (names) {
    var prevs = names.filter(function (n) {
      var isRc = n.indexOf("rc-") === 0;
      if (RC_TAG ? !isRc : isRc) return false;
      return n.indexOf(RC_TAG + "shell-") === 0 && n !== SHELL_CACHE;
    });
    var out = { man: null, cache: null };
    return prevs.reduce(function (p, n) {
      return p.then(function () {
        if (out.man) return;
        return caches.open(n).then(function (c) {
          return c.match("files.json").then(function (r) {
            if (!r) return;
            return r.json().then(function (m) { out.man = m; out.cache = c; }).catch(function () {});
          });
        });
      });
    }, Promise.resolve()).then(function () { return out; });
  });
}

// Bytes downloaded by the last install, persisted in the shell cache — the
// Settings "Update to vX" button and the banner show the update's size.
// Content-Length is the wire (gzipped) size when the server reports it.
var DL_KEY = "https://config.local/update-dl";
// Every file an install downloads is checked against its files.json hash (the first 16 hex of
// SHA-256, as tools/gen-files-manifest.mjs writes it). During a deploy's propagation the edge
// can still hold the PREVIOUS version of a file next to the new sw.js, and an install that
// stored it under the new VERSION was a "mixed shell", served until the next deploy (owner,
// 2026-10-17: "unable to update"). A mismatch is fetched once more past the edge (?v=<hash>);
// a second mismatch fails the install — the browser retries on the next update check.
function sha16(buf) {
  return crypto.subtle.digest("SHA-256", buf).then(function (d) {
    var b = new Uint8Array(d), out = "";
    for (var i = 0; i < 8; i++) out += ("0" + b[i].toString(16)).slice(-2);
    return out;
  });
}
function fetchVerified(u, want, tally, bust) {
  return fetch(reload(bust ? u + (u.indexOf("?") < 0 ? "?" : "&") + "v=" + want : u)).then(function (res) {
    if (!res || !res.ok) throw new Error(u + " " + (res && res.status));
    if (!want) {
      var cl = parseInt(res.headers.get("content-length") || "0", 10);
      if (cl > 0) { tally.n += cl; return res; }
      return res.clone().blob().then(function (b) { tally.n += b.size; return res; });
    }
    return res.clone().arrayBuffer().then(function (buf) {
      return sha16(buf).then(function (got) {
        if (got !== want) {
          if (!bust) return fetchVerified(u, want, tally, true);
          throw new Error(u + " is not the version files.json expects (" + got + " vs " + want + ") — the server is still propagating");
        }
        var cl = parseInt(res.headers.get("content-length") || "0", 10);
        tally.n += cl > 0 ? cl : buf.byteLength;
        return res;
      });
    });
  });
}
function addCounted(c, u, tally, want) {
  return fetchVerified(u, want, tally).then(function (res) { return c.put(u, res); });
}

self.addEventListener("install", function (event) {
  var tally = { n: 0 };
  event.waitUntil(
    Promise.all([fetchManifest(), prevShellManifest()]).then(function (rr) {
      var cur = rr[0], prev = rr[1];
      if (cur && cur.stale) throw new Error("files.json on the server is still " + cur.stale + ", not " + VERSION + " — the deploy is propagating; the next update check retries");
      var canDiff = !!(cur && prev.man && prev.cache);
      var want = function (u) { return cur ? cur.man[u] : null; };
      return Promise.all([
        caches.open(SHELL_CACHE).then(function (c) {
          var puts = SHELL.map(function (u) {
            if (canDiff && cur.man[u] && cur.man[u] === prev.man[u]) {
              return prev.cache.match(u).then(function (hit) {
                return hit ? c.put(u, hit) : addCounted(c, u, tally, want(u));
              });
            }
            return addCounted(c, u, tally, want(u));
          });
          if (cur) puts.push(c.put("files.json", cur.res));
          // Lazy files: copy over only when present before AND unchanged — never fetch here.
          if (canDiff) LAZY.forEach(function (u) {
            if (!cur.man[u] || cur.man[u] !== prev.man[u]) return;
            puts.push(prev.cache.match(u).then(function (hit) { return hit ? c.put(u, hit) : null; }));
          });
          return Promise.all(puts);
        }),
        // Data files are big; tolerate individual failures so install still
        // succeeds (they fall back to runtime caching on first use). Already-
        // cached data files are re-fetched ONLY when their hash changed (e.g. a
        // new geomodel.onnx) — a plain app update downloads no data at all.
        caches.open(DATA_CACHE).then(function (c) {
          return Promise.all(
            DATA.map(function (u) {
              var changed = canDiff && cur.man[u] !== prev.man[u];
              return c.match(u).then(function (hit) {
                if (hit && !changed) return null;
                return addCounted(c, u, tally, want(u)).catch(function () {});
              });
            })
          );
        }),
      ]).then(function () {
        return caches.open(SHELL_CACHE).then(function (c) {
          return c.put(DL_KEY, new Response(String(tally.n)));
        });
      }).then(function () {
        // RESCUE (2026-10-02): a device whose cached shell is one that cannot boot (v1985,
        // whose points module threw "labelForSci is not defined") can never press the
        // Settings update button, and a plain reload re-serves that shell. For THOSE caches
        // only, this version activates at once so the next load gets working code. Every
        // other device keeps the normal wait-for-the-user rule below.
        return caches.keys().then(function (ks) {
          if (ks.some(function (k) { return /shell-v198[56]$/.test(k); })) return self.skipWaiting();
        }).catch(function () {});
      });
    })
    // NOTE: deliberately NO self.skipWaiting() here. A newly deployed version
    // precaches its shell but then WAITS — the running (offline-capable) app keeps
    // being served by the current worker's local cache. The new code only takes
    // over on a FULL reload / app restart (all controlled tabs gone), never mid-
    // session. This is what keeps the app "controlled by local code unless the user
    // does a full reload from the server". (A hard reload also bypasses the SW and
    // pulls fresh code straight from the server.)
  );
});

function reload(url) {
  return new Request(url, { cache: "reload" });
}

self.addEventListener("activate", function (event) {
  var keep = [SHELL_CACHE, DATA_CACHE, TILE_CACHE, API_CACHE, META_CACHE, IMG_CACHE, XC_CACHE, SHARE_CACHE];
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names.map(function (n) {
            // Keep current caches and all pinned offline areas (version-independent).
            if (keep.indexOf(n) !== -1 || n.indexOf(PINNED_PREFIX) === 0 || n.indexOf(TILE_SHARD_PREFIX) === 0) return;
            // Only ever delete OUR OWN channel's caches: RC deletes rc-*; production
            // deletes non-rc names (the channels share one origin-wide cache store).
            var isRc = n.indexOf("rc-") === 0;
            if (RC_TAG ? !isRc : isRc) return;
            return caches.delete(n);
          })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

self.addEventListener("fetch", function (event) {
  var req = event.request;

  // Android share sheet -> BirdsWhere. Must come before the non-GET bail-out below.
  if (req.method === "POST" && /\/share-target\/?$/.test(new URL(req.url).pathname)) {
    event.respondWith((async function () {
      var to = "./?shared-file=0";
      try {
        var fd = await req.formData();
        var files = fd.getAll("files").filter(function (f) { return f && f.name; });
        if (files.length) {
          var c = await caches.open(SHARE_CACHE);
          var keys = await c.keys();
          await Promise.all(keys.map(function (k) { return c.delete(k); }));   // no stale carry-over
          for (var i = 0; i < files.length; i++) {
            await c.put(new Request("./shared/" + i + "/" + encodeURIComponent(files[i].name)),
                        new Response(files[i], { headers: { "Content-Type": files[i].type || "application/octet-stream" } }));
          }
          to = "./?shared-file=" + files.length;
        }
      } catch (e) { /* fall through to the 0-file redirect; the page then says nothing arrived */ }
      return Response.redirect(to, 303);
    })());
    return;
  }

  if (req.method !== "GET") return;

  var url = new URL(req.url);
  var sameOrigin = url.origin === self.location.origin;

  if (TILE_HOSTS.test(url.hostname)) {
    // ArcGIS "identify"/"query" calls share the tile hosts but are tiny,
    // position-specific JSON — don't let them fill (and evict) the tile cache.
    if (/\/(identify|query|find)/i.test(url.pathname)) return;
    event.respondWith(tileResponse(req));
    return;
  }
  // Species photo BYTES (the lookups on wikipedia/commons/wikidata/inaturalist stay API).
  // iNaturalist's own photos are the fallback for species Wikimedia has no picture of
  // (v1815) and belong in the same capped, version-independent store.
  if (url.hostname === "upload.wikimedia.org" ||
      (/(^|\.)(inaturalist-open-data\.s3\.amazonaws\.com|static\.inaturalist\.org|inaturalist\.org)$/.test(url.hostname) && /\/photos\//.test(url.pathname))) {
    event.respondWith(cacheFirstCapped(req, IMG_CACHE, IMG_CAP));
    return;
  }
  if (url.hostname === "xeno-canto.org" && url.search.indexOf("live=1") < 0 && (/\/download$/.test(url.pathname) || /\/ffts\//.test(url.pathname) || /\/spectrograms\//.test(url.pathname))) {
    event.respondWith(xcResponse(req));
    return;
  }
  if (API_HOSTS.test(url.hostname)) {
    event.respondWith(networkFirst(req, API_CACHE));
    return;
  }
  if (sameOrigin) {
    // The update machinery itself is never served from a cache: sw-register's version check
    // reads sw.js, and the shell cache-first path had been answering it with the copy cached on
    // the first check — so the page compared the running version with ITSELF and never learnt
    // of a new deploy whose install had failed (2026-10-17). The browser's own sw.js fetch for
    // an update bypasses this worker; this makes the page's check as fresh.
    if (/\/(sw\.js|files\.json)$/.test(url.pathname)) return;
    // Static, crawlable pages (about/…, robots.txt, sitemap.xml) are plain web pages, not
    // the app shell: never answer them with the cached index.html — leave them to the network.
    if (/\/(about|mappoints|terrain3d|model-compare)(\/|$)/.test(url.pathname) || /\/(robots\.txt|sitemap\.xml|google[0-9a-f]+\.html)$/.test(url.pathname)) return;   // mappoints/: the map-dot method page; terrain3d/: the 3-D terrain viewer — standalone pages
    // (The Migration Aloft radar moved to its own repo/site — no /aloft/ path here now.)
    if (/\.(onnx|csv|wasm|mjs)$/.test(url.pathname) ||
        /\/vendor\//.test(url.pathname) ||
        /\/birding-spots\//.test(url.pathname) ||   // bundled spot tiles → persistent data cache (offline once visited)
        /\/best-sites\//.test(url.pathname) ||      // bundled weekly best-site tiles → same persistent data cache
        /labels\.txt$/.test(url.pathname) ||
        /inference-worker\.js$/.test(url.pathname)) {
      event.respondWith(cacheFirst(req, DATA_CACHE));
    } else {
      event.respondWith(shellCacheFirst(req));   // app code served from cache — not re-downloaded per load
    }
    return;
  }
  // Other cross-origin (e.g. fonts): try network, fall back to any cache.
  event.respondWith(
    fetch(req).catch(function () {
      return caches.match(req);
    })
  );
});

// Never resolve a fetch handler to `undefined` — respondWith(undefined) surfaces
// as a hard network error. A synthesized 503 is a clean "offline/unavailable".
function offlineResponse() {
  return new Response("Offline", { status: 503, statusText: "Offline", headers: { "Content-Type": "text/plain" } });
}

function cacheFirst(req, cacheName) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      }).catch(function () {
        // Offline and not in this cache — fall back to any other cache. The
        // Leaflet marker/layer images are precached in the shell, so this is
        // what lets markers and icons render offline before they were ever
        // fetched into the data cache.
        return caches.match(req).then(function (hit2) { return hit2 || offlineResponse(); });
      });
    });
  });
}

// App shell (HTML/JS/CSS/i18n) — CACHE-FIRST. Once cached, the code is served
// straight from the device and is NOT re-downloaded while online; fresh code is
// pulled only when VERSION changes (a new SW installs and precaches a new
// cache). This is what keeps an installed/offline app from re-fetching ~1 MB of
// code on every load. Navigations resolve to the cached index.html so share
// links (?s=…) and deep links still open the cached app offline.
function shellCacheFirst(req) {
  return caches.open(SHELL_CACHE).then(function (cache) {
    if (req.mode === "navigate") {
      // The /f/ short link is its own tiny redirect page (precached), not the app shell.
      if (/\/f\/?$/.test(new URL(req.url).pathname)) return cache.match("f/index.html").then(function (hit) { return hit || fetch(req); });
      return cache.match("index.html").then(function (idx) {
        if (idx) return idx;
        return cache.match("./").then(function (root) {
          return root || fetch(req).catch(function () { return offlineResponse(); });
        });
      });
    }
    return cache.match(req).then(function (hit) {
      if (hit) return noStore(hit);   // served from cache — not re-downloaded
      // A shell asset that wasn't precached (e.g. added after install): fetch
      // once and store it so the next load is cache-served too. Bypass the browser's
      // HTTP cache: a lazy file (a language pack) changed by this version would otherwise
      // be filled from the 10-minute-old copy the previous version loaded, and the new
      // strings would read in English until the next update (seen 2026-10-01, v1950).
      return fetch(reload(req.url)).then(function (res) {
        if (res && res.ok) cache.put(req, res.clone());
        return noStore(res);
      }).catch(function () {
        return caches.match(req).then(function (hit2) { return hit2 ? noStore(hit2) : offlineResponse(); });
      });
    });
  });
}
// A shell file goes to the page marked no-store. Chrome keeps every script and stylesheet a
// renderer process loaded in a per-process memory cache and, on the next navigation in that
// process, serves it from there without asking this worker while the server's max-age (10 min
// on Pages) still holds — so a reload right after an update, or Settings → Force reload, could
// run the OLD app.js over the new shell. no-store on what we hand out makes the next load ask
// again, and we answer from the cache anyway, so nothing is downloaded twice (owner, 2026-10-31).
function noStore(res) {
  if (!res || res.type === "opaque" || res.type === "opaqueredirect") return res;
  try {
    var h = new Headers(res.headers); h.set("Cache-Control", "no-store");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  } catch (e) { return res; }
}

// timeoutMs (optional): if a cached copy exists and the network hasn't answered
// within this many ms, serve the cache immediately and let the network keep
// updating it in the background (stale-while-revalidate). Used for the app shell
// so an offline / dead-network boot doesn't stall on failing fetches. Omitted for
// the API cache, which should wait for fresh data and only fall back on failure.
function networkFirst(req, cacheName, timeoutMs) {
  // Bypass the browser HTTP cache for the network attempt ("no-store") so a
  // fresh deploy is picked up immediately — GitHub Pages' max-age would
  // otherwise let the SW serve a stale copy even though we try the network
  // first. We keep our own copy in CacheStorage for the offline fallback.
  // Build from the Request (not just its URL) so request headers — e.g. the
  // eBird X-eBirdApiToken — are preserved on the network attempt.
  return caches.open(cacheName).then(function (cache) {
    var netP = fetch(new Request(req, { cache: "no-store" }))
      .then(function (res) {
        if (res && res.ok) cache.put(req, res.clone());   // refresh cache (also for the bg update)
        return res;
      });
    function fallback() {
      return cache.match(req).then(function (hit) {
        if (hit) return hit;
        // A navigation must always get the shell, even uncached/offline, rather
        // than a hard network error — fall back to the precached index/root.
        if (req.mode === "navigate") {
          return cache.match("index.html")
            .then(function (idx) { return idx || cache.match("./"); })
            .then(function (s) { return s || offlineResponse(); });
        }
        return offlineResponse();
      });
    }
    if (!timeoutMs) return netP.catch(fallback);   // classic network-first (API)
    // Stale-while-revalidate with a timeout: serve the cache fast when the network
    // is slow/dead, but prefer a fresh response if it arrives within the window.
    return cache.match(req).then(function (hit) {
      if (!hit) return netP.catch(fallback);       // nothing cached → must wait for the network
      return new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () { if (!done) { done = true; resolve(hit); } }, timeoutMs);
        netP.then(function (res) {
          if (done) return; done = true; clearTimeout(timer);
          resolve(res && res.ok ? res : hit);
        }, function () {
          if (done) return; done = true; clearTimeout(timer);
          resolve(hit);                             // network failed fast → serve cache
        });
      });
    });
  });
}

// Tile request: serve from a pinned offline-area cache if present (never
// purged), otherwise the normal LRU tile cache.
function tileResponse(req) {
  return caches.keys().then(function (names) {
    var pinned = names.filter(function (n) { return n.indexOf(PINNED_PREFIX) === 0; });
    return (function tryPinned(i) {
      if (i >= pinned.length) return null;
      return caches.open(pinned[i]).then(function (c) { return c.match(req); })
        .then(function (hit) { return hit || tryPinned(i + 1); });
    })(0);
  }).then(function (pinnedHit) {
    if (pinnedHit) return pinnedHit;
    // A tile cached before the shards (in the old pool) still serves: match() needs no enumeration.
    return caches.open(TILE_CACHE).then(function (old) { return old.match(req); }).then(function (hit) {
      if (hit) return hit;
      return getTileCap().then(function (cap) { return cacheFirstCapped(req, tileShard(req.url), Math.ceil(cap / TILE_SHARDS)); });
    });
  });
}

// Cache-first with a FIFO cap. A hit is served as-is — we deliberately do NOT
// re-stamp it (the old delete→put ran detached and raced concurrent requests for
// the same tile and the trim pass, which could lose the entry or double-fetch).
// Plain insertion-order FIFO is a fine eviction policy for map tiles and has no
// race. Opaque (no-cors) responses have status 0 and MUST still be cached — every
// cross-origin tile is opaque, so this is what makes the map work offline; a
// visible (CORS/same-origin) error is skipped because res.ok is false.
// A clip or sonogram from Xeno-canto, cache-first and capped, both fetched WHOLE in no-cors mode (opaque: xeno-canto
// sends no CORS header on /download since about 2026-12). A whole opaque clip answers the audio element's range
// request (Chromium plays, seeks and loops it offline); a cached 206 would be a broken clip. Browsers whose audio
// loads skip the service worker (Firefox) or cannot play an opaque clip ask with ?live=1, which bypasses this.
// ?keep=1 is the page storing a species' clips ahead of time: answered (empty) once the clip is in the store, so the page
// fetches them one after another.
function xcResponse(req) {
  var keep = /[?&]keep=1/.test(req.url), url = req.url.split("#")[0].replace(/\?keep=1$/, "");
  return caches.open(XC_CACHE).then(function (cache) {
    return cache.match(url).then(function (hit) {
      if (hit) return keep ? new Response("") : hit;
      return fetch(new Request(url, { mode: "no-cors" })).then(function (res) {
        var put = res && (res.type === "opaque" || res.ok) ? cache.put(url, res.clone()).then(function () { queueTrim(XC_CACHE, cache, XC_CAP, xcTrim); }).catch(function () {}) : null;
        return keep ? Promise.resolve(put).then(function () { return new Response(""); }) : res;
      });
    });
  });
}
// The recording number in a clip or sonogram URL (/<nr>/download, /spectrograms/<h>/<nr>/…, /ffts/XC<nr>-…).
function xcNr(u) { var m = /\/(\d+)\/download|\/spectrograms\/[^/]+\/(\d+)\/|\/ffts\/XC(\d+)/.exec(u); return m ? (m[1] || m[2] || m[3]) : u; }
// FIFO like trim(), but a recording's clip and sonogram leave together (owner, 2026-12-05: "making sure both are available").
function xcTrim(cache, max) {
  return cache.keys().catch(function () { return null; }).then(function (keys) {
    if (!keys || keys.length <= max) return;
    var gone = Object.create(null), n = keys.length, dels = [];
    for (var i = 0; i < keys.length && n > max; i++) {
      var nr = xcNr(keys[i].url); if (gone[nr]) continue;
      gone[nr] = true;
      keys.forEach(function (k) { if (xcNr(k.url) === nr) { dels.push(cache.delete(k)); n--; } });
    }
    return Promise.all(dels).catch(function () {});
  });
}
function cacheFirstCapped(req, cacheName, max) {
  if (max <= 0) return fetch(req);   // caching Off — straight to the network, nothing stored
  return caches.open(cacheName).then(function (cache) {
    return cache.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && (res.ok || res.type === "opaque")) {
          cache.put(req, res.clone()).then(function () {
            queueTrim(cacheName, cache, max);
          });
        }
        return res;
      });
    });
  });
}

// Serialize trims: rapid concurrent tile fetches would otherwise fire many
// overlapping trim() passes, each independently reading cache.keys() then
// deleting overlapping keys[i] ranges, which can over-delete (below max) or
// thrash. Chain each queued trim onto the previous so at most one runs at a
// time, and coalesce — never pile up more than one additional pending pass.
// One chain PER CACHE (the 16 tile shards trim independently): a single shared chain let a
// trim queued for shard A be coalesced into shard B's pending pass, so A could sit over its cap.
var trimChains = {};   // cacheName -> { trimming: tail promise | null, pending: bool }

function queueTrim(cacheName, cache, max, fn) {
  var st = trimChains[cacheName] || (trimChains[cacheName] = { trimming: null, pending: false });
  if (st.trimming) {
    // A trim is running; queue at most one follow-up pass behind it.
    if (st.pending) return st.trimming;
    st.pending = true;
    st.trimming = st.trimming.then(function () {
      st.pending = false;
      return (fn || trim)(cache, max);
    });
  } else {
    st.trimming = (fn || trim)(cache, max);
  }
  // Whichever branch set the tail, clear it once the chain drains. New work
  // arriving meanwhile reassigns the tail to a later promise, so this only
  // nulls when nothing further has been chained on.
  var tail = st.trimming;
  var clear = function () { if (st.trimming === tail) st.trimming = null; };
  tail.then(clear, clear);
  return st.trimming;
}

// Cache Storage preserves insertion order, so cache.keys() returns requests
// oldest-first (FIFO) — keys[0..excess-1] are the oldest. The app's computed
// range blob (https://mapcache.local/…) shares this pool so it survives deploys,
// but it is NOT a tile and must never be evicted by tile churn — exclude it from
// both the cap count and deletion.
function trim(cache, max) {
  if (!isFinite(max)) return Promise.resolve();
  return cache.keys().catch(function () { return null; }).then(function (keys) {   // an enumeration the browser refuses → skip this pass, never throw
    if (!keys) return;
    var tiles = keys.filter(function (k) { return k.url.indexOf("mapcache.local") < 0; });
    if (tiles.length <= max) return;
    var excess = tiles.length - max;
    var dels = [];
    for (var i = 0; i < excess; i++) dels.push(cache.delete(tiles[i]));
    return Promise.all(dels).catch(function () {});   // a refused delete must not reject the trim chain (a rejected tail stalled that cache's trims for good)
  });
}
