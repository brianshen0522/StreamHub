/**
 * What the web app does differently inside the desktop shell (`desktop/`).
 *
 * The shell is a window with no system title bar: the page runs to the top
 * edge, and on a Mac the three window buttons float over its top-left corner.
 * So the page has to do the two things a title bar did — leave room for those
 * buttons, and be something the window can be dragged by — and it should stop
 * behaving like a document: no text selection in the chrome, no rubber-band
 * scroll, no "Reload / Inspect Element" menu on a right click.
 *
 * The shell says who it is in the user agent, because that is known before
 * the first paint; a flag injected by script arrives after the page has
 * already laid itself out once without the inset.
 */

const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
const match = /\bStreamHubDesktop\/(\S+)/.exec(agent);

/** Null in a browser. In the shell: its version and which platform it is on. */
export const desktop = match
  ? { version: match[1], mac: /Macintosh|Mac OS X/.test(agent) }
  : null;

// Where a press may drag the window: the bars, never the things on them.
const DRAG_SURFACES = ".usr-topbar, .usr-brand, .usr-side, .adm-topbar, .adm-brand, .adm-side, .auth-shell, .sh-dragstrip";
const NOT_DRAGGABLE = "a, button, input, select, textarea, label, video, [role='button'], [role='slider'], [contenteditable], .usr-nav, .usr-side-foot, .auth-panel";

function invoke(command, args) {
  const bridge = window.__TAURI_INTERNALS__;
  if (!bridge?.invoke) return Promise.resolve(null);
  return bridge.invoke(command, args).catch(() => null);
}

/** Asks the shell whether a newer build is waiting. Null outside the shell. */
export function desktopUpdateState() {
  return desktop ? invoke("update_state") : Promise.resolve(null);
}

/** Has the shell install the build it has already downloaded, and relaunch. */
export function desktopInstallUpdate() {
  const bridge = desktop && window.__TAURI_INTERNALS__;
  // Not through `invoke` above: a refusal here has words in it — "move the
  // app to Applications first" — and they have to reach the screen.
  return bridge?.invoke ? bridge.invoke("install_update") : Promise.resolve(null);
}

export function installDesktopChrome() {
  if (!desktop) return;
  const root = document.documentElement;
  root.classList.add("sh-desktop");
  if (desktop.mac) root.classList.add("sh-desktop-mac");

  // A strip along the top edge that is always draggable, for the screens that
  // have no bar of their own up there — sign-in, and anything still loading.
  const strip = document.createElement("div");
  strip.className = "sh-dragstrip";
  strip.setAttribute("aria-hidden", "true");
  document.body.appendChild(strip);

  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !target.closest(DRAG_SURFACES) || target.closest(NOT_DRAGGABLE)) return;
    // Twice on a title bar zooms the window; once starts moving it.
    if (event.detail === 2) invoke("plugin:window|internal_toggle_maximize");
    else invoke("plugin:window|start_dragging");
    event.preventDefault();
  });

  // The window buttons disappear in full screen, and so should their room.
  const syncFullscreen = () => {
    const full = window.innerHeight >= window.screen.height && window.innerWidth >= window.screen.width;
    root.classList.toggle("sh-desktop-fullscreen", full);
  };
  window.addEventListener("resize", syncFullscreen);
  syncFullscreen();

  // The web view's own menu offers Reload and Back, which are a browser's
  // words. Text fields keep theirs: cut, copy and paste are expected there.
  document.addEventListener("contextmenu", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, [contenteditable]")) return;
    event.preventDefault();
  });

  // What a desktop app answers to. ⌘F is search, ⌘[ and ⌘] are back and
  // forward — the same keys Finder, Music and the TV app use.
  window.addEventListener("keydown", (event) => {
    const command = desktop.mac ? event.metaKey : event.ctrlKey;
    if (!command || event.altKey) return;
    if (event.key === "[") { event.preventDefault(); window.history.back(); }
    else if (event.key === "]") { event.preventDefault(); window.history.forward(); }
    else if (event.key.toLowerCase() === "f") {
      const field = document.querySelector('.usr-searchbox input[name="q"]');
      if (field) { event.preventDefault(); field.focus(); field.select(); }
    }
  });
}
