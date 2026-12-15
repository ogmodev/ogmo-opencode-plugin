import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cacheRemainingMs,
  directoryHash,
  hashPayload,
  isCacheStale,
  loadState,
  saveState,
  stateKeys,
} from "../src/state.js";

/**
 * In-memory storage double with the verified get/set shape.
 * @param {Map<string, unknown>} [store]
 */
function fakeStorage(store = new Map()) {
  return {
    store,
    /** @param {string} key */
    async get(key) {
      const value = store.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    /**
     * @param {string} key
     * @param {unknown} value
     */
    async set(key, value) {
      store.set(key, structuredClone(value));
    },
  };
}

test("stateKeys suffixes payload/applied/meta with the directory hash", () => {
  const keys = stateKeys("/workspaces/alpha");
  assert.equal(keys.payload, `payload:${directoryHash("/workspaces/alpha")}`);
  assert.equal(keys.applied, `applied:${directoryHash("/workspaces/alpha")}`);
  assert.equal(keys.meta, `meta:${directoryHash("/workspaces/alpha")}`);
  assert.notEqual(stateKeys("/workspaces/beta").payload, keys.payload);
  assert.equal(stateKeys("/workspaces/alpha").payload, keys.payload);
});

test("saveState/loadState round-trips and missing keys read as undefined", async () => {
  const storage = fakeStorage();
  const directory = "/workspaces/alpha";
  const before = await loadState(storage, directory);
  assert.equal(before.payload, undefined);
  assert.equal(before.applied, undefined);
  assert.equal(before.meta, undefined);

  const payload = { schema_version: 1, plans: { go: { tiers: TIERS_FIXTURE } } };
  const applied = { agents: { a: "opencode-go/x" }, defaultModel: "opencode-go/x" };
  const meta = { fetchedAt: "2026-01-01T00:00:00Z", generatedAt: null, sha256: "abc", lastError: null };
  await saveState(storage, directory, { payload, applied, meta });
  const loaded = await loadState(storage, directory);
  assert.deepEqual(loaded.payload, payload);
  assert.deepEqual(loaded.applied, applied);
  assert.deepEqual(loaded.meta, meta);
});

const TIERS_FIXTURE = {
  heavy: "opencode-go/h",
  balanced: "opencode-go/b",
  light: "opencode-go/l",
  free: "opencode-go/f",
};

test("saveState writes meta only after the payload write succeeds", async () => {
  const directory = "/ws/a";
  const keys = stateKeys(directory);
  /** @type {Map<string, unknown>} */
  const store = new Map();
  const storage = {
    /**
     * @param {string} key
     * @returns {Promise<unknown>}
     */
    async get(key) {
      return store.get(key);
    },
    /**
     * @param {string} key
     * @param {unknown} value
     * @returns {Promise<void>}
     */
    async set(key, value) {
      if (key === keys.payload) throw new Error("payload write down");
      store.set(key, structuredClone(value));
    },
  };
  await assert.rejects(
    saveState(storage, directory, {
      payload: { schema_version: 1 },
      meta: { fetchedAt: "2026-01-01T00:00:00Z", sha256: "abc" },
    }),
    /payload write down/,
  );
  assert.equal(store.has(keys.payload), false);
  assert.equal(store.has(keys.meta), false);
});

test("different workspaces sharing one storage stay isolated", async () => {
  const storage = fakeStorage();
  await saveState(storage, "/ws/a", { payload: { marker: "a" } });
  await saveState(storage, "/ws/b", { payload: { marker: "b" } });
  assert.deepEqual((await loadState(storage, "/ws/a")).payload, { marker: "a" });
  assert.deepEqual((await loadState(storage, "/ws/b")).payload, { marker: "b" });
});

test("hashPayload is stable and content-sensitive", () => {
  const payload = { schema_version: 1, plans: {} };
  assert.equal(hashPayload(payload), hashPayload(structuredClone(payload)));
  assert.notEqual(hashPayload(payload), hashPayload({ schema_version: 1, plans: { go: {} } }));
  assert.match(hashPayload(payload), /^[0-9a-f]{64}$/);
});

test("isCacheStale follows fetchedAt and the interval", () => {
  const intervalMs = 4 * 3600 * 1000;
  const fetchedAtMs = Date.parse("2026-01-01T00:00:00Z");
  const meta = { fetchedAt: "2026-01-01T00:00:00Z" };
  assert.equal(isCacheStale(meta, intervalMs, fetchedAtMs + 1000), false);
  assert.equal(isCacheStale(meta, intervalMs, fetchedAtMs + intervalMs - 1), false);
  assert.equal(isCacheStale(meta, intervalMs, fetchedAtMs + intervalMs), true);
  assert.equal(isCacheStale(meta, intervalMs, fetchedAtMs + intervalMs + 1), true);
  assert.equal(isCacheStale(null, intervalMs, fetchedAtMs), true);
  assert.equal(isCacheStale({ fetchedAt: "not-a-date" }, intervalMs, fetchedAtMs), true);
  assert.equal(isCacheStale({}, intervalMs, fetchedAtMs), true);
});

test("cacheRemainingMs counts down to the stale boundary", () => {
  const intervalMs = 4000;
  const fetchedAtMs = Date.parse("2026-01-01T00:00:00Z");
  const meta = { fetchedAt: "2026-01-01T00:00:00Z" };
  assert.equal(cacheRemainingMs(meta, intervalMs, fetchedAtMs + 1000), 3000);
  assert.equal(cacheRemainingMs(meta, intervalMs, fetchedAtMs + 9999), 0);
  assert.equal(cacheRemainingMs(null, intervalMs, fetchedAtMs), 0);
});
