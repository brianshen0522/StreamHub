// Signs a built desktop release and lays it out for the server to offer.
// Run on the release machine. Writes a directory to deploy; uploads nothing.
//
//   node desktop/stage-update.mjs mac <StreamHub-Mac-x.y.z.zip> [--key <private key .pem>]
//   node desktop/stage-update.mjs --self-test     (rewrites desktop/test-fixtures)
//
// The private key is the one whose public half is desktop/update-key.pub and
// is compiled into every app. It lives outside the repository. Lose it and no
// installed app will accept another update: everyone reinstalls by hand.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../server/src/tv-updates.js";
import { DESKTOP_PLATFORMS, desktopReleaseMetadata, desktopSignedMessage } from "../server/src/desktop-updates.js";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const rawPublicKey = (key) => createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

function signRelease(platform, release, privateKey) {
  const signature = sign(null, Buffer.from(desktopSignedMessage(platform, release)), privateKey).toString("base64");
  return desktopReleaseMetadata({ ...release, signature });
}

if (process.argv[2] === "--self-test") {
  // A throwaway key and a release signed with it, for the app's own tests:
  // they prove the Rust verifier reads what this script writes.
  const { privateKey } = generateKeyPairSync("ed25519");
  const release = signRelease("mac", { version: "1.2.3", size: 12345, sha256: "ab".repeat(32) }, privateKey);
  await mkdir(here("./test-fixtures/"), { recursive: true });
  await writeFile(here("./test-fixtures/key.pub"), rawPublicKey(privateKey) + "\n");
  await writeFile(here("./test-fixtures/latest.json"), JSON.stringify(release) + "\n");
  console.log("Wrote desktop/test-fixtures");
  process.exit(0);
}

const [platform, archive] = process.argv.slice(2);
const keyFlag = process.argv.indexOf("--key");
const keyPath = keyFlag > 0 ? process.argv[keyFlag + 1] : process.env.STREAMHUB_DESKTOP_UPDATE_KEY;
if (!DESKTOP_PLATFORMS.includes(platform) || !archive || !keyPath) {
  console.error("usage: stage-update.mjs <" + DESKTOP_PLATFORMS.join("|") + "> <archive.zip> --key <private-key.pem>");
  process.exit(2);
}

const privateKey = createPrivateKey(await readFile(keyPath));
const expected = (await readFile(here("./update-key.pub"), "utf8")).trim();
if (rawPublicKey(privateKey) !== expected) {
  // Signed with the wrong key, every app would download the whole build and
  // then refuse it, on every check, for ever.
  throw new Error("This is not the key whose public half is desktop/update-key.pub");
}

const version = /-(\d+(?:\.\d+){1,3})\.zip$/.exec(basename(archive))?.[1];
if (!version) throw new Error("Name the archive like StreamHub-Mac-1.2.3.zip so the version is not typed twice");
const release = signRelease(platform, {
  version,
  size: (await stat(archive)).size,
  sha256: await sha256(archive),
}, privateKey);

const dest = resolve(here("../desktop-releases/"), platform);
await mkdir(dest, { recursive: true });
const latest = resolve(dest, "latest.json");
const before = JSON.parse(await readFile(latest, "utf8").catch(() => "null"));
const number = (text) => text.split(".").map(Number);
const newer = (a, b) => {
  const [x, y] = [number(a), number(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
};
if (before && !newer(release.version, before.version)) {
  throw new Error(`Version ${release.version} is not newer than the staged ${before.version}`);
}
const target = resolve(dest, release.sha256 + ".zip");
await copyFile(archive, target + ".tmp");
await rename(target + ".tmp", target);
await writeFile(latest + ".tmp", JSON.stringify(release) + "\n");
await rename(latest + ".tmp", latest);
if (before && before.sha256 !== release.sha256) await rm(resolve(dest, basename(before.sha256) + ".zip"), { force: true });
console.log("Staged:", target, latest);
