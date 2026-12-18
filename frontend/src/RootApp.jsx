import { Suspense, lazy, useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import {
  apiJson,
  clearStoredSession,
  getStoredSession,
  onAuthFailure,
  setStoredSession,
  subscribeToSession,
} from "./api.js";
import { fmt, resolveLanguage, translations } from "./i18n.js";
import {
  applyUpdate,
  clearOfflineLibrary,
  isOnline,
  isUpdateReady,
  subscribeOnline,
  subscribeReconnect,
  subscribeUpdateReady,
} from "./pwa.js";

import { desktop, desktopInstallUpdate, desktopUpdateState } from "./desktop.js";

const AdminPortal = lazy(() => import("./AdminPortal.jsx"));
const UserPortal = lazy(() => import("./UserPortal.jsx"));
const TvSignIn = lazy(() => import("./TvSignIn.jsx"));

/**
 * Keeps the API's own vocabulary off the sign-in screen.
 *
 * Everything else the server says here is already written for a person — wrong
 * credentials, too many attempts, an admin account on a client — and is passed
 * through unchanged. Only the request-schema failure is machine talk, and it
 * only appears when a field is empty, which the form now catches first; this is
 * the belt to that pair of braces.
 */
function readableAuthError(message) {
  if (/^validation failed/i.test(message || "")) {
    return "Enter your username and password.";
  }
  return message;
}

function LoginPage({ onLogin, onSession, title, subtitle, allowTv = false }) {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();

    // Caught here rather than sent: an empty form fails the request body
    // schema, and the server's answer to that is "Validation failed." — which
    // is true, and tells a person nothing about what to do next. It was
    // reaching the sign-in screen verbatim.
    if (!login.trim() || !password) {
      setError("Enter your username and password.");
      return;
    }

    setSubmitting(true);
    setError("");
    try {
      await onLogin(login.trim(), password);
    } catch (submitError) {
      setError(readableAuthError(submitError.message));
    } finally {
      setSubmitting(false);
    }
  }

  // Both ways in, on one screen — with the screen deciding how loudly to
  // offer the second one. Side by side on anything wide (a laptop, a
  // television's browser), the form and the QR are peers. On a phone the QR
  // is the wrong way round — a phone is the device that *scans*, not the one
  // that gets scanned — so it folds down to one line, and the pairing (with
  // its code, its polling, its expiry clock) does not even start until
  // someone opens it.
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 720px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 720px)");
    const onChange = () => setWide(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  const [qrOpen, setQrOpen] = useState(false);
  const showQr = allowTv && (wide || qrOpen);

  return (
    <div className="auth-shell">
      <div className={`auth-panel${showQr ? " auth-panel-split" : ""}`}>
        <div className="auth-half">
          <div className="auth-mark"><svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="7" fill="currentColor"/><path d="M9 6.5 18 12l-9 5.5z" fill="#111318"/></svg>StreamHub</div>
          <h1>{title}</h1>
          <p>{subtitle}</p>
          <form className="auth-form" onSubmit={handleSubmit}>
            <input name="username" aria-label="Username or email" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="next" value={login} onChange={(event) => setLogin(event.target.value)} placeholder="Username or email" />
            <input name="password" aria-label="Password" autoComplete="current-password" enterKeyHint="go" type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Password" />
            <button type="submit" disabled={submitting}>{submitting ? "Signing in..." : "Sign In"}</button>
          </form>
          {error ? <div role="alert" className="auth-error">{error}</div> : null}
          {allowTv && !wide ? (
            <button type="button" className="auth-qr-toggle" aria-expanded={showQr} onClick={() => setQrOpen((open) => !open)}>
              {qrOpen ? "Hide the QR code" : "Sign in with a QR code"}
            </button>
          ) : null}
        </div>
        {showQr ? (
          <div className="auth-half auth-half-qr">
            <h2 className="auth-qr-title">Sign in with your phone</h2>
            <Suspense fallback={<div className="auth-tv-code">········</div>}>
              <TvSignIn onSession={onSession} />
            </Suspense>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const BACK_ONLINE_BANNER_MS = 3000;

/**
 * The things the connectivity watcher needs to say, shown over every portal.
 *
 * Offline means the server stopped answering, so it is a quiet strip rather
 * than a modal — the pages that fail say so in their own place, and try again
 * on their own once the server is back. That moment gets a short green strip,
 * so the retry the person is about to see happen does not look like magic.
 * An update is never applied on its own: the button is the only way a
 * running page reloads, so nothing that is playing gets cut off.
 */
function PwaBanners() {
  const [online, setOnline] = useState(() => isOnline());
  const [backOnline, setBackOnline] = useState(false);
  const [updateReady, setUpdateReady] = useState(() => isUpdateReady());
  useEffect(() => subscribeOnline(setOnline), []);
  useEffect(() => subscribeReconnect(() => setBackOnline(true)), []);
  useEffect(() => {
    if (!backOnline) return undefined;
    const timer = window.setTimeout(() => setBackOnline(false), BACK_ONLINE_BANNER_MS);
    return () => window.clearTimeout(timer);
  }, [backOnline]);
  useEffect(() => subscribeUpdateReady(setUpdateReady), []);
  // Inside the desktop app there is a second thing that can be out of date:
  // the app itself. It downloads and verifies a newer build on its own and
  // then waits, because relaunching is the viewer's call — it would stop
  // whatever is playing. Asked rather than pushed: the question is cheap and
  // the answer changes a few times a year.
  const [shellUpdate, setShellUpdate] = useState(null);
  const [shellUpdateError, setShellUpdateError] = useState("");
  useEffect(() => {
    if (!desktop) return undefined;
    let live = true;
    const ask = () => desktopUpdateState().then((state) => { if (live) setShellUpdate(state?.ready || null); });
    ask();
    const timer = window.setInterval(ask, 60_000);
    return () => { live = false; window.clearInterval(timer); };
  }, []);
  const installShellUpdate = () => {
    setShellUpdateError("");
    desktopInstallUpdate().catch((reason) => setShellUpdateError(String(reason?.message || reason || "")));
  };
  if (online && !backOnline && !updateReady && !shellUpdate) return null;
  const t = translations[resolveLanguage()] || translations["zh-TW"];
  return (
    <div className="pwa-banners">
      {!online ? <div className="pwa-banner pwa-banner-offline">{t.offlineBanner}</div> : null}
      {online && backOnline ? <div className="pwa-banner pwa-banner-online">{t.backOnline}</div> : null}
      {updateReady ? (
        <div className="pwa-banner pwa-banner-update">
          <span>{t.updateReady}</span>
          <button type="button" onClick={applyUpdate}>{t.updateAction}</button>
        </div>
      ) : null}
      {shellUpdate ? (
        <div className="pwa-banner pwa-banner-update">
          <span>{shellUpdateError || fmt(t.desktopUpdateReady, { version: shellUpdate })}</span>
          <button type="button" onClick={installShellUpdate}>{t.desktopUpdateAction}</button>
        </div>
      ) : null}
    </div>
  );
}

function ProtectedRoute({ session, role, children }) {
  const location = useLocation();
  if (!session?.user) {
    // Where they were going travels with the redirect. Scanning the QR on a
    // television lands on /link with the pairing code in the address, and
    // someone who happens to be signed out would otherwise sign in and arrive
    // at Browse with the code gone and nothing explaining why.
    return (
      <Navigate
        to={role === "ADMIN" ? "/admin/login" : "/login"}
        state={{ from: location.pathname + location.search }}
        replace
      />
    );
  }
  if (role && session.user.role !== role) {
    return <Navigate to={session.user.role === "ADMIN" ? "/admin" : "/"} replace />;
  }
  return children;
}

function RootRouter() {
  const navigate = useNavigate();
  const location = useLocation();
  const [session, setSession] = useState(() => getStoredSession());
  const [authNotice, setAuthNotice] = useState("");

  useEffect(() => subscribeToSession(setSession), []);
  useEffect(() => onAuthFailure(() => {
    clearOfflineLibrary();
    setAuthNotice("Session expired. Please sign in again.");
    // Read at the moment of failure rather than closed over, so this does not
    // have to re-subscribe on every navigation to know where the person was.
    navigate(window.location.pathname.startsWith("/admin") ? "/admin/login" : "/login", { replace: true, state: { from: window.location.pathname + window.location.search } });
  }), [navigate]);

  useEffect(() => {
    if (!session?.accessToken) return undefined;
    const timer = window.setInterval(() => {
      apiJson("/api/auth/heartbeat", { method: "POST" }).catch(() => {});
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [session?.accessToken]);

  /**
   * Where signing in lands.
   *
   * Storing the session re-renders the sign-in route, which redirects on its
   * own the moment a session exists — so this has to be the answer in *both*
   * places or whichever fires first decides, and the one that fired first was
   * throwing the destination away.
   *
   * `from` arrives in navigation state and is treated as untrusted: an in-app
   * path only, never protocol-relative, and never back to sign-in.
   */
  function landingFor(role) {
    if (role === "ADMIN") return "/admin";
    const from = location.state?.from;
    const safe = typeof from === "string" && from.startsWith("/")
      && !from.startsWith("//") && !from.startsWith("/login");
    return safe ? from : "/";
  }

  async function loginAs(login, password) {
    const payload = await apiJson("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ login, password }),
    });
    adoptSession(payload);
  }

  // A session that arrived whole — the pairing flow's approval — lands the
  // same way a password sign-in does.
  function adoptSession(payload) {
    setAuthNotice("");
    setStoredSession(payload);
    navigate(landingFor(payload.user.role), { replace: true });
  }

  function logout() {
    // A stalled network must not leave the previous account visible.
    const refreshToken = getStoredSession()?.refreshToken;
    clearStoredSession();
    clearOfflineLibrary();
    setAuthNotice("");
    navigate("/login", { replace: true });
    if (refreshToken) {
      void apiJson("/api/auth/logout", {
        method: "POST",
        body: JSON.stringify({ refreshToken }),
        keepalive: true,
      }).catch(() => {});
    }
  }

  const loadingFallback = <div className="panel-card">Loading portal...</div>;

  return (
    <>
    <PwaBanners />
    <Routes>
      <Route path="/login" element={session?.user ? <Navigate to={landingFor(session.user.role)} replace /> : <div>{authNotice ? <div className="session-banner">{authNotice}</div> : null}<LoginPage onLogin={loginAs} onSession={adoptSession} allowTv title="Welcome back" subtitle="Sign in to continue watching." /></div>} />
      <Route path="/admin/login" element={session?.user ? <Navigate to={session.user.role === "ADMIN" ? "/admin" : "/"} replace /> : <div>{authNotice ? <div className="session-banner">{authNotice}</div> : null}<LoginPage onLogin={loginAs} title="Admin Sign In" subtitle="Monitor providers, users, sessions, and system activity." /></div>} />
      <Route path="/admin/*" element={<ProtectedRoute session={session} role="ADMIN"><Suspense fallback={loadingFallback}><AdminPortal session={session} setSession={setSession} onLogout={logout} /></Suspense></ProtectedRoute>} />
      <Route path="/*" element={<ProtectedRoute session={session} role="USER"><Suspense fallback={loadingFallback}><UserPortal session={session} setSession={setSession} onLogout={logout} /></Suspense></ProtectedRoute>} />
    </Routes>
    </>
  );
}

export default function RootApp() {
  return (
    <BrowserRouter>
      <RootRouter />
    </BrowserRouter>
  );
}
