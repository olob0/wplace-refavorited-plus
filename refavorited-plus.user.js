// ==UserScript==
// @name         Refavorited+
// @namespace    lobo-refavorited-plus
// @version      1.0
// @description  Unlimited favorites for wplace.live, on top of the native favorites system
// @author       lobo (forked from allanf181)
// @license      MIT
// @match        *://wplace.live/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=wplace.live
// @homepageURL  https://github.com/olob0/wplace-refavorited-plus
// @updateURL    https://raw.githubusercontent.com/olob0/wplace-refavorited-plus/main/refavorited-plus.user.js
// @downloadURL  https://raw.githubusercontent.com/olob0/wplace-refavorited-plus/main/refavorited-plus.user.js
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @run-at       document-start
// ==/UserScript==

/*
 * How it works
 * ------------
 * wplace keeps favorites on the server (capped at 100) and ships them inside `GET /me`.
 * This script sits between the page and the backend:
 *
 *   - `GET /me`            → server favorites + local favorites, merged.
 *   - writes on a local id → handled in userscript storage, never sent to the server.
 *   - writes on a server id→ forwarded untouched (except local folder references).
 *   - new favorite         → server while it has room, local afterwards (or always local).
 *
 * Local ids live at LOCAL_BASE and up, so routing is decided by id alone.
 * Responses are always fresh `Response` objects (the page flags patched ones).
 */

(function () {
  "use strict";

  const W = unsafeWindow;
  const NAME = GM_info.script.name;
  const VERSION = GM_info.script.version;
  const REPO_URL = "https://github.com/olob0/wplace-refavorited-plus";
  const RAW_URL = "https://raw.githubusercontent.com/olob0/wplace-refavorited-plus/main";
  const CHANGELOG_URL = `${RAW_URL}/CHANGELOG.md`;
  const INSTALL_URL = `${RAW_URL}/refavorited-plus.user.js`;
  const ISSUES_URL = `${REPO_URL}/issues/new/choose`;
  const BACKEND = "https://backend.wplace.live";
  const LOCAL_BASE = 2_000_000_000;
  const DB_NAME = "refavorited-plus";
  const DB_VERSION = 1;
  const LEGACY_KEY = "favorites"; // page localStorage key used by Refavorited+ <= 0.7
  const NAME_MAX = 128;
  const TILE_SIZE = 1000;
  const TILES = 2 ** 11;

  const log = (...a) => W.console.log(`%c[${NAME}]`, "color:#f5c542;font-weight:bold", ...a);
  const warn = (...a) => W.console.warn(`[${NAME}]`, ...a);

  /* ------------------------------------------------------------------ */
  /* Storage                                                             */
  /* ------------------------------------------------------------------ */

  const DEFAULT_STORE = {
    v: 1,
    nextId: LOCAL_BASE + 1,
    mode: "auto", // "auto": server first, local when full | "local": always local
    locations: [], // native location shape, region may be null until resolved
    folders: [], // native folder shape
    overrides: {}, // serverLocationId -> { folderId } when a server favorite sits in a local folder
    order: [], // merged location order (ids), as last sent by the page
    folderOrder: [], // merged folder order (ids)
    legacyMigrated: false,
    lastSeenVersion: null, // last version whose changelog was shown
    updatePromptedVersion: null, // last published version we announced
  };

  // IndexedDB on the wplace.live origin: no 5 MB localStorage cap.
  //   locations (keyPath id) · folders (keyPath id) · meta (key → value)
  // Everything is mirrored in memory (`store`); save() writes it back in one transaction.
  const META_KEYS = ["v", "nextId", "mode", "overrides", "order", "folderOrder", "legacyMigrated", "lastSeenVersion", "updatePromptedVersion"];

  let store = structuredClone(DEFAULT_STORE);
  let dbPromise = null;

  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("locations")) db.createObjectStore("locations", { keyPath: "id" });
          if (!db.objectStoreNames.contains("folders")) db.createObjectStore("folders", { keyPath: "id" });
          if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => warn("IndexedDB upgrade blocked by another tab");
      });
    }
    return dbPromise;
  }

  const reqDone = (req) =>
    new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  async function loadStore() {
    const db = await openDb();
    const tx = db.transaction(["locations", "folders", "meta"], "readonly");
    const [locations, folders, keys, values] = await Promise.all([
      reqDone(tx.objectStore("locations").getAll()),
      reqDone(tx.objectStore("folders").getAll()),
      reqDone(tx.objectStore("meta").getAllKeys()),
      reqDone(tx.objectStore("meta").getAll()),
    ]);
    const next = { ...structuredClone(DEFAULT_STORE), locations, folders };
    keys.forEach((k, i) => {
      if (META_KEYS.includes(k)) next[k] = values[i];
    });
    // Keep insertion order stable (getAll returns by id, which is creation order).
    store = next;
  }

  // Coalesce every change made in the same tick into one write.
  let saveQueued = false;
  let lastWrite = Promise.resolve();
  function save() {
    if (saveQueued) return;
    saveQueued = true;
    queueMicrotask(() => {
      saveQueued = false;
      lastWrite = lastWrite.then(writeStore).catch((e) => warn("IndexedDB write failed", e));
    });
  }

  async function writeStore() {
    const db = await openDb();
    const snapshot = structuredClone(store);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["locations", "folders", "meta"], "readwrite");
      const locs = tx.objectStore("locations");
      const folders = tx.objectStore("folders");
      const meta = tx.objectStore("meta");
      locs.clear();
      folders.clear();
      for (const l of snapshot.locations) locs.put(l);
      for (const f of snapshot.folders) folders.put(f);
      for (const k of META_KEYS) meta.put(snapshot[k], k);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    if (channel) channel.postMessage("changed");
  }

  // Other tabs reload from IndexedDB when this one writes.
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(DB_NAME) : null;
  if (channel) {
    channel.onmessage = () => {
      ready = ready.then(loadStore).catch((e) => warn("IndexedDB reload failed", e));
    };
  }

  let ready = loadStore().catch((e) => warn("IndexedDB load failed, starting empty", e));

  const isLocal = (id) => typeof id === "number" && id >= LOCAL_BASE;
  const newId = () => store.nextId++;
  const findLoc = (id) => store.locations.find((l) => l.id === id);
  const findFolder = (id) => store.folders.find((f) => f.id === id);

  /* ------------------------------------------------------------------ */
  /* Coordinates                                                         */
  /* ------------------------------------------------------------------ */

  // tile/pixel (top-left corner) -> [lat, lng]. Pass pixel + 0.5 for the pixel center.
  function tileToLatLng(tile, pixel) {
    const x = tile[0] + pixel[0] / TILE_SIZE;
    const y = tile[1] + pixel[1] / TILE_SIZE;
    const lng = (x / TILES) * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / TILES))) * 180) / Math.PI;
    return [lat, lng];
  }

  function latLngToTile(lat, lng) {
    const x = ((lng + 180) / 360) * TILES;
    const latRad = (lat * Math.PI) / 180;
    const y = ((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * TILES;
    const px = Math.floor(x * TILE_SIZE);
    const py = Math.floor(y * TILE_SIZE);
    return {
      tile: [Math.floor(px / TILE_SIZE), Math.floor(py / TILE_SIZE)],
      pixel: [px % TILE_SIZE, py % TILE_SIZE],
    };
  }

  const coordKey = (lat, lng) => `${lat.toFixed(4)}, ${lng.toFixed(4)}`;

  /* ------------------------------------------------------------------ */
  /* Network plumbing                                                    */
  /* ------------------------------------------------------------------ */

  const nativeFetch = W.fetch;
  const toPage = (o) => (typeof cloneInto === "function" ? cloneInto(o, W) : o);

  // Fresh page-realm Response; never mutate a real one (the page checks for own json/text).
  function jsonResponse(data, status = 200, baseHeaders) {
    const headers = new W.Headers(baseHeaders || undefined);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json");
    return new W.Response(data === undefined ? null : JSON.stringify(data), toPage({ status, headers }));
  }

  function backend(path, body) {
    return nativeFetch.call(
      W,
      BACKEND + path,
      toPage({
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  // What we last saw from the server.
  const server = { count: null, max: 100, folderIds: new Set(), locIds: new Set() };

  /* ------------------------------------------------------------------ */
  /* Merge                                                               */
  /* ------------------------------------------------------------------ */

  const FALLBACK_REGION = { id: 0, cityId: 0, name: "Local", number: 0, countryId: 0 };

  function sortByIds(items, ids) {
    const rank = new Map(ids.map((id, i) => [id, i]));
    return items
      .map((item, i) => ({ item, i, r: rank.has(item.id) ? rank.get(item.id) : Infinity }))
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .map((x) => x.item);
  }

  function presentLocal(loc) {
    return { ...loc, region: loc.region || FALLBACK_REGION };
  }

  function mergeMe(me) {
    const sLocs = me.favoriteLocations || [];
    const sFolders = me.favoriteFolders || [];

    server.count = sLocs.length;
    server.max = me.maxFavoriteLocations;
    server.locIds = new Set(sLocs.map((l) => l.id));
    server.folderIds = new Set(sFolders.map((f) => f.id));

    // Forget overrides for server favorites that no longer exist.
    let dirty = false;
    for (const key of Object.keys(store.overrides)) {
      if (!server.locIds.has(Number(key))) {
        delete store.overrides[key];
        dirty = true;
      }
    }
    if (dirty) save();

    const folders = sortByIds([...sFolders, ...store.folders.map((f) => ({ ...f }))], store.folderOrder);
    const folderIds = new Set(folders.map((f) => f.id));

    let locs = [
      ...sLocs.map((l) => {
        const ov = store.overrides[l.id];
        return ov ? { ...l, folderId: ov.folderId } : l;
      }),
      ...store.locations.map(presentLocal),
    ];
    // A favorite pointing at a folder that no longer exists would not render at all.
    for (const l of locs) if (l.folderId && !folderIds.has(l.folderId)) l.folderId = null;
    locs = sortByIds(locs, store.order);
    locs.forEach((l, i) => {
      if (isLocal(l.id)) l.position = i;
    });
    folders.forEach((f, i) => {
      if (isLocal(f.id)) f.position = i + 1;
    });

    me.favoriteLocations = locs;
    me.favoriteFolders = folders;
    // Honest capacity: server limit + what is stored locally + one free local slot,
    // so the native ⭐ stays enabled once the server is full.
    me.maxFavoriteLocations = server.max + store.locations.length + 1;
    return me;
  }

  /* ------------------------------------------------------------------ */
  /* Local operations                                                    */
  /* ------------------------------------------------------------------ */

  function addLocal({ latitude, longitude, zoom }, extra = {}) {
    const total = (server.count || 0) + store.locations.length;
    const loc = {
      id: newId(),
      name: `Location ${total + 1}`,
      latitude,
      longitude,
      zoom: zoom ?? 15,
      hidden: false,
      folderId: null,
      position: 2147483647,
      icon: "star",
      iconFilled: true,
      backgroundColor: 0,
      iconColor: 9,
      region: null,
      ...extra,
    };
    store.locations.push(loc);
    save();
    queueRegion(loc.id);
    return loc;
  }

  const EDITABLE = ["name", "latitude", "longitude", "zoom", "hidden", "icon", "iconFilled", "backgroundColor", "iconColor"];

  function updateLocal(body) {
    const loc = findLoc(body.id);
    if (!loc) return jsonResponse({ error: "Not found" }, 404);
    if (typeof body.name === "string") {
      const name = body.name.trim();
      if (!name || name.length > NAME_MAX) return jsonResponse({ error: "Bad request" }, 400);
      body.name = name;
    }
    const moved = (body.latitude !== undefined && body.latitude !== loc.latitude) ||
      (body.longitude !== undefined && body.longitude !== loc.longitude);
    for (const k of EDITABLE) if (body[k] !== undefined) loc[k] = body[k];
    if ("folderId" in body) loc.folderId = body.folderId || null;
    if (moved) {
      loc.region = null;
      queueRegion(loc.id);
    }
    save();
    return jsonResponse(presentLocal(loc));
  }

  function removeLocal(id) {
    store.locations = store.locations.filter((l) => l.id !== id);
    store.order = store.order.filter((x) => x !== id);
    save();
  }

  /* ------------------------------------------------------------------ */
  /* Route handlers                                                      */
  /* ------------------------------------------------------------------ */

  async function handleMe(args) {
    const res = await nativeFetch.apply(W, args);
    if (!res.ok) return res;
    let me;
    try {
      me = await res.clone().json();
    } catch {
      return res;
    }
    if (!me || !Array.isArray(me.favoriteLocations)) return res;
    try {
      migrateLegacy();
      return jsonResponse(mergeMe(me), res.status, res.headers);
    } catch (e) {
      warn("merge failed, showing server favorites only", e);
      return res;
    }
  }

  async function handleAdd(args, body) {
    const serverFull = server.count !== null && server.count >= server.max;
    if (store.mode !== "local" && !serverFull) {
      const res = await nativeFetch.apply(W, args);
      if (res.ok) {
        server.count = (server.count || 0) + 1;
        return res;
      }
      if (res.status !== 403) return res;
      // 403 = server full; fall through to local.
      server.count = server.max;
    }
    const loc = addLocal(body);
    log("saved locally:", loc.name);
    return jsonResponse(presentLocal(loc));
  }

  async function handleDelete(args, body) {
    if (isLocal(body.id)) {
      removeLocal(body.id);
      return jsonResponse(undefined, 200);
    }
    const res = await nativeFetch.apply(W, args);
    if (res.ok) {
      if (store.overrides[body.id]) {
        delete store.overrides[body.id];
        save();
      }
      if (server.count) server.count--;
    }
    return res;
  }

  async function handleUpdate(args, body) {
    if (isLocal(body.id)) return updateLocal(body);

    // Server favorite going into a local folder: keep it in the root server-side.
    if (isLocal(body.folderId)) {
      store.overrides[body.id] = { folderId: body.folderId };
      save();
      const res = await backend("/favorite-location/update", { ...body, folderId: 0 });
      if (!res.ok) return res;
      const json = await res.json();
      return jsonResponse({ ...json, folderId: body.folderId }, res.status, res.headers);
    }
    if (store.overrides[body.id]) {
      delete store.overrides[body.id];
      save();
    }
    return nativeFetch.apply(W, args);
  }

  async function handleOrganize(args, body) {
    switch (body.action) {
      case "pins": {
        for (const l of store.locations) l.hidden = !!body.hidden;
        if (!body.hidden) for (const f of store.folders) f.hidden = false;
        save();
        if (server.count === 0) return jsonResponse({});
        return nativeFetch.apply(W, args);
      }

      case "folder": {
        const creating = !body.id;
        if (creating && (body.locationId === undefined || isLocal(body.locationId))) {
          const folder = {
            id: newId(),
            name: String(body.name || "").trim().slice(0, NAME_MAX) || "Folder",
            hidden: false,
            collapsed: false,
            position: store.folders.length + 1,
          };
          store.folders.push(folder);
          const loc = body.locationId !== undefined && findLoc(body.locationId);
          if (loc) loc.folderId = folder.id;
          save();
          return jsonResponse({ folder });
        }
        if (isLocal(body.id)) {
          const folder = findFolder(body.id);
          if (!folder) return jsonResponse({ error: "Not found" }, 404);
          if (typeof body.name === "string" && body.name.trim()) folder.name = body.name.trim().slice(0, NAME_MAX);
          if (typeof body.hidden === "boolean") folder.hidden = body.hidden;
          if (typeof body.collapsed === "boolean") folder.collapsed = body.collapsed;
          save();
          return jsonResponse({ folder });
        }
        return nativeFetch.apply(W, args);
      }

      case "delete-folder": {
        for (const l of store.locations) if (l.folderId === body.id) l.folderId = null;
        for (const [k, ov] of Object.entries(store.overrides)) if (ov.folderId === body.id) delete store.overrides[k];
        if (isLocal(body.id)) {
          store.folders = store.folders.filter((f) => f.id !== body.id);
          store.folderOrder = store.folderOrder.filter((x) => x !== body.id);
          save();
          return jsonResponse({});
        }
        save();
        return nativeFetch.apply(W, args);
      }

      case "order": {
        store.order = Array.isArray(body.ids) ? body.ids : store.order;
        const serverBody = { action: "order", ids: store.order.filter((id) => !isLocal(id)) };
        if (body.id !== undefined) {
          const folderId = body.folderId || null;
          if (isLocal(body.id)) {
            const loc = findLoc(body.id);
            if (loc) loc.folderId = folderId;
          } else if (isLocal(folderId)) {
            store.overrides[body.id] = { folderId };
          } else {
            delete store.overrides[body.id];
            serverBody.id = body.id;
            serverBody.folderId = body.folderId;
          }
        }
        save();
        if (!serverBody.ids.length) return jsonResponse({});
        return backend("/favorite-location/organize", serverBody);
      }

      case "folder-order": {
        store.folderOrder = Array.isArray(body.ids) ? body.ids : store.folderOrder;
        save();
        const ids = store.folderOrder.filter((id) => !isLocal(id));
        if (!ids.length) return jsonResponse({});
        return backend("/favorite-location/organize", { ...body, ids });
      }

      default:
        return nativeFetch.apply(W, args);
    }
  }

  function route(input, init) {
    const url = typeof input === "string" ? input : input instanceof W.URL ? input.href : input && input.url;
    if (!url || !url.startsWith(BACKEND + "/")) return null;
    const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    const path = new URL(url).pathname;

    if (path === "/me" && method === "GET") return (args) => handleMe(args);
    if (method !== "POST" || !path.startsWith("/favorite-location")) return null;
    if (!init || typeof init.body !== "string") return null;

    let body;
    try {
      body = JSON.parse(init.body);
    } catch {
      return null;
    }
    switch (path) {
      case "/favorite-location":
        return (args) => handleAdd(args, body);
      case "/favorite-location/delete":
        return (args) => handleDelete(args, body);
      case "/favorite-location/update":
        return (args) => handleUpdate(args, body);
      case "/favorite-location/organize":
        return (args) => handleOrganize(args, body);
    }
    return null;
  }

  function hookedFetch(input, init) {
    const args = arguments;
    let handler = null;
    try {
      handler = route(input, init);
    } catch (e) {
      warn("route error", e);
    }
    if (!handler) return nativeFetch.apply(this, args);
    return new W.Promise((resolve, reject) => {
      ready.then(() => handler(args)).then(resolve, (e) => {
        warn("handler error, passing request through", e);
        nativeFetch.apply(W, args).then(resolve, reject);
      });
    });
  }

  if (typeof exportFunction === "function") {
    exportFunction(hookedFetch, W, { defineAs: "fetch" });
  } else {
    W.fetch = hookedFetch;
  }
  log("fetch proxy installed");

  /* ------------------------------------------------------------------ */
  /* Region lookup (city #N), throttled                                  */
  /* ------------------------------------------------------------------ */

  const regionQueue = new Set();
  let regionTimer = null;

  function queueRegion(id) {
    regionQueue.add(id);
    if (!regionTimer) regionTimer = setTimeout(drainRegions, 300);
  }

  async function drainRegions() {
    regionTimer = null;
    const [id] = regionQueue;
    if (id === undefined) return;
    regionQueue.delete(id);
    const loc = findLoc(id);
    let delay = 1500;
    if (loc && !loc.region) {
      try {
        const { tile, pixel } = latLngToTile(loc.latitude, loc.longitude);
        const res = await nativeFetch.call(
          W,
          `${BACKEND}/s0/pixel/${tile[0]}/${tile[1]}?x=${pixel[0]}&y=${pixel[1]}`,
          toPage({ credentials: "include" }),
        );
        if (res.status === 429) {
          regionQueue.add(id);
          delay = 60_000;
        } else if (res.ok) {
          const data = await res.json();
          const fresh = findLoc(id);
          if (fresh && data && data.region) {
            fresh.region = data.region;
            save();
          }
        }
      } catch (e) {
        warn("region lookup failed", e);
      }
    }
    if (regionQueue.size) regionTimer = setTimeout(drainRegions, delay);
  }

  function queueMissingRegions() {
    for (const l of store.locations) if (!l.region) regionQueue.add(l.id);
    if (regionQueue.size && !regionTimer) regionTimer = setTimeout(drainRegions, 5000);
  }

  /* ------------------------------------------------------------------ */
  /* Import / export / legacy migration                                  */
  /* ------------------------------------------------------------------ */

  // Refavorited+ <= 0.7 entries: { title, posObj: { coords: [lat, lng], tile, pixel } }
  function fromLegacy(entry) {
    const pos = entry && entry.posObj;
    if (!pos) return null;
    let latLng = pos.coords;
    if (Array.isArray(pos.tile) && Array.isArray(pos.pixel)) {
      latLng = tileToLatLng(pos.tile, [pos.pixel[0] + 0.5, pos.pixel[1] + 0.5]);
    }
    if (!Array.isArray(latLng)) return null;
    return {
      name: String(entry.title || "").trim().slice(0, NAME_MAX) || "Location",
      latitude: latLng[0],
      longitude: latLng[1],
      zoom: 15,
    };
  }

  function ensureFolder(name) {
    let folder = store.folders.find((f) => f.name === name);
    if (!folder) {
      folder = { id: newId(), name, hidden: false, collapsed: true, position: store.folders.length + 1 };
      store.folders.push(folder);
    }
    return folder;
  }

  // Adds favorites locally, skipping ones already present at the same spot.
  function importEntries(entries, folderName) {
    const known = new Set(store.locations.map((l) => coordKey(l.latitude, l.longitude)));
    const folder = folderName ? ensureFolder(folderName) : null;
    let added = 0;
    for (const e of entries) {
      if (!e || typeof e.latitude !== "number" || typeof e.longitude !== "number") continue;
      const key = coordKey(e.latitude, e.longitude);
      if (known.has(key)) continue;
      known.add(key);
      const extra = { name: e.name };
      for (const k of ["icon", "iconFilled", "backgroundColor", "iconColor", "hidden"]) if (e[k] !== undefined) extra[k] = e[k];
      if (e.region) extra.region = e.region;
      extra.folderId = folder ? folder.id : null;
      const loc = addLocal(e, extra);
      if (!e.region) regionQueue.add(loc.id);
      added++;
    }
    save();
    return added;
  }

  function decodeLegacyText(text) {
    const trimmed = text.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) return JSON.parse(trimmed);
    // Old exports are btoa() of the raw JSON string (latin-1 bytes of UTF-16 code units).
    const bin = atob(trimmed);
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    } catch {
      return JSON.parse(bin);
    }
  }

  function migrateLegacy() {
    if (store.legacyMigrated) return;
    store.legacyMigrated = true;
    let raw = null;
    try {
      raw = W.localStorage.getItem(LEGACY_KEY);
    } catch {}
    let list = [];
    try {
      list = raw ? JSON.parse(raw) : [];
    } catch {}
    const entries = Array.isArray(list) ? list.map(fromLegacy).filter(Boolean) : [];
    const added = entries.length ? importEntries(entries, "Refavorited+ (old)") : 0;
    save();
    if (added) log(`migrated ${added} favorites from the old version`);
  }

  function exportAll() {
    const data = {
      format: "refavorited-plus",
      v: 1,
      exportedAt: new Date().toISOString(),
      folders: store.folders,
      locations: store.locations,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `refavorited-plus-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function importFromText(text) {
    const data = decodeLegacyText(text);
    let entries;
    let folderName = "Imported";
    if (Array.isArray(data)) {
      entries = data.map(fromLegacy).filter(Boolean);
    } else if (data && data.format === "refavorited-plus" && Array.isArray(data.locations)) {
      const folderNames = new Map((data.folders || []).map((f) => [f.id, f.name]));
      // Keep the exported folder structure.
      let added = 0;
      const groups = new Map();
      for (const l of data.locations) {
        const name = folderNames.get(l.folderId) || null;
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(l);
      }
      for (const [name, list] of groups) added += importEntries(list, name);
      return added;
    } else {
      throw new Error("unrecognised format");
    }
    return importEntries(entries, folderName);
  }

  function pickFile() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,.txt,application/json,text/plain";
      input.onchange = () => resolve(input.files && input.files[0] ? input.files[0].text() : null);
      input.click();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Settings panel                                                      */
  /* ------------------------------------------------------------------ */

  const STRINGS = {
    settings: "Refavorited+ settings",
    saveMode: "Save new favorites",
    modeAuto: "Server first",
    modeAutoHint: "Uses the 100 server slots, then saves in this browser.",
    modeLocal: "Always local",
    modeLocalHint: "Never uses server slots. Everything new stays in this browser.",
    storage: "Storage",
    server: "On the server",
    local: "In this browser",
    folders: "Local folders",
    regions: "City names pending",
    size: "Local data size",
    backup: "Backup",
    export: "Export",
    importFile: "Import file",
    paste: "Paste text",
    pasteHint: "Paste an export (old base64 or new JSON)",
    importBtn: "Import",
    imported: (n) => `Imported ${n} favorites.`,
    importFailed: (m) => `Import failed: ${m}`,
    badFormat: "unrecognised format",
    reload: "Reload to show",
    backupHint: "Local favorites are erased if you clear wplace.live site data. Export a backup now and then.",
    close: "Close",
    issue: "Report a bug",
    badgeTitle: "Saved in this browser by Refavorited+",
    counterTitle: (s, m, l) => `${s} of ${m} on the server, ${l} saved in this browser`,
    changelogEmpty: "Could not load the changelog right now.",
    whatsNew: (v) => `What's new in Refavorited+ v${v}`,
    updateAvailable: (v) => `Version ${v} is available.`,
    updateNow: "Update",
    updateTitle: (v) => `Refavorited+ v${v} is out`,
    important: "Important",
    gotIt: "Got it",
    newsSection: "What's new",
    seeWhatsNew: (v) => `See what's new in v${v}`,
    seeWhatsNewHint: "Changes, important notices and older versions.",
    showMore: (n) => `+${n} more`,
    sectionLabel: { added: "New", changed: "Changes", fixed: "Fixes", removed: "Removed" },
  };
  const t = () => STRINGS;

  const GEAR_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true" style="width:16px;height:16px;flex-shrink:0">' +
    '<path d="M10 1h4v3h-4zM10 20h4v3h-4zM1 10h3v4H1zM20 10h3v4h-3zM4 4h3v3H4zM17 4h3v3h-3zM4 17h3v3H4zM17 17h3v3h-3zM6 6h12v12H6zM10 10v4h4v-4z"/></svg>';

  const STAR_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="width:16px;height:16px;flex-shrink:0">' +
    '<path d="M13 3h2v4h8v4h-2v2h-2v3h2v6h-5v-2h-2v-2h-4v2H8v2H3v-6h2v-3H3v-2H1V7h8V3h2V1h2v2Z"/></svg>';

  const WARN_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="width:16px;height:16px">' +
    '<path d="M10 2h4v2h2v4h2v4h2v4h2v6H2v-6h2v-4h2V8h2V4h2zM11 8v7h2V8zM11 17v2h2v-2z" fill-rule="evenodd"/></svg>';

  const CLOSE_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="width:16px;height:16px">' +
    '<path d="M4 4h3v3H4zM7 7h3v3H7zM10 10h4v4h-4zM14 14h3v3h-3zM17 17h3v3h-3zM17 4h3v3h-3zM14 7h3v3h-3zM7 14h3v3H7zM4 17h3v3H4z"/></svg>';

  const CSS = `
    .rfp-dialog{border:0;padding:0;margin:auto;max-width:min(440px,calc(100vw - 24px));width:100%;
      background:var(--color-base-100,#2a303c);color:var(--color-base-content,#c9d4e3);
      border:1px solid color-mix(in srgb,var(--color-base-content,#c9d4e3) 15%,transparent);
      box-shadow:0 10px 30px rgba(0,0,0,.45);font-size:13px}
    .rfp-dialog::backdrop{background:rgba(0,0,0,.4)}
    .rfp-head{display:flex;align-items:center;gap:10px;padding:16px 18px 12px;
      border-bottom:1px solid color-mix(in srgb,var(--color-base-content,#c9d4e3) 12%,transparent)}
    .rfp-head h3{flex:1;margin:0;font-size:17px;font-weight:700}
    .rfp-body{padding:14px 18px 18px;display:flex;flex-direction:column;gap:18px;max-height:70vh;overflow:auto}
    .rfp-sec h4{margin:0 0 8px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;opacity:.6}
    .rfp-opt{display:flex;gap:10px;align-items:flex-start;padding:10px 12px;cursor:pointer;margin-bottom:6px;
      background:var(--color-base-200,#242933);border:1px solid transparent}
    .rfp-opt:has(input:checked){border-color:var(--color-primary,#605dff)}
    .rfp-opt input{margin-top:2px;accent-color:var(--color-primary,#605dff)}
    .rfp-opt b{display:block;font-size:13px}
    .rfp-opt small{opacity:.65;font-size:12px}
    .rfp-stats{display:grid;grid-template-columns:1fr auto;gap:4px 12px;margin:0}
    .rfp-stats dt{opacity:.7}.rfp-stats dd{margin:0;font-family:ui-monospace,monospace;text-align:right}
    .rfp-row{display:flex;flex-wrap:wrap;gap:8px}
    .rfp-hint{opacity:.6;font-size:12px;margin:8px 0 0}
    .rfp-msg{font-size:12px;margin:8px 0 0;display:flex;align-items:center;gap:8px}
    .rfp-msg:empty{display:none}
    .rfp-paste{display:none;flex-direction:column;gap:8px;margin-top:8px}
    .rfp-paste.open{display:flex}
    .rfp-paste textarea{min-height:90px;resize:vertical;font:12px ui-monospace,monospace;padding:8px;
      background:var(--color-base-200,#242933);color:inherit;border:1px solid color-mix(in srgb,var(--color-base-content,#c9d4e3) 20%,transparent)}
    .rfp-foot{display:flex;justify-content:space-between;opacity:.6;font-size:12px;padding:0 18px 14px}
    .rfp-foot a{color:inherit}
    .rfp-links{display:flex;gap:12px}
    .rfp-update{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;
      background:#f5c54222;border:1px solid #f5c54266;color:#f5c542;font-weight:600}
    .rfp-update a{text-decoration:none;color:var(--color-base-content,#c9d4e3)}
    .rfp-news{display:flex;gap:10px;align-items:flex-start;width:100%;padding:10px 12px;cursor:pointer;text-align:left;
      color:inherit;font:inherit;background:var(--color-base-200,#242933);border:1px solid #f5c54266}
    .rfp-news:hover{border-color:#f5c542}
    .rfp-news b{display:block;font-size:13px}
    .rfp-news small{opacity:.65;font-size:12px}
    .rfp-wide{max-width:min(520px,calc(100vw - 24px))}
    .rfp-log{display:flex;flex-direction:column;gap:12px}
    .rfp-ver{display:flex;align-items:baseline;gap:8px}
    .rfp-ver-pill{font:700 15px ui-monospace,monospace;padding:2px 8px;background:#f5c542;color:#1d1f24}
    .rfp-ver small{opacity:.5;font-size:11px}
    .rfp-lead{margin:0;font-size:14px;line-height:1.5;font-weight:500}
    .rfp-callout{padding:12px 14px;background:#f5c5421a;border:1px solid #f5c54280;border-left-width:4px}
    .rfp-callout-title{display:flex;align-items:center;gap:6px;color:#f5c542;font-weight:700;font-size:12px;
      text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}
    .rfp-group{display:flex;flex-direction:column;align-items:flex-start;gap:4px}
    .rfp-tag{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;padding:1px 6px;border:1px solid}
    .rfp-tag-added{color:#4ade80;border-color:#4ade8066;background:#4ade801a}
    .rfp-tag-changed{color:#60a5fa;border-color:#60a5fa66;background:#60a5fa1a}
    .rfp-tag-fixed{color:#c084fc;border-color:#c084fc66;background:#c084fc1a}
    .rfp-tag-removed,.rfp-tag-other{color:inherit;opacity:.7;border-color:currentColor}
    .rfp-log ul{margin:0;padding-left:18px;list-style:disc;align-self:stretch}
    .rfp-log li{margin:3px 0;line-height:1.45}
    .rfp-log p{margin:0}
    .rfp-log code{font:11px ui-monospace,monospace;padding:0 3px;background:var(--color-base-200,#242933)}
    .rfp-more{background:none;border:0;padding:0;color:var(--color-primary,#605dff);font-size:12px;font-weight:600;cursor:pointer}
    .rfp-old{opacity:.85;border-top:1px solid color-mix(in srgb,var(--color-base-content,#c9d4e3) 12%,transparent);padding-top:10px}
    .rfp-old summary{cursor:pointer;list-style:none}
    .rfp-old summary::-webkit-details-marker{display:none}
    .rfp-old .rfp-ver-pill{background:var(--color-base-200,#242933);color:inherit;font-size:12px}
    .rfp-primary{padding:6px 16px;border:0;cursor:pointer;font-weight:700;font-size:13px;
      background:var(--color-primary,#605dff);color:#fff}
    .rfp-foot:has(.rfp-primary){opacity:1;align-items:center}
    .rfp-foot:has(.rfp-primary) .rfp-links{opacity:.6}
    .rfp-gear{position:relative}
    .rfp-gear[data-update]::after{content:"";position:absolute;top:2px;right:2px;width:7px;height:7px;border-radius:50%;background:#f5c542}
  `;
  const BTN_CLASS = "game-button bg-base-200 hover:bg-base-300 flex min-h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold sm:text-sm";

  let settingsDialog = null;

  function ensureCss() {
    if (document.getElementById("rfp-css")) return;
    const style = document.createElement("style");
    style.id = "rfp-css";
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "on") for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
      else if (k === "html") node.innerHTML = v;
      else if (k === "text") node.textContent = v;
      else node.setAttribute(k, v);
    }
    for (const c of [].concat(children)) if (c) node.append(c);
    return node;
  }

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  function renderStats(dl) {
    const s = t();
    const rows = [
      [s.server, server.count === null ? "–" : `${server.count}/${server.max}`],
      [s.local, String(store.locations.length)],
      [s.folders, String(store.folders.length)],
      [s.regions, String(store.locations.filter((l) => !l.region).length)],
      [s.size, formatBytes(new Blob([JSON.stringify(store)]).size)],
    ];
    dl.replaceChildren(...rows.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })]));
  }

  // Shared modal: our own <dialog> so it stacks above wplace's modal dialogs.
  function openModal({ title, icon, body, foot, wide = false }) {
    ensureCss();
    const s = t();
    const dialog = el("dialog", { class: wide ? "rfp-dialog rfp-wide" : "rfp-dialog", "aria-label": title }, [
      el("div", { class: "rfp-head" }, [
        el("span", { html: icon, style: "display:flex;color:#f5c542" }),
        el("h3", { text: title }),
        el("button", {
          type: "button",
          class: "game-button game-button-ghost",
          "aria-label": s.close,
          // Reuse wplace's own close icon when it is on screen.
          html: (document.querySelector(".favorite-close svg") || {}).outerHTML || CLOSE_SVG,
          on: { click: () => dialog.close() },
        }),
      ]),
      el("div", { class: "rfp-body" }, body),
      foot ? el("div", { class: "rfp-foot" }, foot) : null,
    ]);
    dialog.addEventListener("close", () => dialog.remove());
    // Keep typing here from reaching the game's keyboard shortcuts.
    for (const type of ["keydown", "keyup", "keypress"]) dialog.addEventListener(type, (e) => e.stopPropagation());
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close(); // backdrop click
    });
    document.body.appendChild(dialog);
    dialog.showModal();
    return dialog;
  }

  function openSettings() {
    const s = t();
    if (settingsDialog) settingsDialog.close();

    const msg = el("p", { class: "rfp-msg" });
    const showResult = (text, canReload) => {
      msg.replaceChildren(el("span", { text }));
      if (canReload) msg.append(el("button", { type: "button", class: BTN_CLASS, text: s.reload, on: { click: () => location.reload() } }));
    };
    const runImport = (text) => {
      try {
        const added = importFromText(text);
        showResult(s.imported(added), added > 0);
        renderStats(stats);
      } catch (e) {
        warn("import failed", e);
        showResult(s.importFailed(s.badFormat), false);
      }
    };

    const modeOption = (value, title, hint) =>
      el("label", { class: "rfp-opt" }, [
        el("input", {
          type: "radio",
          name: "rfp-mode",
          value,
          ...(store.mode === value ? { checked: "" } : {}),
          on: {
            change: () => {
              store.mode = value;
              save();
            },
          },
        }),
        el("span", {}, [el("b", { text: title }), el("small", { text: hint })]),
      ]);

    const stats = el("dl", { class: "rfp-stats" });
    renderStats(stats);

    const textarea = el("textarea", { placeholder: s.pasteHint, spellcheck: "false" });
    const pasteBox = el("div", { class: "rfp-paste" }, [
      textarea,
      el("div", { class: "rfp-row" }, [
        el("button", { type: "button", class: BTN_CLASS, text: s.importBtn, on: { click: () => textarea.value.trim() && runImport(textarea.value) } }),
      ]),
    ]);

    settingsDialog = openModal({
      title: s.settings,
      icon: GEAR_SVG,
      body: [
        updateBanner(),
        el("section", { class: "rfp-sec" }, [
          el("h4", { text: s.newsSection }),
          el("button", {
            type: "button",
            class: "rfp-news",
            on: { click: openChangelog },
          }, [
            el("span", { html: STAR_SVG, style: "display:flex;color:#f5c542" }),
            el("span", {}, [el("b", { text: s.seeWhatsNew(VERSION) }), el("small", { text: s.seeWhatsNewHint })]),
          ]),
        ]),
        el("section", { class: "rfp-sec" }, [
          el("h4", { text: s.saveMode }),
          modeOption("auto", s.modeAuto, s.modeAutoHint),
          modeOption("local", s.modeLocal, s.modeLocalHint),
        ]),
        el("section", { class: "rfp-sec" }, [el("h4", { text: s.storage }), stats]),
        el("section", { class: "rfp-sec" }, [
          el("h4", { text: s.backup }),
          el("div", { class: "rfp-row" }, [
            el("button", { type: "button", class: BTN_CLASS, text: s.export, on: { click: exportAll } }),
            el("button", {
              type: "button",
              class: BTN_CLASS,
              text: s.importFile,
              on: {
                click: async () => {
                  const text = await pickFile();
                  if (text) runImport(text);
                },
              },
            }),
            el("button", { type: "button", class: BTN_CLASS, text: s.paste, on: { click: () => pasteBox.classList.toggle("open") } }),
          ]),
          pasteBox,
          msg,
          el("p", { class: "rfp-hint", text: s.backupHint }),
        ]),
      ],
      foot: [
        el("span", { text: `${NAME} v${VERSION}` }),
        el("span", { class: "rfp-links" }, [
          el("a", { href: ISSUES_URL, target: "_blank", rel: "noopener", text: s.issue }),
        ]),
      ],
    });
    settingsDialog.addEventListener("close", () => (settingsDialog = null));
  }

  /* ------------------------------------------------------------------ */
  /* Changelog: fetched on every page load from the repo                 */
  /* ------------------------------------------------------------------ */

  let changelog = null; // [{ version, date, blocks: [{ type: "h"|"li"|"p", text }] }]
  let latestVersion = null;

  function compareVersions(a, b) {
    const pa = String(a).split(".").map(Number);
    const pb = String(b).split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }

  function parseChangelog(md) {
    const entries = [];
    let cur = null;
    for (const raw of md.split(/\r?\n/)) {
      const line = raw.trim();
      const head = /^##\s+\[?v?(\d+(?:\.\d+)*)\]?\s*(?:[-–—]\s*(.+))?$/.exec(line);
      if (head) {
        cur = { version: head[1], date: head[2] || "", blocks: [] };
        entries.push(cur);
      } else if (!cur || !line || line.startsWith("# ")) {
        continue;
      } else if (line.startsWith("### ")) {
        cur.blocks.push({ type: "h", text: line.slice(4) });
      } else if (/^[-*]\s+/.test(line)) {
        cur.blocks.push({ type: "li", text: line.replace(/^[-*]\s+/, "") });
      } else {
        cur.blocks.push({ type: "p", text: line });
      }
    }
    return entries;
  }

  // **bold** and `code` only, built with text nodes: the file comes from the network.
  function inline(text) {
    const frag = document.createDocumentFragment();
    for (const part of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
      if (!part) continue;
      if (part.startsWith("**") && part.endsWith("**")) frag.append(el("b", { text: part.slice(2, -2) }));
      else if (part.startsWith("`") && part.endsWith("`")) frag.append(el("code", { text: part.slice(1, -1) }));
      else frag.append(part);
    }
    return frag;
  }

  // Section kinds, matched on the "### Title" text. Important ones are pulled to the top.
  const SECTION_KINDS = [
    { kind: "important", re: /^(heads[- ]?up|important|warning|notice)$/i },
    { kind: "added", re: /^(added|new)$/i },
    { kind: "changed", re: /^(changed|changes)$/i },
    { kind: "fixed", re: /^(fixed|fixes)$/i },
    { kind: "removed", re: /^(removed)$/i },
  ];
  const LIST_PREVIEW = 4;

  // { version, date, intro: [text], sections: [{ title, kind, items: [{ type, text }] }] }
  function structureEntry(entry) {
    const out = { version: entry.version, date: entry.date, intro: [], sections: [] };
    let cur = null;
    for (const b of entry.blocks) {
      if (b.type === "h") {
        const match = SECTION_KINDS.find((k) => k.re.test(b.text.trim()));
        cur = { title: b.text, kind: match ? match.kind : "other", items: [] };
        out.sections.push(cur);
      } else if (cur) {
        cur.items.push(b);
      } else {
        out.intro.push(b.text);
      }
    }
    return out;
  }

  function renderItems(items, collapse) {
    const s = t();
    const nodes = [];
    let list = null;
    let count = 0;
    const hidden = [];
    for (const b of items) {
      if (b.type !== "li") {
        list = null;
        nodes.push(el("p", {}, [inline(b.text)]));
        continue;
      }
      if (!list) nodes.push((list = el("ul")));
      const li = el("li", {}, [inline(b.text)]);
      if (collapse && ++count > LIST_PREVIEW) {
        li.hidden = true;
        hidden.push(li);
      }
      list.append(li);
    }
    if (hidden.length) {
      const more = el("button", {
        type: "button",
        class: "rfp-more",
        text: s.showMore(hidden.length),
        on: {
          click: () => {
            hidden.forEach((li) => (li.hidden = false));
            more.remove();
          },
        },
      });
      nodes.push(more);
    }
    return nodes;
  }

  function renderEntry(entry, { compact = false } = {}) {
    const s = t();
    const e = structureEntry(entry);
    const important = e.sections.filter((x) => x.kind === "important");
    const rest = e.sections.filter((x) => x.kind !== "important");

    const body = [
      ...important.map((sec) =>
        el("div", { class: "rfp-callout" }, [
          el("div", { class: "rfp-callout-title" }, [el("span", { html: WARN_SVG, style: "display:flex" }), el("span", { text: s.important })]),
          ...renderItems(sec.items, false),
        ]),
      ),
      ...e.intro.map((text) => el("p", { class: "rfp-lead" }, [inline(text)])),
      ...rest.map((sec) =>
        el("div", { class: "rfp-group" }, [
          el("span", { class: `rfp-tag rfp-tag-${sec.kind}`, text: s.sectionLabel[sec.kind] || sec.title }),
          ...renderItems(sec.items, !compact),
        ]),
      ),
    ];

    const heading = el("div", { class: "rfp-ver" }, [
      el("span", { class: "rfp-ver-pill", text: `v${e.version}` }),
      e.date ? el("small", { text: e.date }) : null,
    ]);

    if (compact) {
      return el("details", { class: "rfp-log rfp-old" }, [el("summary", {}, [heading]), ...body]);
    }
    return el("section", { class: "rfp-log" }, [heading, ...body]);
  }

  // Newest first. The installed version and anything newer are open; older ones collapsed.
  function renderEntries(entries) {
    const sorted = [...entries].sort((a, b) => compareVersions(b.version, a.version));
    const anyOpen = sorted.some((e) => compareVersions(e.version, VERSION) >= 0);
    return sorted.map((entry, i) =>
      renderEntry(entry, { compact: anyOpen ? compareVersions(entry.version, VERSION) < 0 : i > 0 }),
    );
  }

  async function fetchChangelog() {
    const res = await nativeFetch.call(W, `${CHANGELOG_URL}?t=${Date.now()}`, toPage({ cache: "no-store", credentials: "omit" }));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    changelog = parseChangelog(await res.text());
    latestVersion = changelog.reduce((max, e) => (!max || compareVersions(e.version, max) > 0 ? e.version : max), null);
    scheduleDecorate(); // refresh the update dot on the gear
    return changelog;
  }

  const updateAvailable = () => latestVersion && compareVersions(latestVersion, VERSION) > 0;

  function updateBanner() {
    if (!updateAvailable()) return null;
    const s = t();
    // Opening the raw .user.js makes Tampermonkey/Violentmonkey show its install/update screen.
    return el("div", { class: "rfp-update" }, [
      el("span", { text: s.updateAvailable(latestVersion) }),
      el("a", {
        class: BTN_CLASS,
        href: INSTALL_URL,
        target: "_blank",
        rel: "noopener",
        text: s.updateNow,
        on: { click: (e) => e.currentTarget.closest("dialog")?.close() },
      }),
    ]);
  }

  function showChangelog(entries, title) {
    const s = t();
    return openModal({
      title,
      icon: STAR_SVG,
      wide: true,
      body: [updateBanner(), ...(entries.length ? renderEntries(entries) : [el("p", { class: "rfp-hint", text: s.changelogEmpty })])],
      foot: [
        el("span", { class: "rfp-links" }, [
          el("span", { text: `${NAME} v${VERSION}` }),
          el("a", { href: REPO_URL + "/blob/main/CHANGELOG.md", target: "_blank", rel: "noopener", text: "GitHub" }),
        ]),
        el("button", {
          type: "button",
          class: "rfp-primary",
          text: s.gotIt,
          on: { click: (e) => e.currentTarget.closest("dialog")?.close() },
        }),
      ],
    });
  }

  async function openChangelog() {
    const s = t();
    // Installed version open on top, older ones collapsed below (a newer published one, if any, comes first).
    const title = s.whatsNew(VERSION);
    try {
      showChangelog(changelog || (await fetchChangelog()), title);
    } catch (e) {
      warn("changelog unavailable", e);
      showChangelog([], title);
    }
  }

  // After an update (or on first run), show the entries the user has not seen yet.
  async function checkChangelog() {
    try {
      await fetchChangelog();
    } catch (e) {
      warn("changelog unavailable", e);
      return; // try again on the next page load
    }
    const s = t();
    const seen = store.lastSeenVersion;

    // 1) Just updated (or first run): what changed up to the installed version.
    if (!seen || compareVersions(VERSION, seen) > 0) {
      const fresh = changelog.filter(
        (e) => compareVersions(e.version, VERSION) <= 0 && (seen ? compareVersions(e.version, seen) > 0 : e.version === VERSION),
      );
      store.lastSeenVersion = VERSION;
      save();
      if (fresh.length) return showChangelog(fresh, s.whatsNew(VERSION));
    }

    // 2) A newer version is published: say what it brings, once per version.
    if (updateAvailable() && store.updatePromptedVersion !== latestVersion) {
      store.updatePromptedVersion = latestVersion;
      save();
      const upcoming = changelog.filter((e) => compareVersions(e.version, VERSION) > 0);
      showChangelog(upcoming, s.updateTitle(latestVersion));
    }
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand !== "function") return;
    GM_registerMenuCommand("Settings", openSettings);
  }

  /* ------------------------------------------------------------------ */
  /* UI hints (best effort, nothing breaks if wplace changes markup)     */
  /* ------------------------------------------------------------------ */

  const SETTINGS_BTN_ATTR = "data-rfp-settings";

  // Gear button next to "Pins" in the favorites dialog header.
  function injectSettingsButton() {
    for (const heading of document.querySelectorAll(".favorite-heading")) {
      const header = heading.closest('[data-slot="dialog-header"]') || heading.parentElement;
      if (!header) continue;
      const existing = header.querySelector(`[${SETTINGS_BTN_ATTR}]`);
      if (existing) {
        // Yellow dot when a newer version is published.
        if (updateAvailable()) existing.setAttribute("data-update", "");
        else existing.removeAttribute("data-update");
        continue;
      }
      const close = header.querySelector(".favorite-close");
      const group = close ? close.parentElement : header.lastElementChild;
      if (!group) continue;
      const label = t().settings;
      const btn = el("button", {
        type: "button",
        class: "game-button game-button-ghost rfp-gear",
        [SETTINGS_BTN_ATTR]: "",
        ...(updateAvailable() ? { "data-update": "" } : {}),
        "aria-label": label,
        "data-tooltip": label,
        html: GEAR_SVG,
        on: { click: openSettings },
      });
      group.insertBefore(btn, close || null);
    }
  }

  const BADGE_ATTR = "data-rfp-badge";
  const BADGE_CSS =
    "margin-left:6px;padding:0 4px;border-radius:4px;font-size:9px;font-weight:700;line-height:14px;" +
    "background:#f5c54233;color:#f5c542;border:1px solid #f5c54266;vertical-align:middle;";
  const COUNTER_ATTR = "data-rfp-counter";
  const COORD_RE = /^-?\d+\.\d{4}, -?\d+\.\d{4}$/;

  function decorate() {
    injectSettingsButton();
    const localKeys = new Set(store.locations.map((l) => coordKey(l.latitude, l.longitude)));

    // Rows: the element whose own text is "lat, lng" (4 decimals) inside the favorites list.
    for (const el of document.querySelectorAll("span, div, p")) {
      if (el.childElementCount > 1) continue;
      const text = el.firstChild && el.firstChild.nodeType === 3 ? el.firstChild.nodeValue.trim() : "";
      if (!COORD_RE.test(text)) continue;
      const isLoc = localKeys.has(text);
      let badge = el.parentElement && el.parentElement.querySelector(`[${BADGE_ATTR}]`);
      if (!isLoc) {
        if (badge) badge.remove();
        continue;
      }
      if (badge) continue;
      badge = document.createElement("span");
      badge.setAttribute(BADGE_ATTR, "");
      badge.textContent = "LOCAL";
      badge.title = t().badgeTitle;
      badge.style.cssText = BADGE_CSS;
      el.insertAdjacentElement("afterend", badge);
    }

    // Counter "n/max" next to the dialog title.
    for (const el of document.querySelectorAll("span, div")) {
      if (el.childElementCount) continue;
      const text = (el.textContent || "").trim();
      if (!/^\d+\/\d+$/.test(text) || server.count === null) continue;
      const [n, max] = text.split("/").map(Number);
      const localCount = store.locations.length;
      if (max !== server.max + localCount + 1 || n !== server.count + localCount) continue;

      // The native "406/506" only reflects the inflated limit; show "1/100 +405 LOCAL" instead.
      el.style.display = "none";
      let hint = el.nextElementSibling;
      if (!hint || !hint.hasAttribute(COUNTER_ATTR)) {
        hint = document.createElement("span");
        hint.setAttribute(COUNTER_ATTR, "");
        hint.style.cssText = "display:inline-flex;align-items:baseline;white-space:nowrap;";
        hint.append(document.createElement("span"), document.createElement("span"));
        hint.firstChild.className = el.className; // same look as the native counter
        hint.lastChild.style.cssText = BADGE_CSS;
        el.insertAdjacentElement("afterend", hint);
      }
      const serverText = `${server.count}/${server.max}`;
      const localText = `+${localCount} LOCAL`;
      if (hint.firstChild.textContent !== serverText) hint.firstChild.textContent = serverText;
      if (hint.lastChild.textContent !== localText) hint.lastChild.textContent = localText;
      hint.lastChild.style.display = localCount ? "" : "none";
      hint.title = t().counterTitle(server.count, server.max, localCount);
    }
  }

  let decorateQueued = false;
  function scheduleDecorate() {
    if (decorateQueued) return;
    decorateQueued = true;
    requestAnimationFrame(() => {
      decorateQueued = false;
      try {
        decorate();
      } catch (e) {
        warn("decorate failed", e);
      }
    });
  }

  function startUi() {
    new MutationObserver(scheduleDecorate).observe(document.body, { childList: true, subtree: true, characterData: true });
    scheduleDecorate();
    ready.then(queueMissingRegions);
    // Let the page settle before possibly opening "What's new".
    ready.then(() => setTimeout(checkChangelog, 2000));
  }

  registerMenu();
  if (document.body) startUi();
  else document.addEventListener("DOMContentLoaded", startUi, { once: true });
})();
