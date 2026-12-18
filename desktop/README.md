# StreamHub for the desktop

The Mac app. One window, and in it the StreamHub web client — the same pages
the server sends a browser. There is no second interface here to keep in step
with the first: a change to `frontend/` reaches the desktop app the moment the
server is deployed, with no release of this shell.

It is built with [Tauri](https://tauri.app) (Rust, and the system's own web
view), so the same project can produce Windows and Linux builds later. Only
macOS is built and tried so far.

## What the shell adds to a browser tab

- **A window with no title bar.** The page runs to the top edge and the three
  window buttons sit in its corner. The page makes room for them and makes its
  bars draggable: `frontend/src/desktop.js`, switched on by `StreamHubDesktop/`
  in the user agent.
- **Sign-in by QR code**, which is the web client's own: on a wide window the
  sign-in page shows the code beside the form.
- **Downloads** go to the Downloads folder, never over an existing file, and
  are shown in Finder when they finish.
- **Links that leave StreamHub open in the browser.** The window itself goes
  nowhere but the server — the page in it is allowed to ask the shell for
  things, so no other page may ever be in it.
- **It replaces itself** when a newer shell is published. See below.

The first thing in the window is `dist/index.html`, bundled: it is what shows
while the server is being reached, and what says so when it cannot be.

## Building

On a Mac with Rust (`rustup`, with both Apple targets) and the Xcode command
line tools:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
./build-mac.sh        # → target/mac/StreamHub-Mac-<version>.zip
cargo test            # version ordering, signature checks, navigation rules
```

The server address is fixed at build time, as in every other client. The
default is the real deployment; `STREAMHUB_DESKTOP_URL=http://127.0.0.1:8080`
points a build at a server on the build machine. Anything else must be https.

The app is ad-hoc signed. It runs, but a Mac it was *downloaded* to will
refuse to open it until the quarantine mark is removed:

```sh
xattr -dr com.apple.quarantine /Applications/StreamHub.app
```

or once through System Settings → Privacy & Security → Open Anyway. Signing
it properly needs a paid Apple developer account.

## Updates

The app asks `GET /api/v1/updates/desktop/mac` twenty seconds after launch and
every six hours. `204` means nothing is on offer. Otherwise:

```json
{ "version": "0.9.1", "size": 4733952, "sha256": "…", "signature": "…" }
```

A newer version is downloaded from `…/desktop/mac/<sha256>.zip` on the same
server — the manifest carries no address — and accepted only if its length and
SHA-256 match **and** the signature verifies against `update-key.pub`, which
is compiled into the app. The signature covers
`streamhub-desktop:<platform>:<version>:<size>:<sha256>`, so it cannot be
reused for another platform or to walk an installation back. The server
cannot forge an update; it can only fail to offer one.

A verified build is unpacked and then waits. The page shows "restart to
update", and only that button swaps the app and relaunches it — never in the
middle of a film.

It cannot update a copy that macOS is running from a read-only location, which
is what happens to an app opened straight from Downloads. It says to move it
to Applications.

### Publishing one

```sh
# 1. bump `version` in Cargo.toml, then on the Mac:
./build-mac.sh
# 2. on the release machine, which holds the private key:
node desktop/stage-update.mjs mac StreamHub-Mac-0.9.1.zip --key /path/to/streamhub-desktop-update.key
# 3. deploy the desktop-releases/ directory it wrote next to the server
```

`desktop-releases/` is git-ignored and mounted read-only by compose, like
`tv-releases/`. The staging script refuses a key that is not the one in
`update-key.pub` and a version that is not newer than the staged one.

**The private key is not in this repository and must not be.** If it is lost,
no installed app will accept another update and everyone reinstalls by hand;
if it leaks, whoever has it and the server can install anything. Back it up
somewhere that is not the server.

`STREAMHUB_DESKTOP_AUTOINSTALL=1` in the app's environment applies a verified
update without waiting to be asked. It exists so the whole path can be
exercised on a machine nobody is sitting at.
