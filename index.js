// OGMO: keeps OpenCode's model choices aligned with the OpenCode Go model
// optimizer payload. OpenCode v2 plugin entrypoint (`setup(ctx)`); there is
// intentionally no v1 `server` export.
//
// Verified API surface (OpenCode 2.4.5, see docs/DESIGN.md and
// scripts/probe-ogmo-plugin.sh): `ctx.options`, `ctx.agent.transform` /
// `ctx.model.transform` with the nested two-phase pattern, `editor.update`,
// `editor.default.set(providerID, modelID)`, `ctx.model.default()`,
// `ctx.agent.reload()` / `ctx.model.reload()`, and `ctx.storage` get/set.
// Nothing outside that surface is used.

import { LOG_PREFIX, PLUGIN_ID } from "./src/brand.js";
import { isGsdAgentId, resolveGsdTierMap, resolveProfileMap } from "./src/mapping.js";
import { parseOptions } from "./src/options.js";
import { fetchPayload, selectTiers } from "./src/payload.js";
import {
  BUILD_PLAN_AGENT_IDS,
  agentMatches,
  appliedFromDesired,
  applyDesiredToEditor,
  computeDesired,
  diffDesired,
  modelRef,
} from "./src/reconcile.js";
import {
  cacheRemainingMs,
  hashPayload,
  isCacheStale,
  loadState,
  saveState,
  tiersKey,
} from "./src/state.js";

/**
 * @typedef {Object} PluginDeps Internal seams for tests; OpenCode passes only `ctx`.
 * @property {(line: string) => void} [log]
 * @property {() => number} [now]
 * @property {typeof fetch} [fetchImpl]
 * @property {(callback: () => void, delayMs: number) => unknown} [setTimeout]
 * @property {(handle: unknown) => void} [clearTimeout]
 */

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecordValue(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {{ agents: Record<string, string>, defaultModel: string | null }}
 */
function normalizeApplied(value) {
  if (!isRecordValue(value) || !isRecordValue(value.agents)) {
    return { agents: {}, defaultModel: null };
  }
  /** @type {Record<string, string>} */
  const agents = {};
  for (const [agentId, model] of Object.entries(value.agents)) {
    if (typeof model === "string") agents[agentId] = model;
  }
  return {
    agents,
    defaultModel: typeof value.defaultModel === "string" ? value.defaultModel : null,
  };
}

/**
 * @param {unknown} value
 * @returns {{ fetchedAt: string | null, generatedAt: string | null, sha256: string | null, lastError: string | null, lastAttemptAt: string | null, failures: number, payloadUrl: string | null } | null}
 */
function normalizeMeta(value) {
  if (!isRecordValue(value)) return null;
  /** @param {unknown} field @returns {string | null} */
  const text = (field) => (typeof field === "string" ? field : null);
  const failures =
    typeof value.failures === "number" &&
    Number.isFinite(value.failures) &&
    value.failures >= 0
      ? Math.floor(value.failures)
      : 0;
  return {
    fetchedAt: text(value.fetchedAt),
    generatedAt: text(value.generatedAt),
    sha256: text(value.sha256),
    lastError: text(value.lastError),
    lastAttemptAt: text(value.lastAttemptAt),
    failures,
    payloadUrl: text(value.payloadUrl),
  };
}

export default {
  id: PLUGIN_ID,

  /**
   * @param {any} ctx
   * @param {PluginDeps} [deps]
   * @returns {Promise<() => Promise<void>>}
   */
  async setup(ctx, deps = {}) {
    /** @type {(line: string) => void} */
    const log = deps.log ?? ((line) => console.error(line));
    const now = deps.now ?? (() => Date.now());
    const fetchImpl = deps.fetchImpl;
    const setTimeoutFn = deps.setTimeout ?? setTimeout;
    /** @type {(handle: any) => void} */
    const clearTimeoutFn = deps.clearTimeout ?? clearTimeout;

    // Minimum-version guard: the v2 surfaces this plugin needs must exist.
    if (!ctx?.agent?.transform || !ctx?.model?.transform || !ctx?.storage) {
      log(
        `${LOG_PREFIX} unsupported OpenCode version: expected the v2 plugin API ` +
          `(ctx.agent.transform, ctx.model.transform, ctx.storage); nothing registered`,
      );
      return async () => {};
    }

    const parsed = parseOptions(ctx.options ?? {});
    for (const warning of parsed.warnings) {
      log(`${LOG_PREFIX} warning: ${warning}`);
    }
    if (parsed.options === null) {
      log(`${LOG_PREFIX} invalid options: ${parsed.errors.join("; ")}`);
      return async () => {};
    }
    const options = parsed.options;
    const profileMap = resolveProfileMap(options.opencodeProfile);
    const gsdTierMap = resolveGsdTierMap(options.gsdProfile, options.gsdTiers);
    if (!options.enabled) {
      log(`${LOG_PREFIX} disabled by options; no transforms registered`);
      return async () => {};
    }

    const directory =
      typeof ctx.location?.directory === "string" ? ctx.location.directory : "";
    const intervalMs = options.intervalHours * 60 * 60 * 1000;

    // --- state -------------------------------------------------------------
    let disposed = false;
    /** @type {unknown} */
    let timer = null;
    /** @type {Promise<{ outcome: string }> | null} */
    let inFlightRefresh = null;
    /** @type {unknown[]} */
    const registrations = [];
    /** @type {Record<string, string | null> | null} */
    let currentTiers = null;
    /** @type {string | null} */
    let currentGeneratedAt = null;
    // The generation the live agents were last applied from (unlike
    // currentGeneratedAt, which switches to the fetched payload before its
    // reloads run), so failure logs can name the generation still in effect.
    /** @type {string | null} */
    let appliedGeneratedAt = null;
    /** @type {string[]} */
    let lastPresentIds = [];
    /** @type {{ agents: Record<string, string>, defaultModel: string | null }} */
    let appliedMemory = { agents: {}, defaultModel: null };
    /** @type {{ fetchedAt: string | null, generatedAt: string | null, sha256: string | null, lastError: string | null, lastAttemptAt: string | null, failures: number, payloadUrl: string | null } | null} */
    let metaMemory = null;
    let loggedNoCache = false;
    let loggedGsdOnNotice = false;
    /** @type {Set<string>} */
    const loggedDefaults = new Set();
    /** @type {Set<string>} */
    const noticedDefaultMismatches = new Set();
    /** @type {Set<string>} */
    const unknownLogged = new Set();
    /** @type {Set<string>} */
    const unavailableLogged = new Set();
    /** @type {Set<string>} */
    const editorGetLogged = new Set();
    // The hash of the fetched payload whose desired state was last verified
    // end-to-end (outside the transforms): agents correct and no drift of a
    // previously confirmed default (a never-confirmed readback mismatch does
    // not block it, per host-fallback policy). Kept separate from meta.sha256,
    // which records what was fetched/stored even if applying it failed.
    /** @type {string | null} */
    let appliedHash = null;
    // Desired state from the most recent phase-2 passes. Transforms record
    // intent here only; appliedMemory is updated solely from verification.
    // Each value is tagged with the tiers key it was computed from: after
    // currentTiers switches, a value recorded for the previous payload must
    // never be verified as if it described the new one (a reload can fail
    // before the new payload's phase-2 pass runs).
    /** @type {Map<string, { model: string, mode?: string, description?: string }> | null} */
    let lastDesiredAgents = null;
    /** @type {string | null} */
    let lastDesiredAgentsTiersKey = null;
    /** @type {string | null | undefined} */
    let lastDesiredDefault = undefined;
    /** @type {string | null} */
    let lastDesiredDefaultTiersKey = null;
    /** @type {unknown} */
    let startupVerifyTimer = null;
    /** @type {Promise<void> | null} */
    let startupVerifyPromise = null;
    // The payload hash of the last verification that actually ran; a startup
    // verification for the same hash is redundant.
    /** @type {string | null} */
    let lastVerifiedHash = null;
    // Set when the cached payload does not match its meta hash: its tiers may
    // still be served, but a fetch must be forced.
    let cacheIntegrityFailed = false;

    /** @param {string} agentId */
    const noteUnknownGsd = (agentId) => {
      if (unknownLogged.has(agentId)) return;
      unknownLogged.add(agentId);
      log(`${LOG_PREFIX} unknown gsd agent ${agentId}; defaulting to ${gsdTierMap.standard}`);
    };

    /**
     * @param {string} target
     * @param {string} tier
     */
    const noteUnavailable = (target, tier) => {
      const key = `${target}:${tier}`;
      if (unavailableLogged.has(key)) return;
      unavailableLogged.add(key);
      log(
        `${LOG_PREFIX} warning: tier ${tier} is empty in the payload; ` +
          `skipping ${target} and keeping its existing model`,
      );
    };

    /** @param {Record<string, string | null>} tiers */
    const resetUnavailableIfFilled = (tiers) => {
      if (Object.values(tiers).every((value) => value !== null)) {
        unavailableLogged.clear();
      }
    };

    /** @param {string} tier @returns {string | null} */
    const effectiveTier = (tier) => {
      if (tier === "off") return null;
      return profileMap[tier] ?? tier;
    };

    const desiredDefaultModel = () => {
      const tier = effectiveTier(options.defaultTier);
      if (currentTiers === null || tier === null) return null;
      return currentTiers[tier] ?? null;
    };

    // Cache load happens before registration so the first phase-2 pass can
    // apply it (verified ordering on 2.4.5 with loading first).
    try {
      const loaded = await loadState(ctx.storage, directory);
      appliedMemory = normalizeApplied(loaded.applied);
      metaMemory = normalizeMeta(loaded.meta);
      if (
        loaded.payload !== undefined &&
        loaded.payload !== null &&
        metaMemory?.sha256 !== hashPayload(loaded.payload)
      ) {
        log(
          `${LOG_PREFIX} cached payload hash mismatch; treating cache as a miss ` +
            `for fetching (still serving its tiers) ` +
            `(meta sha256 does not match the stored payload)`,
        );
        cacheIntegrityFailed = true;
        metaMemory = {
          fetchedAt: metaMemory?.fetchedAt ?? null,
          generatedAt: metaMemory?.generatedAt ?? null,
          sha256: null,
          lastError: metaMemory?.lastError ?? null,
          lastAttemptAt: metaMemory?.lastAttemptAt ?? null,
          failures: metaMemory?.failures ?? 0,
          payloadUrl: metaMemory?.payloadUrl ?? null,
        };
        // The payload bytes can still be usable even though meta cannot be
        // trusted: serve their tiers, but never mark them applied.
        try {
          const selection = selectTiers(loaded.payload, options.plan, options.workload);
          currentTiers = selection.tiers;
          currentGeneratedAt = selection.generatedAt;
          appliedGeneratedAt = selection.generatedAt;
        } catch (error) {
          log(`${LOG_PREFIX} ignoring invalid cached payload: ${errorMessage(error)}`);
        }
      } else if (loaded.payload !== undefined && loaded.payload !== null) {
        try {
          const selection = selectTiers(loaded.payload, options.plan, options.workload);
          currentTiers = selection.tiers;
          currentGeneratedAt = selection.generatedAt;
          appliedGeneratedAt = selection.generatedAt;
          const defaultTierKey = effectiveTier(options.defaultTier);
          const cachedDefaultModel =
            defaultTierKey === null ? null : (currentTiers?.[defaultTierKey] ?? null);
          // A stored applied state that already matches this payload's
          // build/plan model and default was verified by the process that
          // saved it. With `defaultTier: "off"` build/plan carry no
          // tier-derived model, so only the (null) default is checked —
          // unless a build/plan override is configured, in which case this
          // shortcut stays conservative and verification decides.
          const hasBuildPlanOverride = BUILD_PLAN_AGENT_IDS.some((agentId) =>
            Object.prototype.hasOwnProperty.call(options.agents, agentId),
          );
          if (
            metaMemory?.sha256 !== null &&
            metaMemory?.sha256 !== undefined &&
            appliedMemory.defaultModel === cachedDefaultModel &&
            (defaultTierKey === null || cachedDefaultModel === null
              ? !hasBuildPlanOverride
              : BUILD_PLAN_AGENT_IDS.every(
                  (agentId) => appliedMemory.agents[agentId] === cachedDefaultModel,
                ))
          ) {
            appliedHash = metaMemory.sha256;
          }
        } catch (error) {
          log(`${LOG_PREFIX} ignoring invalid cached payload: ${errorMessage(error)}`);
        }
      }
    } catch (error) {
      log(
        `${LOG_PREFIX} could not load cache: ${errorMessage(error)} (continuing without it)`,
      );
    }

    // --- phase 2 -----------------------------------------------------------
    /** @param {any} editor */
    const applyAgentPhase2 = (editor) => {
      const presentIds = /** @type {any[]} */ (editor.list()).map((agent) => agent.id);
      lastPresentIds = presentIds;
      if (currentTiers === null) {
        lastDesiredAgents = null;
        lastDesiredAgentsTiersKey = null;
        if (!loggedNoCache) {
          loggedNoCache = true;
          log(
            `${LOG_PREFIX} no cached payload yet; keeping existing models until the first refresh`,
          );
        }
        return;
      }
      if (
        options.gsd === "on" &&
        !presentIds.some((id) => isGsdAgentId(id)) &&
        !loggedGsdOnNotice
      ) {
        loggedGsdOnNotice = true;
        log(`${LOG_PREFIX} gsd:on but no gsd-* agents present; nothing to map`);
      }
      const desired = computeDesired({
        tiers: currentTiers,
        presentIds,
        gsdMode: options.gsd,
        profile: options.opencodeProfile,
        gsdProfile: options.gsdProfile,
        gsdTiers: options.gsdTiers,
        overrides: options.agents,
        defaultTier: options.defaultTier,
        onUnknown: noteUnknownGsd,
        onUnavailable: noteUnavailable,
      });
      applyDesiredToEditor(editor, desired.agents, (agentId, error) => {
        if (editorGetLogged.has(agentId)) return;
        editorGetLogged.add(agentId);
        log(
          `${LOG_PREFIX} could not read agent ${agentId} from the editor: ${errorMessage(error)} ` +
            `(treating it as absent and updating it anyway)`,
        );
      });
      lastDesiredAgents = new Map(desired.agents);
      lastDesiredAgentsTiersKey = tiersKey(currentTiers);
    };

    // --- registration (two-phase, mirroring the probe) ---------------------
    if (options.defaultTier !== "off") {
      let modelPhase2Registered = false;
      const modelRegistration = await ctx.model.transform(
        async (/** @type {any} */ editor) => {
          if (modelPhase2Registered) return;
          modelPhase2Registered = true;
          try {
            const registration = await ctx.model.transform((/** @type {any} */ editor2) => {
              const defaultModel = desiredDefaultModel();
              if (defaultModel === null) {
                lastDesiredDefault = undefined;
                lastDesiredDefaultTiersKey = null;
                return;
              }
              const ref = modelRef(defaultModel);
              editor2.default.set(ref.providerID, ref.id);
              lastDesiredDefault = defaultModel;
              lastDesiredDefaultTiersKey = tiersKey(currentTiers);
              if (!loggedDefaults.has(defaultModel)) {
                loggedDefaults.add(defaultModel);
                const mappedDefaultTier = effectiveTier(options.defaultTier);
                const tierNote =
                  mappedDefaultTier !== null && mappedDefaultTier !== options.defaultTier
                    ? `tier ${options.defaultTier} -> ${mappedDefaultTier}`
                    : `tier ${options.defaultTier}`;
                log(`${LOG_PREFIX} default model set to ${defaultModel} (${tierNote})`);
              }
            });
            registrations.push(registration);
          } catch (error) {
            modelPhase2Registered = false;
            log(
              `${LOG_PREFIX} could not register phase-2 model transform: ${errorMessage(error)}`,
            );
          }
        },
      );
      registrations.push(modelRegistration);
    }

    let agentPhase2Registered = false;
    const agentRegistration = await ctx.agent.transform(
      async (/** @type {any} */ editor) => {
        if (agentPhase2Registered) return;
        agentPhase2Registered = true;
        try {
          const registration = await ctx.agent.transform((/** @type {any} */ editor2) => {
            applyAgentPhase2(editor2);
          });
          registrations.push(registration);
        } catch (error) {
          agentPhase2Registered = false;
          log(
            `${LOG_PREFIX} could not register phase-2 agent transform: ${errorMessage(error)}`,
          );
        }
      },
    );
    registrations.push(agentRegistration);

    // --- end-state verification (outside the transforms) -------------------
    // Reading a draft inside our own transform cannot detect a later
    // transform overwriting us, so verification runs here instead: read the
    // real agent/default state via the probe-verified `ctx.agent.get` /
    // `ctx.model.default()` surface and compare it with the desired state.
    // Only what verification confirms is recorded in appliedMemory.
    /**
     * @param {{ agents: Map<string, { model: string, mode?: string, description?: string }>, defaultModel: string | null } | null} hint
     * @param {string | null} hashToMark
     * @param {{ warnOnMismatch?: boolean }} [verifyOpts]
     * @returns {Promise<{ confirmed: boolean, mismatched: string[] }>}
     */
    const verifyDesiredState = async (hint, hashToMark, verifyOpts = {}) => {
      if (disposed) return { confirmed: false, mismatched: [] };
      // The default recorded by the previous verification. Only a default
      // that was confirmed once can "drift"; a never-confirmed readback
      // mismatch is the host-fallback case and must not start a reload loop.
      const previousConfirmedDefault = appliedMemory.defaultModel;
      // A recorded desired value describes the tiers it was computed from.
      // After a tiers switch, trusting it would let a stale payload confirm
      // itself against live state that still matches the previous payload.
      const currentTiersKey = tiersKey(currentTiers);
      const desiredAgents =
        lastDesiredAgents !== null &&
        lastDesiredAgents.size > 0 &&
        lastDesiredAgentsTiersKey === currentTiersKey
          ? lastDesiredAgents
          : (hint?.agents ?? null);
      const desiredDefault =
        lastDesiredDefault !== undefined && lastDesiredDefaultTiersKey === currentTiersKey
          ? lastDesiredDefault
          : (hint?.defaultModel ?? null);
      if (desiredAgents === null) {
        return { confirmed: false, mismatched: [] };
      }
      // An empty desired agent map is confirmable only when there is also no
      // desired default (defaultTier off, no GSD agents or overrides): then
      // nothing is managed, so the normal tail records it as confirmed. With a
      // desired default but no agents, stay conservative as before.
      if (desiredAgents.size === 0 && desiredDefault !== null) {
        return { confirmed: false, mismatched: [] };
      }
      /** @type {Record<string, string>} */
      const confirmedAgents = {};
      /** @type {string[]} */
      const mismatched = [];
      for (const [agentId, want] of desiredAgents) {
        let matches = false;
        try {
          const result = await ctx.agent.get({ agentID: agentId });
          matches = agentMatches(result?.data, want);
        } catch {
          matches = false;
        }
        if (matches) {
          confirmedAgents[agentId] = want.model;
        } else {
          mismatched.push(agentId);
        }
      }
      /** @type {string | null} */
      let confirmedDefault = null;
      let defaultDrifted = false;
      if (options.defaultTier !== "off" && desiredDefault !== null) {
        try {
          const live = await ctx.model.default();
          const liveModel =
            live?.data &&
            typeof live.data.providerID === "string" &&
            typeof live.data.modelID === "string"
              ? `${live.data.providerID}/${live.data.modelID}`
              : null;
          if (liveModel === desiredDefault) {
            confirmedDefault = desiredDefault;
          } else if (liveModel !== null) {
            // A default confirmed before now reads back differently: a real
            // regression, unlike the never-confirmed host fallback below.
            defaultDrifted = previousConfirmedDefault !== null;
            if (!disposed) {
              // The host did not confirm the default (for example it falls
              // back to a built-in default when the payload model is not
              // registered locally, or another plugin overrode it): record
              // nothing for the default and keep this out of the agent
              // warning below — the agents above are the authoritative
              // end-state check. Surface it as one notice per distinct
              // actual/desired pair so a real override stays visible.
              const mismatchKey = JSON.stringify([liveModel, desiredDefault]);
              if (!noticedDefaultMismatches.has(mismatchKey)) {
                noticedDefaultMismatches.add(mismatchKey);
                log(
                  `${LOG_PREFIX} notice: default model reads back as ${liveModel}, ` +
                    `not ${desiredDefault} (the provider may be unavailable or ` +
                    `another plugin may override the default)`,
                );
              }
            }
          }
        } catch {
          // Unconfirmed, with no actual model to report. A failed
          // live-default read is already logged by the caller where it
          // matters to the diff.
        }
      }
      // Bounded policy: one retry per confirmed episode. Recording null (not
      // the previous value) makes later verifications treat the default as
      // never-confirmed, so a permanent override reloads at most once more
      // and then stops instead of looping every cycle.
      appliedMemory = { agents: confirmedAgents, defaultModel: confirmedDefault };
      const confirmed = mismatched.length === 0 && !defaultDrifted;
      // This verification ran to completion (no early return above), so a
      // later startup verification for the same hash would be redundant.
      if (hashToMark !== null) lastVerifiedHash = hashToMark;
      if (confirmed && hashToMark !== null) {
        appliedHash = hashToMark;
      } else if (!confirmed && hashToMark !== null && appliedHash === hashToMark) {
        appliedHash = null;
      }
      if (
        mismatched.length > 0 &&
        verifyOpts.warnOnMismatch !== false &&
        !disposed
      ) {
        log(
          `${LOG_PREFIX} warning: ${mismatched.join(", ")} did not end on the desired model ` +
            `(another transform may be overriding them)`,
        );
      }
      return { confirmed, mismatched };
    };

    /**
     * Silently verify the most recent phase-2 desired state (the startup
     * application). Used to establish the applied baseline before diffing a
     * refresh, without warning twice for the same mismatch.
     * @param {string | null} hash
     * @returns {Promise<boolean>}
     */
    const probeLastDesired = async (hash) => {
      if (currentTiers === null) return false;
      if (
        (lastDesiredAgents === null || lastDesiredAgents.size === 0) &&
        lastDesiredDefault === undefined
      ) {
        // Nothing recorded for this generation (for example an empty desired
        // state with defaultTier off): recompute it so verification can still
        // confirm an unchanged payload.
        const hint = computeDesired({
          tiers: currentTiers,
          presentIds: lastPresentIds,
          gsdMode: options.gsd,
          profile: options.opencodeProfile,
          gsdProfile: options.gsdProfile,
          gsdTiers: options.gsdTiers,
          overrides: options.agents,
          defaultTier: options.defaultTier,
          onUnknown: noteUnknownGsd,
        });
        const result = await verifyDesiredState(
          { agents: hint.agents, defaultModel: hint.defaultModel },
          hash,
          { warnOnMismatch: false },
        );
        return result.confirmed;
      }
      const result = await verifyDesiredState(null, hash, { warnOnMismatch: false });
      return result.confirmed;
    };

    /**
     * Startup application from a fresh cache: OpenCode applies transforms
     * around setup, so verify once, shortly after setup returns, on a
     * bounded single shot (the probe likewise waits 150 ms before reading
     * the default model back).
     * @param {string | null} hash
     */
    const scheduleStartupVerification = (/** @type {string | null} */ hash) => {
      if (hash === null) return;
      startupVerifyTimer = setTimeoutFn(() => {
        startupVerifyTimer = null;
        // A load-time shortcut may have marked appliedHash, but it only
        // covers build/plan and the default (not the GSD agents), so verify
        // the real end state anyway (confirming keeps the mark; a mismatch
        // warns and clears it). Serialized behind an in-flight refresh and skipped when
        // that refresh already verified this hash.
        startupVerifyPromise = (async () => {
          if (inFlightRefresh !== null) {
            try {
              await inFlightRefresh;
            } catch {
              // Refresh errors are already logged where they happened.
            }
          }
          if (disposed || lastVerifiedHash === hash) return;
          try {
            await verifyDesiredState(null, hash);
          } catch {
            // Verification reads are guarded per agent; anything unexpected
            // here must never surface as an unhandled rejection.
          }
        })().finally(() => {
          startupVerifyPromise = null;
        });
      }, 150);
      const handle = /** @type {{ unref?: () => void } | null} */ (startupVerifyTimer);
      if (handle && typeof handle.unref === "function") {
        handle.unref();
      }
    };

    // --- refresh -----------------------------------------------------------
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeoutFn(timer);
        timer = null;
      }
    };

    // --- retry timing ------------------------------------------------------
    const FAILURE_RETRY_BASE_MS = 300_000;
    /**
     * Un-jittered failure retry window: 5m, 10m, 20m, ... capped at the
     * interval. Failures below 1 are treated as the first failure.
     * @param {number} failures
     * @returns {number}
     */
    const failureRetryBaseMs = (failures) =>
      Math.min(intervalMs, FAILURE_RETRY_BASE_MS * 2 ** (Math.max(1, failures) - 1));

    /**
     * Failure retry delay: the base window with +/-20% jitter, capped at the
     * interval.
     * @param {number} failures
     * @returns {number}
     */
    const failureRetryDelayMs = (failures) =>
      Math.min(
        intervalMs,
        Math.round(failureRetryBaseMs(failures) * (0.8 + Math.random() * 0.4)),
      );

    /**
     * Delay before the next refresh: a jittered backoff after a failure,
     * otherwise the remainder until fetchedAt + interval (a fresh interval if
     * that remainder is already spent).
     * @param {{ outcome: string }} result
     * @returns {number}
     */
    const nextRefreshDelayMs = (result) => {
      if (result.outcome === "failed") {
        return failureRetryDelayMs(metaMemory?.failures ?? 1);
      }
      const remaining = cacheRemainingMs(metaMemory, intervalMs, now());
      return remaining > 0 ? remaining : intervalMs;
    };

    const armTimer = (/** @type {number} */ delayMs) => {
      clearTimer();
      if (disposed) return;
      timer = setTimeoutFn(() => {
        timer = null;
        void refreshOnce().then((result) => {
          if (!disposed) armTimer(nextRefreshDelayMs(result));
        });
      }, delayMs);
      const handle = /** @type {{ unref?: () => void } | null} */ (timer);
      if (handle && typeof handle.unref === "function") {
        handle.unref();
      }
    };

    /**
     * @param {Error} error
     * @returns {Promise<{ outcome: string }>}
     */
    const failRefresh = async (error) => {
      const message = errorMessage(error);
      const generatedAt = appliedGeneratedAt ?? metaMemory?.generatedAt ?? null;
      const cachedNote =
        generatedAt !== null
          ? `using cached payload generated_at ${generatedAt}`
          : "no cached payload available";
      log(`${LOG_PREFIX} refresh failed: ${message} (${cachedNote})`);
      metaMemory = {
        fetchedAt: metaMemory?.fetchedAt ?? null,
        generatedAt: metaMemory?.generatedAt ?? null,
        sha256: metaMemory?.sha256 ?? null,
        lastError: message,
        lastAttemptAt: new Date(now()).toISOString(),
        failures: (metaMemory?.failures ?? 0) + 1,
        payloadUrl: metaMemory?.payloadUrl ?? null,
      };
      try {
        await saveState(ctx.storage, directory, { meta: metaMemory });
      } catch (storeError) {
        log(`${LOG_PREFIX} could not store refresh error: ${errorMessage(storeError)}`);
      }
      return { outcome: "failed" };
    };

    /** @returns {Promise<{ outcome: string }>} */
    const runRefresh = async () => {
      let raw;
      try {
        raw = await fetchPayload(options.payloadUrl, { fetchImpl });
      } catch (error) {
        return await failRefresh(error instanceof Error ? error : new Error(String(error)));
      }
      let selection;
      try {
        selection = selectTiers(raw, options.plan, options.workload);
      } catch (error) {
        return await failRefresh(error instanceof Error ? error : new Error(String(error)));
      }
      if (disposed) return { outcome: "skipped" };

      const hash = hashPayload(raw);
      const fetchedAt = new Date(now()).toISOString();
      const storedHash = metaMemory?.sha256 ?? null;

      // The unchanged fast path requires the selected tiers to be unchanged
      // and the live end state to match what was applied and verified. The
      // raw payload hash alone is not enough: a reload that failed after meta
      // was persisted must be retried, a later pass can overwrite a
      // successful apply, and an unrelated raw change (generated_at, other
      // plans, key order) must not force a no-op changed cycle. Only a
      // confirmed probe takes the fast path.
      const tiersUnchanged =
        currentTiers !== null && tiersKey(selection.tiers) === tiersKey(currentTiers);
      /** @type {string | null} */
      let probedHash = null;
      let alreadyApplied = false;
      if (
        currentTiers !== null &&
        (appliedHash === hash || storedHash === hash || tiersUnchanged)
      ) {
        probedHash = hash;
        alreadyApplied = await probeLastDesired(hash);
      }
      if (alreadyApplied && currentTiers !== null) {
        metaMemory = {
          fetchedAt,
          generatedAt: selection.generatedAt ?? metaMemory?.generatedAt ?? null,
          sha256: hash,
          lastError: null,
          lastAttemptAt: fetchedAt,
          failures: 0,
          payloadUrl: options.payloadUrl,
        };
        currentGeneratedAt = selection.generatedAt ?? currentGeneratedAt;
        appliedGeneratedAt = selection.generatedAt ?? appliedGeneratedAt;
        try {
          // Keep the stored payload consistent with meta.sha256: when the raw
          // payload changed (for example only generated_at), persist it too.
          // saveState writes payload before meta, so meta never points at an
          // unsaved payload.
          if (storedHash === hash) {
            await saveState(ctx.storage, directory, { meta: metaMemory });
          } else {
            await saveState(ctx.storage, directory, { payload: raw, meta: metaMemory });
          }
        } catch (error) {
          // The refresh itself succeeded; a stale fetchedAt only causes an early refetch.
          log(`${LOG_PREFIX} could not store cache metadata: ${errorMessage(error)}`);
        }
        if (!disposed) log(`${LOG_PREFIX} payload unchanged`);
        return { outcome: "unchanged" };
      }

      // Establish the applied baseline for the previous payload (startup
      // application may not have been verified yet) before diffing below.
      // Skip it when this cycle's unchanged probe already verified the same
      // stored payload: the post-reload verification is not deduped.
      if (appliedHash !== storedHash && probedHash !== storedHash) {
        await probeLastDesired(storedHash);
      }
      if (disposed) return { outcome: "skipped" };

      currentTiers = selection.tiers;
      resetUnavailableIfFilled(currentTiers);
      currentGeneratedAt = selection.generatedAt;
      metaMemory = {
        fetchedAt,
        generatedAt: selection.generatedAt,
        sha256: hash,
        lastError: null,
        lastAttemptAt: fetchedAt,
        failures: 0,
        payloadUrl: options.payloadUrl,
      };
      try {
        await saveState(ctx.storage, directory, { payload: raw, meta: metaMemory });
      } catch (error) {
        log(`${LOG_PREFIX} could not store payload: ${errorMessage(error)}`);
      }
      if (disposed) return { outcome: "skipped" };

      // Present ids can change without an intervening host pass, so ask the
      // host for a fresh list (defensively) and use it only for this
      // refresh-time desired map. lastPresentIds stays phase-2's snapshot:
      // the post-reload verification prefers the phase-2-recorded desired
      // state, generation-tagged.
      /** @type {string[]} */
      let presentIds = lastPresentIds;
      if (typeof ctx.agent.list === "function") {
        try {
          const listed = await ctx.agent.list();
          const rows = Array.isArray(listed)
            ? listed
            : Array.isArray(listed?.data)
              ? listed.data
              : null;
          if (rows !== null) {
            presentIds = rows.flatMap((/** @type {any} */ row) => {
              if (typeof row === "string") return [row];
              const id = row?.id;
              return typeof id === "string" ? [id] : [];
            });
          }
        } catch {
          // Keep the phase-2 snapshot.
        }
      }

      const desired = computeDesired({
        tiers: currentTiers,
        presentIds,
        gsdMode: options.gsd,
        profile: options.opencodeProfile,
        gsdProfile: options.gsdProfile,
        gsdTiers: options.gsdTiers,
        overrides: options.agents,
        defaultTier: options.defaultTier,
        onUnknown: noteUnknownGsd,
        onUnavailable: noteUnavailable,
      });
      const nextApplied = appliedFromDesired(desired);
      const diff = diffDesired(appliedMemory, nextApplied);

      let defaultChanged = diff.defaultChanged;
      if (options.defaultTier !== "off" && desired.defaultModel !== null) {
        try {
          const live = await ctx.model.default();
          const liveModel =
            live?.data && typeof live.data.providerID === "string"
              ? `${live.data.providerID}/${live.data.modelID}`
              : null;
          if (liveModel !== null && liveModel !== desired.defaultModel) {
            defaultChanged = true;
          }
        } catch (error) {
          // The applied-state comparison above remains authoritative.
          log(`${LOG_PREFIX} could not read the live default model: ${errorMessage(error)}`);
        }
      }

      try {
        if (!disposed && defaultChanged && options.defaultTier !== "off") {
          await ctx.model.reload();
        }
        if (!disposed && diff.agentsChanged) {
          await ctx.agent.reload();
        }
      } catch (error) {
        return await failRefresh(error instanceof Error ? error : new Error(String(error)));
      }
      if (disposed) return { outcome: "skipped" };

      // Verify the real end state after the reloads, outside the transforms.
      const verified = await verifyDesiredState(desired, hash);
      if (verified.confirmed) {
        appliedGeneratedAt = selection.generatedAt ?? appliedGeneratedAt;
      }
      if (disposed) return { outcome: "skipped" };

      try {
        await saveState(ctx.storage, directory, { applied: appliedMemory });
      } catch (error) {
        log(`${LOG_PREFIX} could not store applied state: ${errorMessage(error)}`);
      }
      log(
        `${LOG_PREFIX} refreshed plan=${options.plan} workload=${options.workload} ` +
          `heavy=${currentTiers.heavy} balanced=${currentTiers.balanced} ` +
          `light=${currentTiers.light} free=${currentTiers.free ?? "(none)"} ` +
          `agentsChanged=${diff.changedAgentIds.length}`,
      );
      return { outcome: "updated" };
    };

    /** @returns {Promise<{ outcome: string }>} */
    const refreshOnce = () => {
      if (inFlightRefresh !== null) return inFlightRefresh;
      inFlightRefresh = (async () => {
        try {
          return await runRefresh();
        } catch (error) {
          log(`${LOG_PREFIX} refresh failed: ${errorMessage(error)}`);
          return { outcome: "failed" };
        } finally {
          inFlightRefresh = null;
        }
      })();
      return inFlightRefresh;
    };

    // --- scheduling (design startup step 5) --------------------------------
    /**
     * Remaining un-jittered retry window when a recent failed attempt should
     * suppress the immediate startup fetch, else null. Only applies while a
     * usable cached payload can still be served.
     * @returns {number | null}
     */
    const startupRetryRemainingMs = () => {
      if (currentTiers === null || metaMemory === null) return null;
      if (!isCacheStale(metaMemory, intervalMs, now())) return null;
      if (metaMemory.lastError === null || metaMemory.lastAttemptAt === null) {
        return null;
      }
      const lastAttemptMs = Date.parse(metaMemory.lastAttemptAt);
      if (Number.isNaN(lastAttemptMs)) return null;
      const windowMs = failureRetryBaseMs(metaMemory.failures);
      const elapsedMs = Math.max(0, now() - lastAttemptMs);
      return elapsedMs < windowMs ? windowMs - elapsedMs : null;
    };

    const suppressedRetryMs = startupRetryRemainingMs();
    const cachedPayloadUrl = metaMemory?.payloadUrl ?? null;
    const urlMismatch =
      cachedPayloadUrl !== null && cachedPayloadUrl !== options.payloadUrl;
    if (urlMismatch && suppressedRetryMs === null) {
      log(
        `${LOG_PREFIX} cached payload came from ${cachedPayloadUrl}; ` +
          `refetching from ${options.payloadUrl}`,
      );
    }
    if (
      currentTiers === null ||
      metaMemory === null ||
      (suppressedRetryMs === null &&
        (isCacheStale(metaMemory, intervalMs, now()) ||
          urlMismatch ||
          cacheIntegrityFailed))
    ) {
      void refreshOnce().then((result) => {
        if (!disposed) armTimer(nextRefreshDelayMs(result));
      });
    } else {
      log(
        `${LOG_PREFIX} serving from cache (payload generated_at ${currentGeneratedAt ?? "unknown"}, ` +
          `plan=${options.plan} workload=${options.workload})`,
      );
      // A recent failed attempt is waited out with the un-jittered retry
      // window; otherwise wait for the cache to go stale.
      armTimer(suppressedRetryMs ?? cacheRemainingMs(metaMemory, intervalMs, now()));
      scheduleStartupVerification(metaMemory?.sha256 ?? null);
    }

    let cleanupDone = false;
    return async () => {
      if (cleanupDone) return;
      cleanupDone = true;
      disposed = true;
      clearTimer();
      if (startupVerifyTimer !== null) {
        clearTimeoutFn(startupVerifyTimer);
        startupVerifyTimer = null;
      }
      if (inFlightRefresh !== null) {
        try {
          await inFlightRefresh;
        } catch {
          // Refresh errors are already logged where they happened.
        }
      }
      if (startupVerifyPromise !== null) {
        try {
          await startupVerifyPromise;
        } catch {
          // Already logged where it happened.
        }
      }
      for (const registration of registrations) {
        try {
          const resolved = await registration;
          if (
            resolved &&
            typeof (/** @type {any} */ (resolved).dispose) === "function"
          ) {
            (/** @type {any} */ (resolved).dispose)();
          }
        } catch (error) {
          log(`${LOG_PREFIX} could not dispose a transform registration: ${errorMessage(error)}`);
        }
      }
    };
  },
};
