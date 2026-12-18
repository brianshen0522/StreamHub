// Run on the signing machine. Outputs a directory to deploy, never uploads.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseMetadata, sha256 } from "../server/src/tv-updates.js";

const build = fileURLToPath(new URL("./tv/build/outputs/apk/release/", import.meta.url));
const dest = fileURLToPath(new URL("../tv-releases/", import.meta.url));
const output = JSON.parse(await readFile(resolve(build, "output-metadata.json"), "utf8"));
if (output.applicationId !== "com.streamhub.tv" || output.variantName !== "release" || output.elements.length !== 1) {
  throw new Error("Expected one universal StreamHub TV release APK");
}
const item = output.elements[0];
const apk = resolve(build, basename(item.outputFile));
// A self-consistent signature is not the same as the right key: Android
// refuses an update signed with another one, and every television would
// download the whole file before finding that out.
function signer(file) {
  const out = execFileSync(process.env.APKSIGNER || "apksigner", ["verify", "--print-certs", file], { encoding: "utf8" });
  const digest = /Signer #1 certificate SHA-256 digest: ([a-f0-9]{64})/.exec(out)?.[1];
  if (!digest) throw new Error("apksigner printed no signing certificate for " + file);
  return digest;
}
const certificate = signer(apk);
console.log("Signing certificate SHA-256:", certificate);
const release = releaseMetadata({
  versionCode: item.versionCode,
  versionName: item.versionName,
  size: (await stat(apk)).size,
  sha256: await sha256(apk),
});
await mkdir(dest, { recursive: true });
const latest = resolve(dest, "latest.json");
const previous = await readFile(latest, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
});
const before = previous ? JSON.parse(previous) : null;
if (before && before.versionCode >= release.versionCode) {
  throw new Error("Increase versionCode before staging another release");
}
const superseded = before && before.sha256 !== release.sha256 ? resolve(dest, basename(before.sha256) + ".apk") : null;
if (superseded && await stat(superseded).catch(() => null) && signer(superseded) !== certificate) {
  throw new Error("This build is signed with a different key than the release it replaces");
}
const target = resolve(dest, release.sha256 + ".apk");
await copyFile(apk, target + ".tmp");
await rename(target + ".tmp", target);
await writeFile(latest + ".tmp", JSON.stringify(release) + "\n");
await rename(latest + ".tmp", latest);
// Only one APK is ever served, so the previous one is dead weight here.
if (superseded) await rm(superseded, { force: true });
console.log("Staged:", target, latest);
