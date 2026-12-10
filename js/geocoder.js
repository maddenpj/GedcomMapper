import { buildPlaceCandidates, normalizePlaceKey } from './place-normalizer.js';

const DB_NAME = 'gedcom-atlas-geocache';
const STORE_NAME = 'places';
const LS_FALLBACK_KEY = 'gedcom_atlas_geocache_v1';

class GeoCacheStore {
  constructor() {
    this.memory = new Map();
    this.db = null;
    this.readyPromise = this.init();
  }

  async init() {
    if (typeof indexedDB === 'undefined') {
      this.loadFromLocalStorage();
      return;
    }
    try {
      this.db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await this.loadAllFromIDB();
    } catch {
      this.db = null;
      this.loadFromLocalStorage();
    }
  }

  loadFromLocalStorage() {
    try {
      const raw = localStorage.getItem(LS_FALLBACK_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      for (const [k, v] of Object.entries(parsed)) {
        this.memory.set(k, v);
      }
    } catch {
      // ignore storage errors
    }
  }

  saveToLocalStorage() {
    try {
      const obj = Object.fromEntries(this.memory.entries());
      localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(obj));
    } catch {
      // ignore quota errors
    }
  }

  async loadAllFromIDB() {
    if (!this.db) return;
    await new Promise((resolve) => {
      const tx = this.db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        for (const item of req.result || []) {
          this.memory.set(item.key, item);
        }
        resolve();
      };
      req.onerror = () => resolve();
    });
  }

  get(key) {
    return this.memory.get(key) || null;
  }

  async set(key, value) {
    const entry = { key, ...value, updatedAt: Date.now() };
    this.memory.set(key, entry);
    if (this.db) {
      await new Promise((resolve) => {
        try {
          const tx = this.db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(entry);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    } else {
      this.saveToLocalStorage();
    }
  }

  async clearFailed() {
    const toDelete = [];
    for (const [k, v] of this.memory.entries()) {
      if (v.failed) toDelete.push(k);
    }
    for (const k of toDelete) this.memory.delete(k);
    if (this.db && toDelete.length > 0) {
      await new Promise((resolve) => {
        try {
          const tx = this.db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          for (const k of toDelete) store.delete(k);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    } else if (!this.db) {
      this.saveToLocalStorage();
    }
  }

  async clearAll() {
    this.memory.clear();
    if (this.db) {
      await new Promise((resolve) => {
        try {
          const tx = this.db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    } else {
      try {
        localStorage.removeItem(LS_FALLBACK_KEY);
      } catch {
        // ignore
      }
    }
  }

  exportJSON() {
    const out = {};
    for (const [k, v] of this.memory.entries()) {
      if (!v.failed && Number.isFinite(v.lat) && Number.isFinite(v.lng)) {
        out[k] = { lat: v.lat, lng: v.lng, displayName: v.displayName || k, provider: v.provider || 'cache' };
      }
    }
    return JSON.stringify(out, null, 2);
  }

  async importJSON(jsonText) {
    const data = JSON.parse(jsonText);
    let count = 0;
    for (const [k, v] of Object.entries(data)) {
      if (v && Number.isFinite(v.lat) && Number.isFinite(v.lng)) {
        await this.set(k.toLowerCase(), {
          lat: v.lat,
          lng: v.lng,
          displayName: v.displayName || k,
          provider: v.provider || 'imported',
          failed: false,
        });
        count++;
      }
    }
    return count;
  }

  size() {
    let n = 0;
    for (const v of this.memory.values()) {
      if (!v.failed) n++;
    }
    return n;
  }
}

export const geoCache = new GeoCacheStore();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeoutSignal(parentSignal, ms = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Timeout')), ms);
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function queryPhoton(query, signal) {
  const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=1&lang=en`;
  const { signal: reqSignal, cleanup } = withTimeoutSignal(signal, 6500);
  try {
    const resp = await fetch(url, { signal: reqSignal });
    if (!resp.ok) {
      const err = new Error(`Photon HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    const data = await resp.json();
    const feat = data?.features?.[0];
    if (!feat?.geometry?.coordinates) return null;
    const [lng, lat] = feat.geometry.coordinates;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const props = feat.properties || {};
    const label = [props.name, props.city, props.state, props.country].filter(Boolean).join(', ');
    return { lat, lng, displayName: label || query, provider: 'photon' };
  } finally {
    cleanup();
  }
}

async function queryNominatim(query, signal) {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`;
  const { signal: reqSignal, cleanup } = withTimeoutSignal(signal, 6500);
  try {
    const resp = await fetch(url, {
      signal: reqSignal,
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) {
      const err = new Error(`Nominatim HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    const data = await resp.json();
    const first = Array.isArray(data) ? data[0] : null;
    if (!first) return null;
    const lat = parseFloat(first.lat);
    const lng = parseFloat(first.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { lat, lng, displayName: first.display_name || query, provider: 'nominatim' };
  } finally {
    cleanup();
  }
}

/**
 * Resolve as many events as possible immediately using:
 * 1) Event's own embedded GEDCOM MAP LATI/LONG
 * 2) Exact or normalized PLAC match against any MAP tag in the GEDCOM file
 * 3) Persistent IndexedDB/localStorage cache
 *
 * Returns { resolvedCount, unresolvedGroups, nonPlaceCount }
 */
export async function resolveEventsLocally(parsed) {
  await geoCache.readyPromise;

  const { events, embeddedPlaceCoords } = parsed;

  // Build normalized lookup for embedded MAP coordinates
  const embeddedByNorm = new Map();
  for (const [rawPlac, coords] of embeddedPlaceCoords.entries()) {
    const key = normalizePlaceKey(rawPlac);
    if (key && !embeddedByNorm.has(key)) {
      embeddedByNorm.set(key, { ...coords, place: rawPlac });
    }
  }

  const unresolvedMap = new Map(); // normKey -> { key, rawSamples: Set, candidates: [], events: [] }
  let resolvedCount = 0;
  let nonPlaceCount = 0;

  for (const evt of events) {
    // 1) Own embedded MAP
    if (evt.embeddedLat !== null && evt.embeddedLng !== null) {
      evt.lat = evt.embeddedLat;
      evt.lng = evt.embeddedLng;
      evt.coordSource = 'gedcom-map';
      evt.resolvedLabel = evt.place;
      resolvedCount++;
      continue;
    }

    if (!evt.place) {
      nonPlaceCount++;
      continue;
    }

    // 2) Exact PLAC match in file's embedded MAP coords
    const exactEmbedded = embeddedPlaceCoords.get(evt.place);
    if (exactEmbedded) {
      evt.lat = exactEmbedded.lat;
      evt.lng = exactEmbedded.lng;
      evt.coordSource = 'gedcom-map';
      evt.resolvedLabel = evt.place;
      resolvedCount++;
      continue;
    }

    const { nonPlace, cleaned, candidates } = buildPlaceCandidates(evt.place);
    if (nonPlace || candidates.length === 0) {
      evt.coordSource = 'non-place';
      nonPlaceCount++;
      continue;
    }

    const normKey = normalizePlaceKey(evt.place);

    // 2b) Normalized or hierarchical candidate match in file's embedded MAP coords
    let embeddedMatch = embeddedByNorm.get(normKey);
    let isFallback = false;
    if (!embeddedMatch) {
      for (let i = 0; i < candidates.length; i++) {
        const candKey = candidates[i].toLowerCase();
        if (embeddedByNorm.has(candKey)) {
          embeddedMatch = embeddedByNorm.get(candKey);
          isFallback = i > 0;
          break;
        }
      }
    }
    if (embeddedMatch) {
      evt.lat = embeddedMatch.lat;
      evt.lng = embeddedMatch.lng;
      evt.coordSource = isFallback ? 'gedcom-map-approx' : 'gedcom-map';
      evt.resolvedLabel = embeddedMatch.place;
      resolvedCount++;
      continue;
    }

    // 3) Persistent browser cache (normKey or candidate keys)
    let cached = geoCache.get(normKey);
    if (!cached) {
      for (const cand of candidates) {
        const c = geoCache.get(cand.toLowerCase());
        if (c && !c.failed) {
          cached = c;
          break;
        }
      }
    }
    if (cached && !cached.failed && Number.isFinite(cached.lat) && Number.isFinite(cached.lng)) {
      evt.lat = cached.lat;
      evt.lng = cached.lng;
      evt.coordSource = cached.provider || 'cache';
      evt.resolvedLabel = cached.displayName || cleaned;
      resolvedCount++;
      continue;
    }

    // Still unresolved -> group by normKey for online geocoding
    let group = unresolvedMap.get(normKey);
    if (!group) {
      group = {
        key: normKey,
        displayQuery: cleaned,
        rawPlaces: new Set(),
        candidates,
        events: [],
        previouslyFailed: Boolean(cached && cached.failed),
      };
      unresolvedMap.set(normKey, group);
    }
    group.rawPlaces.add(evt.place);
    group.events.push(evt);
  }

  // Sort unresolved places by descending number of affected events
  const unresolvedGroups = Array.from(unresolvedMap.values()).sort(
    (a, b) => b.events.length - a.events.length
  );

  return { resolvedCount, unresolvedGroups, nonPlaceCount };
}

/**
 * Geocode a single place group by stepping through its candidates using Photon + Nominatim fallback.
 */
async function geocodeCandidates(candidates, signal) {
  let nominatimLastCall = 0;

  for (let i = 0; i < candidates.length; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const q = candidates[i];
    const isApprox = i > 0;

    // Try Photon first (fast OSM geocoder)
    try {
      const pRes = await queryPhoton(q, signal);
      if (pRes) {
        return { ...pRes, approx: isApprox, matchedQuery: q };
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      // fall through to Nominatim
    }

    // Polite rate limit for Nominatim (1.05s)
    const waitMs = Math.max(0, 1050 - (Date.now() - nominatimLastCall));
    if (waitMs > 0) await sleep(waitMs);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    try {
      nominatimLastCall = Date.now();
      const nRes = await queryNominatim(q, signal);
      if (nRes) {
        return { ...nRes, approx: isApprox, matchedQuery: q };
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (err.status === 429) {
        await sleep(2500);
      }
    }

    await sleep(250);
  }

  return null;
}

/**
 * Controller for background batch geocoding with pause/resume & live updates.
 */
export class GeocodeRunner {
  constructor() {
    this.abortController = null;
    this.running = false;
  }

  stop() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.running = false;
  }

  async run(groups, { onBatchResolved, onProgress, onDone, retryFailed = false } = {}) {
    this.stop();
    const queue = groups.filter((g) => (retryFailed ? true : !g.previouslyFailed));
    if (queue.length === 0) {
      onDone?.({ processed: 0, succeeded: 0, failed: 0, aborted: false });
      return;
    }

    this.abortController = new AbortController();
    const { signal } = this.abortController;
    this.running = true;

    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    let aborted = false;

    for (const group of queue) {
      if (signal.aborted) {
        aborted = true;
        break;
      }

      onProgress?.({
        processed,
        total: queue.length,
        succeeded,
        failed,
        currentPlace: group.displayQuery,
        currentEventCount: group.events.length,
      });

      try {
        const result = await geocodeCandidates(group.candidates, signal);
        processed++;
        if (result) {
          succeeded++;
          const sourceTag = result.approx ? `${result.provider}-approx` : result.provider;
          await geoCache.set(group.key, {
            lat: result.lat,
            lng: result.lng,
            displayName: result.displayName,
            provider: sourceTag,
            failed: false,
          });
          for (const evt of group.events) {
            evt.lat = result.lat;
            evt.lng = result.lng;
            evt.coordSource = sourceTag;
            evt.resolvedLabel = result.displayName;
          }
          group.previouslyFailed = false;
          onBatchResolved?.(group);
        } else {
          failed++;
          group.previouslyFailed = true;
          await geoCache.set(group.key, { failed: true, displayName: group.displayQuery });
        }
      } catch (err) {
        if (err.name === 'AbortError') {
          aborted = true;
          break;
        }
        processed++;
        failed++;
      }

      await sleep(320);
    }

    this.running = false;
    this.abortController = null;
    onProgress?.({
      processed,
      total: queue.length,
      succeeded,
      failed,
      currentPlace: '',
      currentEventCount: 0,
    });
    onDone?.({ processed, succeeded, failed, aborted });
  }

  async geocodeSingle(group, customQuery) {
    const controller = new AbortController();
    const candidates = customQuery ? [customQuery, ...group.candidates] : group.candidates;
    const result = await geocodeCandidates(candidates, controller.signal);
    if (result) {
      const sourceTag = customQuery ? 'manual' : result.approx ? `${result.provider}-approx` : result.provider;
      await geoCache.set(group.key, {
        lat: result.lat,
        lng: result.lng,
        displayName: result.displayName,
        provider: sourceTag,
        failed: false,
      });
      for (const evt of group.events) {
        evt.lat = result.lat;
        evt.lng = result.lng;
        evt.coordSource = sourceTag;
        evt.resolvedLabel = result.displayName;
      }
      group.previouslyFailed = false;
      return result;
    }
    return null;
  }
}
