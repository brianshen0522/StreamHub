import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createServer } from "vite";

// Load the same virtual PWA module as the app without starting an HTTP listener.
let server;
let api;
const first = { user: { id: 1 }, accessToken: "old", refreshToken: "old-refresh" };
const renewed = { ...first, accessToken: "new", refreshToken: "new-refresh" };

before(async () => {
  server = await createServer({ server: { middlewareMode: true, hmr: false, watch: null } });
  api = await server.ssrLoadModule("/src/api.js");
  const storage = new Map();
  globalThis.window = {
    localStorage: {
      getItem: key => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  };
});

after(async () => {
  await server?.close();
  delete globalThis.window;
});

beforeEach(() => api.setStoredSession(first));

test("simultaneous expired requests share one refresh and retry with the new token", async t => {
  let refreshes = 0;
  t.mock.method(globalThis, "fetch", async (path, { headers }) => {
    if (path === "/api/auth/refresh") {
      refreshes++;
      return Response.json(renewed);
    }
    return new Response(null, { status: headers.get("authorization") === "Bearer new" ? 200 : 401 });
  });
  const responses = await Promise.all([api.apiFetch("/api/a"), api.apiFetch("/api/b")]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  assert.equal(refreshes, 1);
});

test("temporary refresh failure keeps the session, revocation clears it before notifying", async t => {
  let status = 503;
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  await assert.rejects(api.refreshSession(), { status });
  assert.deepEqual(api.getStoredSession(), first);
  let atFailure;
  const unsubscribe = api.onAuthFailure(() => { atFailure = api.getStoredSession(); });
  t.after(unsubscribe);
  status = 401;
  await assert.rejects(api.refreshSession());
  assert.equal(atFailure, null);
});

test("late refresh cannot undo logout or replace a new account", async t => {
  let release;
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => { release = resolve; }));
  const pending = api.refreshSession();
  api.clearStoredSession();
  const second = { user: { id: 2 }, accessToken: "second", refreshToken: "second-refresh" };
  api.setStoredSession(second);
  release(Response.json(renewed));
  await assert.rejects(pending);
  assert.deepEqual(api.getStoredSession(), second);
});

test("a late 401 cannot replay a mutation under a different account", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    api.setStoredSession({ ...renewed, user: { id: 2 } });
    return new Response(null, { status: 401 });
  });
  const result = await api.apiFetch("/api/me/favorites", { method: "DELETE" });
  assert.equal(result.status, 401);
  assert.equal(requests, 1);
});
