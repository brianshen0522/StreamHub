import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./tv-updates.js";

const directory = fileURLToPath(new URL("../../desktop-releases/", import.meta.url));
export const DESKTOP_PLATFORMS = ["mac"];
export const MAX_BUNDLE_BYTES = 300 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 4096;

/**
 * What a desktop release has to be to be offered at all. The signature is
 * carried, not checked: the key that could check it is deliberately not on
 * this machine's side of the arrangement. The app checks it, against a key
 * compiled into the app, which is the whole point — a server that has been
 * taken over can stop offering updates, and cannot forge one.
 */
export function desktopReleaseMetadata({ version, size, sha256: hash, signature }) {
  if (typeof version !== "string" || !/^\d{1,5}(\.\d{1,5}){0,3}$/.test(version) ||
      !Number.isSafeInteger(size) || size <= 0 || size > MAX_BUNDLE_BYTES ||
      typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) ||
      typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
    throw new Error("Invalid desktop release metadata");
  }
  return { version, size, sha256: hash, signature };
}

/** The exact text a release signature covers. The app builds the same one. */
export function desktopSignedMessage(platform, { version, size, sha256: hash }) {
  return `streamhub-desktop:${platform}:${version}:${size}:${hash}`;
}

// One build per platform, in `desktop-releases/<platform>/`: `latest.json`
// and the `<sha256>.zip` it names. Public, like the television's, because a
// signed-out app must still be able to replace itself; the client picks
// nothing but the platform, and that from a fixed list.
export function registerDesktopUpdates(app, dir = directory) {
  const current = new Map();
  const rejected = new Map();
  let checking = false;

  async function refreshPlatform(platform) {
    try {
      const manifest = resolve(dir, platform, "latest.json");
      if ((await stat(manifest)).size > MAX_MANIFEST_BYTES) throw new Error("manifest too large");
      const next = desktopReleaseMetadata(JSON.parse(await readFile(manifest, "utf8")));
      const file = resolve(dir, platform, next.sha256 + ".zip");
      const info = await stat(file);
      if (!info.isFile() || info.size !== next.size) throw new Error("size mismatch");
      const held = current.get(platform);
      if (held && held.release.sha256 === next.sha256 && held.mtimeMs === info.mtimeMs &&
          held.release.version === next.version && held.release.signature === next.signature) return;
      const attempt = `${next.sha256}:${info.size}:${info.mtimeMs}`;
      if (rejected.get(platform) === attempt) throw new Error("checksum mismatch");
      if (await sha256(file) !== next.sha256) {
        // A file still being copied in is not remembered as bad.
        if (Date.now() - info.mtimeMs > 2000) rejected.set(platform, attempt);
        throw new Error("checksum mismatch");
      }
      rejected.delete(platform);
      current.set(platform, { release: next, file, size: info.size, mtimeMs: info.mtimeMs });
    } catch (error) {
      current.delete(platform);
      if (error.code !== "ENOENT") console.warn(`Desktop release (${platform}) unavailable:`, error.message);
    }
  }

  async function refresh() {
    if (checking) return;
    checking = true;
    try {
      for (const platform of DESKTOP_PLATFORMS) await refreshPlatform(platform);
    } finally {
      checking = false;
    }
  }

  app.get("/api/updates/desktop/:platform", (request, response) => {
    response.set("Cache-Control", "no-store");
    const offered = current.get(request.params.platform);
    if (!offered) return response.status(204).end();
    response.json(offered.release);
  });
  app.get("/api/updates/desktop/:platform/:hash.zip", async (request, response) => {
    const offered = current.get(request.params.platform);
    if (!offered || offered.release.sha256 !== request.params.hash) return response.sendStatus(404);
    const info = await stat(offered.file).catch(() => null);
    if (!info || info.size !== offered.size || info.mtimeMs !== offered.mtimeMs) return response.sendStatus(404);
    response.type("application/zip").sendFile(offered.file);
  });
  return refresh;
}
