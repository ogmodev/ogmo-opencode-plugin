// `ctx.storage` cache: payload, applied, and meta.
//
// `ctx.storage` is shared per plugin id, not per workspace, so every key is
// suffixed with a hash of `ctx.location.directory` for multi-workspace safety.

import { createHash } from "node:crypto";

/**
 * @typedef {{ get: (key: string) => Promise<unknown>, set: (key: string, value: unknown) => Promise<unknown> }} StorageLike
 * @typedef {{ payload?: string, applied?: string, meta?: string }} StateKeys
 */

/**
 * @param {string} directory
 * @returns {string}
 */
export function directoryHash(directory) {
  return createHash("sha256").update(String(directory ?? "")).digest("hex").slice(0, 16);
}

/**
 * @param {string} directory
 * @returns {Required<StateKeys>}
 */
export function stateKeys(directory) {
  const suffix = directoryHash(directory);
  return {
    payload: `payload:${suffix}`,
    applied: `applied:${suffix}`,
    meta: `meta:${suffix}`,
  };
}

/**
 * Unwraps a `{ location, data }` envelope if one is ever returned; stored
 * values are otherwise returned raw (verified on OpenCode 2.4.5).
 * @param {unknown} value
 * @returns {unknown}
 */
function unwrap(value) {
  if (
    typeof value === "object" &&
    value !== null &&
    "data" in value &&
    "location" in value
  ) {
    return /** @type {Record<string, unknown>} */ (value).data;
  }
  return value;
}

/**
 * @param {StorageLike} storage
 * @param {string} directory
 * @returns {Promise<{ payload: unknown, applied: unknown, meta: unknown }>}
 */
export async function loadState(storage, directory) {
  const keys = stateKeys(directory);
  const [payload, applied, meta] = await Promise.all([
    storage.get(keys.payload),
    storage.get(keys.applied),
    storage.get(keys.meta),
  ]);
  return { payload: unwrap(payload), applied: unwrap(applied), meta: unwrap(meta) };
}

/**
 * @param {StorageLike} storage
 * @param {string} directory
 * @param {{ payload?: unknown, applied?: unknown, meta?: unknown }} values
 * @returns {Promise<void>}
 */
export async function saveState(storage, directory, values) {
  const keys = stateKeys(directory);
  // Sequential on purpose: meta (which carries the payload hash) is written
  // last, only after the payload write succeeds, so a failed payload write
  // can never leave meta pointing at a payload that was not stored.
  if (values.payload !== undefined) await storage.set(keys.payload, values.payload);
  if (values.applied !== undefined) await storage.set(keys.applied, values.applied);
  if (values.meta !== undefined) await storage.set(keys.meta, values.meta);
}

/**
 * Stable hash of a parsed payload, recorded in meta for change detection.
 * @param {unknown} raw
 * @returns {string}
 */
export function hashPayload(raw) {
  return createHash("sha256").update(JSON.stringify(raw)).digest("hex");
}

// Fixed tier order for canonical selection keys; matches TIERS in payload.js.
const TIER_ORDER = ["heavy", "balanced", "light", "free"];

/**
 * Canonical key of the four selected tier model ids (heavy, balanced, light,
 * free), for change detection that ignores key order, extra keys, and
 * unrelated payload fields. Missing or non-string tier models serialize as
 * `null`, so malformed input is still deterministic.
 * @param {unknown} tiers
 * @returns {string}
 */
export function tiersKey(tiers) {
  const record =
    typeof tiers === "object" && tiers !== null
      ? /** @type {Record<string, unknown>} */ (tiers)
      : {};
  return JSON.stringify(
    TIER_ORDER.map((tier) => {
      const model = record[tier];
      return typeof model === "string" ? model : null;
    }),
  );
}

/**
 * @param {{ fetchedAt?: unknown } | null | undefined} meta
 * @param {number} intervalMs
 * @param {number} nowMs
 * @returns {boolean} True when there is no usable fetch timestamp or it is older than the interval.
 */
export function isCacheStale(meta, intervalMs, nowMs) {
  const fetchedAt = meta?.fetchedAt;
  if (typeof fetchedAt !== "string") return true;
  const fetchedMs = Date.parse(fetchedAt);
  if (Number.isNaN(fetchedMs)) return true;
  return nowMs - fetchedMs >= intervalMs;
}

/**
 * Milliseconds until the cache goes stale, clamped to `[0, intervalMs]`:
 * 0 when already stale, and at most `intervalMs` when `fetchedAt` is in the
 * future relative to `nowMs` (clock moved backwards).
 * @param {{ fetchedAt?: unknown } | null | undefined} meta
 * @param {number} intervalMs
 * @param {number} nowMs
 * @returns {number}
 */
export function cacheRemainingMs(meta, intervalMs, nowMs) {
  const fetchedAt = meta?.fetchedAt;
  if (typeof fetchedAt !== "string") return 0;
  const fetchedMs = Date.parse(fetchedAt);
  if (Number.isNaN(fetchedMs)) return 0;
  return Math.max(0, Math.min(intervalMs, fetchedMs + intervalMs - nowMs));
}
