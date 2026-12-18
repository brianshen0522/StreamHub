import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { sha256 } from "../src/tv-updates.js";
import { desktopReleaseMetadata, desktopSignedMessage, registerDesktopUpdates } from "../src/desktop-updates.js";

test("a desktop release is offered only when complete, and only for its platform", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "desktop-update-"));
  await mkdir(join(folder, "mac"));
  const app = express();
  const refresh = registerDesktopUpdates(app, folder);
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    server.close();
    await rm(folder, { recursive: true, force: true });
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/updates/desktop`;

  await refresh();
  assert.equal((await fetch(`${base}/mac`)).status, 204);

  const file = join(folder, "mac", "build.zip");
  await writeFile(file, "test");
  const hash = await sha256(file);
  const { privateKey } = generateKeyPairSync("ed25519");
  const unsigned = { version: "0.9.1", size: 4, sha256: hash };
  const signature = sign(null, Buffer.from(desktopSignedMessage("mac", unsigned)), privateKey).toString("base64");
  const release = { ...unsigned, signature };

  assert.throws(() => desktopReleaseMetadata({ ...release, sha256: "../other" }));
  assert.throws(() => desktopReleaseMetadata({ ...release, version: "1.0.0-beta" }));
  assert.throws(() => desktopReleaseMetadata({ ...release, signature: "" }));
  assert.throws(() => desktopReleaseMetadata(unsigned));

  // The manifest alone, with no archive beside it, offers nothing.
  await writeFile(join(folder, "mac", "latest.json"), JSON.stringify(release));
  await refresh();
  assert.equal((await fetch(`${base}/mac`)).status, 204);

  // Nor does an archive whose bytes are not the ones the manifest names.
  const artifact = join(folder, "mac", hash + ".zip");
  await writeFile(artifact, "bad!");
  await refresh();
  assert.equal((await fetch(`${base}/mac`)).status, 204);

  await writeFile(artifact, "test");
  await refresh();
  const offered = await fetch(`${base}/mac`);
  assert.equal(offered.status, 200);
  assert.deepEqual(await offered.json(), release);
  assert.equal(await (await fetch(`${base}/mac/${hash}.zip`)).text(), "test");

  // Another platform has nothing, and a platform is not a path.
  assert.equal((await fetch(`${base}/windows`)).status, 204);
  assert.equal((await fetch(`${base}/mac/${"0".repeat(64)}.zip`)).status, 404);
  assert.equal((await fetch(`${base}/..%2Fmac`)).status, 204);

  // Withdrawn: the offer goes with the manifest.
  await rm(join(folder, "mac", "latest.json"));
  await refresh();
  assert.equal((await fetch(`${base}/mac`)).status, 204);
  assert.equal((await fetch(`${base}/mac/${hash}.zip`)).status, 404);
});
