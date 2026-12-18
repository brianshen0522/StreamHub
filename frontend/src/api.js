import { resolveLanguage, translations } from "./i18n.js";
import { reportServerUnreachable } from "./pwa.js";

const SESSION_STORAGE_KEY = "streamhub.session";

const sessionListeners = new Set();
const authFailureListeners = new Set();

// Keep requests made before a sign-out from retrying as the next user.
let sessionGeneration = 0;
let pendingRefresh = null;

/**
 * A request that got no response at all — no network, DNS down, the server
 * not answering. Typed so a page can tell "try this again when we are back"
 * apart from an answer it should show as it is; the message is already the
 * sentence the person sees.
 */
export class OfflineError extends Error {
  constructor() {
    super(translations[resolveLanguage()].offlineFetch);
    this.name = "OfflineError";
  }
}

export function isOfflineError(error) {
  return error?.name === "OfflineError";
}

/**
 * An answer the server gave, carrying its status.
 *
 * The message is still the sentence the server wrote, so anything showing
 * `error.message` is unaffected. `status` is for the few places that must act
 * on *which* refusal it was — a title the provider has dropped answers 404,
 * and that is a dead end worth offering a way out of rather than a failure to
 * retry.
 */
export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function notifySession(session) {
  sessionListeners.forEach((listener) => {
    try {
      listener(session);
    } catch {}
  });
}

/**
 * For the realtime layer: a socket closed with "session revoked" is the same
 * event as a 401 the fetch layer cannot refresh past, and walks the app to
 * the sign-in screen through the same listeners.
 */
export function signalAuthFailure() {
  clearStoredSession();
  notifyAuthFailure();
}

function notifyAuthFailure() {
  authFailureListeners.forEach((listener) => {
    try {
      listener();
    } catch {}
  });
}

export function getStoredSession() {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setStoredSession(session) {
  if (session.user?.id !== getStoredSession()?.user?.id) sessionGeneration++;
  window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  notifySession(session);
}

export function clearStoredSession({ notify = true } = {}) {
  sessionGeneration++;
  window.localStorage.removeItem(SESSION_STORAGE_KEY);
  if (notify) {
    notifySession(null);
  }
}

export function subscribeToSession(listener) {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function onAuthFailure(listener) {
  authFailureListeners.add(listener);
  return () => {
    authFailureListeners.delete(listener);
  };
}

export function getAccessToken() {
  return getStoredSession()?.accessToken || "";
}

function shouldAttemptRefresh(path) {
  return !path.includes("/api/auth/login") && !path.includes("/api/auth/refresh");
}

async function performRefresh(session) {
  const refreshToken = session?.refreshToken;
  if (!refreshToken) {
    signalAuthFailure();
    throw new Error("Session expired. Please sign in again.");
  }

  const response = await apiFetch("/api/auth/refresh", {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({ refreshToken }),
  });

  const isJson = (response.headers.get("content-type") || "").includes("application/json");
  const payload = isJson ? await response.json() : null;
  if (getStoredSession()?.refreshToken !== refreshToken) {
    throw new Error("Session changed during refresh.");
  }
  if (!response.ok || !payload?.accessToken || !payload.refreshToken) {
    // A temporary outage or rate limit does not invalidate the credentials.
    if (![400, 401, 403].includes(response.status)) {
      throw new ApiError(payload?.error || "Could not renew session. Please try again.", response.status);
    }
    signalAuthFailure();
    throw new Error(payload?.error || "Session expired. Please sign in again.");
  }

  const nextSession = {
    ...session,
    ...payload,
  };
  setStoredSession(nextSession);
  return nextSession;
}

/** Force a token renewal (used when the realtime socket is closed as expired). */
export async function refreshSession() {
  return ensureFreshSession();
}

async function ensureFreshSession() {
  const session = getStoredSession();
  const token = session?.refreshToken;
  if (!pendingRefresh || pendingRefresh.token !== token) {
    const promise = performRefresh(session).finally(() => {
      if (pendingRefresh?.promise === promise) pendingRefresh = null;
    });
    pendingRefresh = { token, promise };
  }
  return pendingRefresh.promise;
}

export async function apiFetch(path, options = {}, attempt = 0) {
  const headers = new Headers(options.headers || {});
  const generation = sessionGeneration;
  const session = getStoredSession();
  const token = session?.accessToken;
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }
  if (options.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers,
    });
  } catch (fetchError) {
    // fetch() rejects only when no response came back at all — no network,
    // DNS, the server down. Every page shows this message where it would
    // have shown the server's, and "Failed to fetch" is not a sentence a
    // person should have to read.
    if (fetchError.name === "AbortError") throw fetchError;
    // Tell the connectivity watcher, which confirms with a health probe and
    // says when the server is back so the caller's page can try again.
    reportServerUnreachable();
    throw new OfflineError();
  }

  if (response.status === 401 && token && attempt === 0 && shouldAttemptRefresh(path)) {
    // Storage may also have changed in another tab.
    const isCurrent = () => generation === sessionGeneration
      && session.user?.id === getStoredSession()?.user?.id;
    if (!isCurrent()) return response;
    // Another request may already have rotated the token during this fetch.
    if (token === getAccessToken()) await ensureFreshSession();
    if (!isCurrent()) return response;
    return apiFetch(path, options, 1);
  }

  return response;
}

export async function apiJson(path, options = {}) {
  const response = await apiFetch(path, options);
  const isJson = (response.headers.get("content-type") || "").includes("application/json");
  const payload = isJson ? await response.json() : null;
  if (!response.ok) {
    throw new ApiError(payload?.error || "Request failed.", response.status);
  }
  return payload;
}

export async function apiNdjsonStream(path, options = {}, onItem) {
  const response = await apiFetch(path, options);
  if (!response.ok) {
    const isJson = (response.headers.get("content-type") || "").includes("application/json");
    const payload = isJson ? await response.json() : null;
    throw new Error(payload?.error || "Request failed.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) onItem(JSON.parse(trimmed));
      }
    }
    const trimmed = buffer.trim();
    if (trimmed) onItem(JSON.parse(trimmed));
  } catch (error) {
    if (error.name === "AbortError") return;
    throw error;
  } finally {
    reader.cancel().catch(() => {});
  }
}
