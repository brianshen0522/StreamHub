/**
 * Downloads an HLS stream to a single file with ad segments removed — and
 * survives being stopped.
 *
 * Every decrypted segment is put into IndexedDB as it arrives, and a record
 * beside them says how far the download got. Cancelling, closing the tab, even
 * the browser crashing all leave the same thing behind: a record that resumes
 * from the next segment. Starting the same episode-and-source again continues
 * it — cancelling at 80% no longer costs the 80%.
 *
 * That is also why the file appears at the end rather than streaming to disk
 * as it downloads (which is what this file used to do, on browsers with the
 * File System Access API): a file handle cannot be reopened after a reload
 * without prompting, but IndexedDB can. The file is assembled into one Blob —
 * disk-backed, not memory — and saved when the last segment lands.
 *
 * The playlist is run through the same stripAds() filter the player uses, so
 * the saved file matches what was watched.
 *
 * What is saved is an .mp4: the stored MPEG-TS segments are remuxed (remux.js
 * — H.264 and AAC copied as they are, nothing re-encoded) into an ordinary
 * MP4 with one continuous timeline, which QuickTime, Windows, phones and VLC
 * all open and seek in. The segments are read back and remuxed one at a time,
 * and the output is handed to the Blob a few megabytes at a time, so neither
 * the input nor the output is ever in memory whole. remux.js and the two
 * libraries behind it are fetched only at this point, with import().
 *
 * A download is never lost to that step. Anything the remux refuses or trips
 * over — HEVC, audio that is not AAC, a segment that is not a transport
 * stream, the chunk failing to load — and the segments are concatenated as
 * raw MPEG-TS into a .ts instead, exactly as this file always did; that plays
 * in VLC / mpv / IINA.
 */

import { stripAds } from "./adfilter.js";
import { getAccessToken, refreshSession } from "./api.js";

const DB_NAME = "streamhub-downloads";
const DB_VERSION = 1;

// ── IndexedDB plumbing ──────────────────────────────────────────────────────

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("records")) {
        db.createObjectStore("records", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("chunks")) {
        db.createObjectStore("chunks", { keyPath: ["id", "index"] });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // Safari closes idle IndexedDB connections on its own; holding on to a
      // dead one made the next download's very first read blow up. Forgetting
      // the cache here means the next caller simply opens a fresh connection.
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { try { db.close(); } catch { /* closing */ } dbPromise = null; };
      prune(db).catch(() => {});
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  });
  return dbPromise;
}

/**
 * Runs one operation against the database, retrying once through a fresh
 * connection. The close handler above covers Safari announcing the idle
 * close; this covers it not bothering to — the first touch of a silently
 * dead connection throws InvalidStateError (or fails with a null error,
 * which is how "The operation cannot be completed" reached the screen), and
 * the retry reopens and succeeds.
 */
async function idb(run) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const db = await openDb();
    try {
      return await run(db);
    } catch (error) {
      if (attempt === 0 && (error == null || error?.name === "InvalidStateError")) {
        dbPromise = null;
        continue;
      }
      throw error ?? new Error("IndexedDB request failed");
    }
  }
  throw new Error("IndexedDB request failed");
}

/**
 * Partials someone walked away from are dropped after two weeks. Without this
 * every abandoned download holds its megabytes forever; with it, anything
 * genuinely being resumed has long since been touched again.
 */
const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

async function prune(db) {
  const records = await new Promise((resolve, reject) => {
    const request = db.transaction("records").objectStore("records").getAll();
    request.onsuccess = () => resolve(request.result ?? []);
    request.onerror = () => reject(request.error);
  });
  for (const record of records) {
    if (Date.now() - (record.createdAt || 0) > STALE_AFTER_MS) {
      await tx(db, "chunks", "readwrite", (store) => {
        for (let index = 0; index < record.segments.length; index += 1) store.delete([record.id, index]);
      });
      await tx(db, "records", "readwrite", (store) => store.delete(record.id));
    }
  }
}

function tx(db, store, mode, run) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const result = run(transaction.objectStore(store));
    transaction.oncomplete = () => resolve(result?.result ?? result);
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function readRecord(id) {
  return idb((db) => new Promise((resolve, reject) => {
    const request = db.transaction("records").objectStore("records").get(id);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  }));
}

function writeRecord(record) {
  return idb((db) => tx(db, "records", "readwrite", (store) => store.put(record)));
}

/**
 * Chunks are stored as raw bytes, never as Blobs: Safari's IndexedDB rejects
 * Blob writes outright (with an error object so empty it surfaced on screen
 * as "This operation cannot be completed"), and even where they do store,
 * a download URL later stitched from IDB-backed blobs is what WebKit's
 * "WebKitBlobResource error 1" is about. Buffers write everywhere.
 */
function putChunk(id, index, data) {
  return idb((db) => tx(db, "chunks", "readwrite", (store) => store.put({ id, index, data })));
}

function readChunks(id, count) {
  return idb(async (db) => {
    const store = db.transaction("chunks").objectStore("chunks");
    const parts = new Array(count);
    await Promise.all(
      Array.from({ length: count }, (_, index) => new Promise((resolve, reject) => {
        const request = store.get([id, index]);
        request.onsuccess = () => {
          const stored = request.result;
          // Wrapped into a Blob one chunk at a time, so the buffer can be
          // collected as soon as the browser has copied it — the final file
          // never has to sit in memory whole. `blob` is the pre-buffer
          // format, read for compatibility with partials from older builds.
          parts[index] = stored?.data ? new Blob([stored.data]) : stored?.blob ?? null;
          resolve();
        };
        request.onerror = () => reject(request.error);
      })),
    );
    if (parts.some((part) => !part)) throw new Error("A downloaded segment is missing from storage.");
    return parts;
  });
}

/** One stored segment's bytes, for the remux, which takes them one at a time. */
function readChunkBytes(id, index) {
  return idb(async (db) => {
    const stored = await new Promise((resolve, reject) => {
      const request = db.transaction("chunks").objectStore("chunks").get([id, index]);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
    if (stored?.data) return new Uint8Array(stored.data);
    if (stored?.blob) return new Uint8Array(await stored.blob.arrayBuffer());
    throw new Error("A downloaded segment is missing from storage.");
  });
}

function clearDownload(id, segmentCount) {
  return idb(async (db) => {
    await tx(db, "chunks", "readwrite", (store) => {
      for (let index = 0; index < segmentCount; index += 1) store.delete([id, index]);
    });
    await tx(db, "records", "readwrite", (store) => store.delete(id));
  });
}

// ── identity ────────────────────────────────────────────────────────────────

/**
 * One identity per episode-and-source, matching the phone app's rule: asking
 * for the same thing twice continues the first attempt instead of starting a
 * second one beside it.
 */
export async function downloadIdentity({ providerKey, itemUrl, seasonUrl, episodeLabel, sourceLabel }) {
  const seed = [providerKey, itemUrl, seasonUrl || "", episodeLabel || "", sourceLabel || ""].join("|");
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(seed));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

/** What is already on disk for this identity, so the button can say "resume at 82%". */
export async function partialDownload(id) {
  try {
    const record = await readRecord(id);
    if (!record || !record.segments?.length) return null;
    return {
      id,
      percent: Math.round((record.completedSegments / record.segments.length) * 100),
      bytes: record.bytes,
      finished: record.finished,
    };
  } catch {
    return null;
  }
}

export async function discardDownload(id) {
  const record = await readRecord(id);
  if (record) await clearDownload(id, record.segments.length);
}

// ── playlist handling ───────────────────────────────────────────────────────

function resolve(uri, base) {
  try {
    return new URL(uri, base).toString();
  } catch {
    return uri;
  }
}

function parseAttributes(line) {
  const attrs = {};
  const body = line.slice(line.indexOf(":") + 1);
  for (const match of body.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    attrs[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return attrs;
}

function hexToBytes(hex) {
  const clean = hex.replace(/^0x/i, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

/** HLS defaults the IV to the segment's media sequence number. */
function sequenceIv(sequence) {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, sequence >>> 0, false);
  return iv;
}

function parseSegments(text, playlistUrl) {
  const segments = [];
  let sequence = 0;
  let key = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE")) {
      sequence = Number.parseInt(line.split(":")[1], 10) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY")) {
      const attrs = parseAttributes(line);
      key = attrs.METHOD === "NONE" || !attrs.URI
        ? null
        // The IV is stored as hex so the record survives JSON-ish structured
        // cloning without a typed-array surprise.
        : { method: attrs.METHOD, uri: resolve(attrs.URI, playlistUrl), ivHex: attrs.IV ? attrs.IV.replace(/^0x/i, "") : null };
      continue;
    }
    if (line.startsWith("#")) continue;

    segments.push({ url: resolve(line, playlistUrl), key, sequence });
    sequence += 1;
  }
  return segments;
}

/**
 * The best variant a master lists: the tallest RESOLUTION, then the highest
 * BANDWIDTH. A download is kept, so it takes the top of the ladder — the
 * first variant listed is usually the bottom (a VidSrc master opens with
 * 640x266). Falls back to the first URI line for a master with no
 * #EXT-X-STREAM-INF attributes worth reading.
 */
function bestVariant(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let best = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
    if (!uri) continue;
    const attrs = parseAttributes(lines[i]);
    const height = Number(attrs.RESOLUTION?.split("x")[1]) || 0;
    const bandwidth = Number(attrs["AVERAGE-BANDWIDTH"] || attrs.BANDWIDTH) || 0;
    if (!best || height > best.height || (height === best.height && bandwidth > best.bandwidth)) {
      best = { uri, height, bandwidth };
    }
  }
  return best?.uri ?? lines.find((l) => l && !l.startsWith("#")) ?? null;
}

/** Resolves a master playlist down to its best media playlist. */
async function toMediaPlaylist(url, signal) {
  let currentUrl = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const response = await fetch(currentUrl, { signal });
    if (!response.ok) throw new Error(`Playlist request failed (${response.status})`);
    const text = await response.text();
    if (text.includes("#EXTINF")) return { text, url: currentUrl };

    const variant = bestVariant(text);
    if (!variant) throw new Error("No playable variant in playlist.");
    currentUrl = resolve(variant, currentUrl);
  }
  throw new Error("Too many playlist redirects.");
}

async function importKey(bytes) {
  return crypto.subtle.importKey("raw", bytes, { name: "AES-CBC" }, false, ["decrypt"]);
}

export function sanitizeFileName(name) {
  return String(name).replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 120) || "video";
}

// ── tokens inside stored URLs ───────────────────────────────────────────────
//
// A record keeps its segment URLs for as long as the download takes to
// finish, which can be days. Two tokens ride inside them and both expire:
// our own accessToken on every /api/stream URL (4 h), and for a proxied
// VidSrc source the CDN's playback JWT as ?token= inside `target` (~4 h).

/** This origin's /api/ URL with the current access token, else the URL as is. */
function withCurrentToken(raw) {
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return raw;
    if (!url.searchParams.has("accessToken")) return raw;
    url.searchParams.set("accessToken", getAccessToken() || "");
    return url.toString();
  } catch {
    return raw;
  }
}

/** Fetch with the current token; on a 401, renew the session once and retry. */
async function fetchWithToken(raw, signal) {
  let response = await fetch(withCurrentToken(raw), { signal });
  if (response.status === 401 && withCurrentToken(raw) !== raw) {
    await refreshSession().catch(() => {});
    response = await fetch(withCurrentToken(raw), { signal });
  }
  return response;
}

/**
 * What a segment *is*, with every token taken out: the proxy unwrapped to its
 * target, and `token`/`accessToken` dropped. Two playlists whose segments
 * have the same identities, in the same order, are the same encode.
 */
function segmentIdentity(raw) {
  try {
    let url = new URL(raw, window.location.origin);
    if (url.origin === window.location.origin && url.pathname.endsWith("/stream") && url.searchParams.get("target")) {
      url = new URL(url.searchParams.get("target"));
    }
    url.searchParams.delete("token");
    url.searchParams.delete("accessToken");
    return url.toString();
  } catch {
    return raw;
  }
}

/**
 * On resume, re-reads the playlist only to pick up fresh tokens. The stored
 * list stays the authority — "these providers rebuild their playlists" — so
 * the fresh URLs are adopted only when the segment identities match one for
 * one; anything else keeps the record as it was.
 */
async function refreshSegmentTokens(record, url, signal) {
  try {
    const { text, url: mediaUrl } = await toMediaPlaylist(url, signal);
    const fresh = parseSegments(stripAds(text, mediaUrl).text, mediaUrl);
    if (fresh.length !== record.segments.length) return record;
    for (let i = 0; i < fresh.length; i += 1) {
      if (segmentIdentity(fresh[i].url) !== segmentIdentity(record.segments[i].url)) return record;
    }
    return {
      ...record,
      segments: record.segments.map((segment, i) => ({
        ...segment,
        url: fresh[i].url,
        key: segment.key && fresh[i].key ? { ...segment.key, uri: fresh[i].key.uri } : segment.key,
      })),
    };
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    return record;
  }
}

// ── the download itself ─────────────────────────────────────────────────────

function saveBlob(blob, fileName) {
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName;
  // In the document, not floating: some WebKit builds ignore the click of a
  // detached anchor. Revoked only after the browser has had ample time to
  // materialise the file — a minute was not ample for a multi-hundred-MB
  // save, and a revoked URL mid-save is a corrupted download.
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(href), 600_000);
}

/**
 * The stored segments as one MP4. Each 4 MB of output becomes its own Blob
 * straight away, so what is held in memory at any moment is one segment, the
 * muxer's bookkeeping, and the part being filled — not the film.
 */
async function buildMp4(record) {
  const { remuxTsToMp4 } = await import("./remux.js");
  const parts = [];
  async function* segments() {
    for (let index = 0; index < record.segments.length; index += 1) {
      yield await readChunkBytes(record.id, index);
    }
  }
  const { head } = await remuxTsToMp4(segments(), {
    append: (bytes) => { parts.push(new Blob([bytes])); },
  });
  return new Blob([head, ...parts], { type: "video/mp4" });
}

/**
 * The name without its extension. The extension is decided when the file is
 * saved, not when the record is made: records from before the MP4 remux carry
 * ".ts", and a remux that falls back has to be able to say ".ts" again.
 */
function baseFileName(record) {
  return String(record.fileName || "video").replace(/\.(ts|mp4)$/i, "") || "video";
}

/**
 * Assemble what is stored and hand it to the browser as a file: an .mp4, or
 * the raw .ts when the remux cannot be done. Returns the name it was saved as.
 */
async function assembleAndSave(record) {
  const base = baseFileName(record);
  let blob;
  let fileName;
  try {
    blob = await buildMp4(record);
    fileName = `${base}.mp4`;
  } catch (error) {
    // Nothing has been consumed — the segments are still in storage — so the
    // old path can run over them untouched.
    console.warn("[download] MP4 remux failed, saving the transport stream instead:", error);
    const parts = await readChunks(record.id, record.segments.length);
    blob = new Blob(parts, { type: "video/mp2t" });
    fileName = `${base}.ts`;
  }
  saveBlob(blob, fileName);
  return fileName;
}

/**
 * Saves a finished download again — the path for a browser that swallowed the
 * automatic save, called from a real click so nothing can block it. Clears the
 * stored copy afterwards: the file has been delivered.
 */
export async function saveFinishedDownload(id) {
  const record = await readRecord(id);
  if (!record?.finished) return false;
  await assembleAndSave(record);
  await clearDownload(id, record.segments.length);
  return true;
}

/**
 * @param {object}   options
 * @param {string}   options.id           identity from downloadIdentity()
 * @param {string}   options.url          playlist URL (master or media)
 * @param {string}   options.fileName     suggested name, without extension
 * @param {Function} options.onProgress   ({done, total, bytes, phase}) => void
 * @param {AbortSignal} options.signal
 * @returns {Promise<{bytes: number, segments: number, removedSeconds: number, fileName: string}>}
 */
export async function downloadStream({ id, url, fileName, onProgress, signal }) {
  const report = (patch) => onProgress?.(patch);

  let record = await readRecord(id);

  if (!record) {
    report({ phase: "playlist", done: 0, total: 0, bytes: 0 });
    const { text, url: mediaUrl } = await toMediaPlaylist(url, signal);
    const filtered = stripAds(text, mediaUrl);
    const segments = parseSegments(filtered.text, mediaUrl);
    if (!segments.length) throw new Error("Playlist contained no segments.");

    // The segment list is captured once and the record carries it from then
    // on. Resuming re-reads this rather than the network: these providers
    // rebuild their playlists, and a resume stitched from a fresh fetch could
    // append half of a different encode onto this one.
    record = {
      id,
      // The extension here is nominal; assembleAndSave decides the real one.
      fileName: `${sanitizeFileName(fileName)}.mp4`,
      segments,
      completedSegments: 0,
      bytes: 0,
      removedSeconds: filtered.removedSeconds,
      finished: false,
      createdAt: Date.now(),
    };
    await writeRecord(record);
  } else if (!record.finished) {
    // A resume, possibly hours later: swap in fresh tokens if the playlist
    // is still the same encode, or every remaining segment would 401/403.
    report({ phase: "playlist", done: record.completedSegments, total: record.segments.length, bytes: record.bytes });
    const refreshed = await refreshSegmentTokens(record, url, signal);
    if (refreshed !== record) {
      record = refreshed;
      await writeRecord(record);
    }
  }

  // Segments come down a window at a time rather than strictly one after
  // another: each fetch spends most of its life waiting on the CDN's round
  // trip, so six in flight is roughly six times the throughput, and the
  // decrypt of one overlaps the transfer of the next. Chunks are keyed by
  // index so arrival order does not matter to storage; what *resume* needs is
  // the record's contiguous frontier — completedSegments only advances across
  // segments with no gap below them, which keeps the old invariant intact: a
  // resumed download re-fetches at most the few in-flight segments above the
  // frontier, and re-putting a chunk simply overwrites it.
  const CONCURRENCY = 6;

  // Keys cached as promises, so six segments hitting the same key URI at once
  // fetch it once instead of racing six copies.
  const keyPromises = new Map();
  const getKey = (uri) => {
    let promise = keyPromises.get(uri);
    if (!promise) {
      promise = (async () => {
        const keyResponse = await fetchWithToken(uri, signal);
        if (!keyResponse.ok) throw new Error(`Key request failed (${keyResponse.status})`);
        return importKey(new Uint8Array(await keyResponse.arrayBuffer()));
      })();
      keyPromises.set(uri, promise);
    }
    return promise;
  };

  const total = record.segments.length;
  let frontier = record.completedSegments;
  let frontierBytes = record.bytes;
  let reportedBytes = record.bytes;
  let storedCount = frontier;
  let nextIndex = frontier;
  const storedSizes = new Map();
  let lastPersist = 0;

  // The record is written when the frontier moves, throttled: per-segment
  // writes were half the time spent on fast links, and losing the last few
  // hundred milliseconds of bookkeeping only means re-fetching those
  // segments — their chunks are already stored and the re-put overwrites.
  const persist = async (force) => {
    const now = Date.now();
    if (!force && now - lastPersist < 800) return;
    lastPersist = now;
    record = { ...record, completedSegments: frontier, bytes: frontierBytes, finished: frontier === total };
    await writeRecord(record);
  };

  const fetchSegment = async (index) => {
    const segment = record.segments[index];
    const response = await fetchWithToken(segment.url, signal);
    if (!response.ok) throw new Error(`Segment ${index + 1} failed (${response.status})`);
    let data = new Uint8Array(await response.arrayBuffer());

    if (segment.key?.method === "AES-128") {
      const cryptoKey = await getKey(segment.key.uri);
      const iv = segment.key.ivHex ? hexToBytes(segment.key.ivHex) : sequenceIv(segment.sequence);
      data = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, data));
    }

    await putChunk(id, index, data);
    storedSizes.set(index, data.byteLength);
    storedCount += 1;
    reportedBytes += data.byteLength;
    while (storedSizes.has(frontier)) {
      frontierBytes += storedSizes.get(frontier);
      storedSizes.delete(frontier);
      frontier += 1;
    }
    await persist(false);
    report({ phase: "downloading", done: storedCount, total, bytes: reportedBytes });
  };

  let failed = false;
  const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, total - frontier)) }, async () => {
    while (!failed && nextIndex < total) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const index = nextIndex;
      nextIndex += 1;
      try {
        await fetchSegment(index);
      } catch (error) {
        // One bad segment stops the others from starting new work; whatever
        // they already have in flight lands harmlessly in storage.
        failed = true;
        throw error;
      }
    }
  });

  try {
    await Promise.all(workers);
  } catch (error) {
    // Keep what is contiguously ours before leaving — this is what makes a
    // cancel at 80% cost nothing.
    await persist(true).catch(() => {});
    throw error;
  }
  await persist(true);

  report({ phase: "assembling", done: record.completedSegments, total: record.segments.length, bytes: record.bytes });
  const savedAs = await assembleAndSave(record);
  await clearDownload(id, record.segments.length);

  report({ phase: "done", done: record.segments.length, total: record.segments.length, bytes: record.bytes });
  return {
    bytes: record.bytes,
    segments: record.segments.length,
    removedSeconds: record.removedSeconds,
    fileName: savedAs,
  };
}
