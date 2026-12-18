import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../../tv-releases/", import.meta.url));
export const MAX_APK_BYTES = 256 * 1024 * 1024;
// The television refuses a longer manifest, so there is no reason to read one.
const MAX_MANIFEST_BYTES = 4096;

export async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export function releaseMetadata({ versionCode, versionName, size, sha256 }) {
  if (!Number.isSafeInteger(versionCode) || versionCode <= 0 || versionCode > 2_100_000_000 ||
      typeof versionName !== "string" || !/^[a-zA-Z0-9.+_-]{1,64}$/.test(versionName) ||
      !Number.isSafeInteger(size) || size <= 0 || size > MAX_APK_BYTES ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("Invalid TV release metadata");
  }
  return { versionCode, versionName, size, sha256 };
}

// The operator atomically replaces latest.json in a read-only mount. Clients
// can fetch the current artifact, never supply paths or publish a release.
export function registerTvUpdates(app, notify, dir = directory) {
  let current = null;
  let checking = false;
  // A release that failed its checksum is not hashed again until the file
  // changes: a corrupt upload would otherwise cost a full read every poll.
  let rejected = null;

  async function refresh() {
    if (checking) return;
    checking = true;
    try {
      const manifest = resolve(dir, "latest.json");
      if ((await stat(manifest)).size > MAX_MANIFEST_BYTES) throw new Error("Invalid TV release manifest size");
      const next = releaseMetadata(JSON.parse(await readFile(manifest, "utf8")));
      const file = resolve(dir, next.sha256 + ".apk");
      const info = await stat(file);
      if (!info.isFile() || info.size !== next.size) throw new Error("Invalid TV APK size");
      if (current?.release.sha256 === next.sha256 && info.mtimeMs === current.mtimeMs &&
          current.release.versionCode === next.versionCode && current.release.versionName === next.versionName) return;
      const attempt = `${next.sha256}:${info.size}:${info.mtimeMs}`;
      if (rejected === attempt) throw new Error("Invalid TV APK checksum");
      if (await sha256(file) !== next.sha256) {
        // A file still being written keeps its timestamp for a few
        // milliseconds at a time, so only a settled one is remembered.
        rejected = Date.now() - info.mtimeMs > 2000 ? attempt : null;
        throw new Error("Invalid TV APK checksum");
      }
      rejected = null;
      current = { release: next, file, size: info.size, mtimeMs: info.mtimeMs };
      notify();
    } catch (error) {
      // A television holding the old offer has to hear that it is gone, or
      // it keeps prompting for a file that now answers 404.
      const withdrawn = current !== null;
      current = null;
      if (withdrawn) notify();
      if (error.code !== "ENOENT") console.warn("TV release unavailable:", error.message);
    } finally {
      checking = false;
    }
  }

  app.get("/api/updates/tv", (_request, response) => {
    response.set("Cache-Control", "no-store");
    if (!current) return response.status(204).end();
    response.json(current.release);
  });
  app.get("/api/updates/tv/:hash.apk", async (request, response) => {
    const offered = current;
    if (!offered || offered.release.sha256 !== request.params.hash) return response.sendStatus(404);
    // The poll runs every 15 s; a file replaced in between must not be
    // streamed under metadata that was verified against different bytes.
    const info = await stat(offered.file).catch(() => null);
    if (!info || info.size !== offered.size || info.mtimeMs !== offered.mtimeMs) return response.sendStatus(404);
    response.type("application/vnd.android.package-archive").sendFile(offered.file);
  });
  return refresh;
}
