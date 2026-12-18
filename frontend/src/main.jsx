import React from "react";
import ReactDOM from "react-dom/client";
import RootApp from "./RootApp.jsx";
import { registerPwa } from "./pwa.js";
import { installDesktopChrome } from "./desktop.js";
import "./styles.css";

// Safari in a browser tab ignores `user-scalable=no` on purpose, but it does
// still fire its proprietary gesture events for a pinch, and cancelling the
// first one blocks the zoom. Passive must be off or preventDefault is a no-op.
// Harmless everywhere else: no other engine fires these.
document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });

// Inside the desktop shell the page is also the window's title bar. Before the
// first render, so nothing lays out once without the inset. No-op in a browser.
installDesktopChrome();

// Installs the service worker that lets the app open without a network. No-op
// in dev and in engines without one.
registerPwa();

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <RootApp />
  </React.StrictMode>,
);
