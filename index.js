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
 * @returns {{ fetchedAt: string | null, generatedAt: string | null, sha256: string | null, lastError: string | null } | null}
 */
function normalizeMeta(value) {
  if (!isRecordValue(value)) return null;
  /** @param {unknown} field @returns {string | null} */
  const text = (field) => (typeof field === "string" ? field : null);
  return {
    fetchedAt: text(value.fetchedAt),
    generatedAt: text(value.generatedAt),
    sha256: text(value.sha256),
    lastError: text(value.lastError),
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
    /** @type {Record<string, string> | null} */
    let currentTiers = null;
    /** @type {string | null} */
    let currentGeneratedAt = null;
    /** @type {string[]} */
    let lastPresentIds = [];
    /** @type {{ agents: Record<string, string>, defaultModel: string | null }} */
    let appliedMemory = { agents: {}, defaultModel: null };
    /** @type {{ fetchedAt: string | null, generatedAt: string | null, sha256: string | null, lastError: string | null } | null} */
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
    const editorGetLogged = new Set();
    // The hash of the fetched payload whose desired state was last verified
    // end-to-end (outside the transforms). Kept separate from meta.sha256,
    // which records what was fetched/stored even if applying it failed.
    /** @type {string | null} */
    let appliedHash = null;
    // Desired state from the most recent phase-2 passes. Transforms record
    // intent here only; appliedMemory is updated solely from verification.
    /** @type {Map<string, { model: string, mode?: string, description?: string }> | null} */
    let lastDesiredAgents = null;
    /** @type {string | null | undefined} */
    let lastDesiredDefault = undefined;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let startupVerifyTimer = null;

    /** @param {string} agentId */
    const noteUnknownGsd = (agentId) => {
      if (unknownLogged.has(agentId)) return;
      unknownLogged.add(agentId);
      log(`${LOG_PREFIX} unknown gsd agent ${agentId}; defaulting to ${gsdTierMap.standard}`);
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
            `(meta sha256 does not match the stored payload)`,
        );
        metaMemory = {
          fetchedAt: metaMemory?.fetchedAt ?? null,
          generatedAt: metaMemory?.generatedAt ?? null,
          sha256: null,
          lastError: metaMemory?.lastError ?? null,
        };
      } else if (loaded.payload !== undefined && loaded.payload !== null) {
        try {
          const selection = selectTiers(loaded.payload, options.plan, options.workload);
          currentTiers = selection.tiers;
          currentGeneratedAt = selection.generatedAt;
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
            (defaultTierKey === null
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
              if (defaultModel === null) return;
              const ref = modelRef(defaultModel);
              editor2.default.set(ref.providerID, ref.id);
              lastDesiredDefault = defaultModel;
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
      const desiredAgents =
        lastDesiredAgents !== null && lastDesiredAgents.size > 0
          ? lastDesiredAgents
          : (hint?.agents ?? null);
      if (desiredAgents === null || desiredAgents.size === 0) {
        return { confirmed: false, mismatched: [] };
      }
      const desiredDefault =
        lastDesiredDefault !== undefined ? lastDesiredDefault : (hint?.defaultModel ?? null);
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
          } else if (liveModel !== null && !disposed) {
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
        } catch {
          // Unconfirmed, with no actual model to report. A failed
          // live-default read is already logged by the caller where it
          // matters to the diff.
        }
      }
      appliedMemory = { agents: confirmedAgents, defaultModel: confirmedDefault };
      const confirmed = mismatched.length === 0;
      if (confirmed && hashToMark !== null) {
        appliedHash = hashToMark;
      } else if (!confirmed && hashToMark !== null && appliedHash === hashToMark) {
        appliedHash = null;
      }
      if (!confirmed && verifyOpts.warnOnMismatch !== false && !disposed) {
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
      if (
        (lastDesiredAgents === null || lastDesiredAgents.size === 0) &&
        lastDesiredDefault === undefined
      ) {
        return false;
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
      startupVerifyTimer = setTimeout(() => {
        startupVerifyTimer = null;
        if (disposed || appliedHash === hash) return;
        void verifyDesiredState(null, hash).catch(() => {
          // Verification reads are guarded per agent; anything unexpected
          // here must never surface as an unhandled rejection.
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

    const armTimer = (/** @type {number} */ delayMs) => {
      clearTimer();
      if (disposed) return;
      timer = setTimeoutFn(() => {
        timer = null;
        void refreshOnce().then(() => {
          if (!disposed) armTimer(intervalMs);
        });
      }, delayMs);
      const handle = /** @type {{ unref?: () => void } | null} */ (timer);
      if (handle && typeof handle.unref === "function") {
        handle.unref();
      }
    };

    /**
     * @param {Error} error
     * @returns {{ outcome: string }}
     */
    const failRefresh = (error) => {
      const message = errorMessage(error);
      const generatedAt = currentGeneratedAt ?? metaMemory?.generatedAt ?? null;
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
      };
      saveState(ctx.storage, directory, { meta: metaMemory }).catch((storeError) => {
        log(`${LOG_PREFIX} could not store refresh error: ${errorMessage(storeError)}`);
      });
      return { outcome: "failed" };
    };

    /** @returns {Promise<{ outcome: string }>} */
    const runRefresh = async () => {
      let raw;
      try {
        raw = await fetchPayload(options.payloadUrl, { fetchImpl });
      } catch (error) {
        return failRefresh(error instanceof Error ? error : new Error(String(error)));
      }
      let selection;
      try {
        selection = selectTiers(raw, options.plan, options.workload);
      } catch (error) {
        return failRefresh(error instanceof Error ? error : new Error(String(error)));
      }
      if (disposed) return { outcome: "skipped" };

      const hash = hashPayload(raw);
      const fetchedAt = new Date(now()).toISOString();

      // The unchanged fast path requires the fetched payload to match what
      // was *applied and verified*, not only what meta recorded as fetched:
      // a reload that failed after meta was persisted must be retried.
      let alreadyApplied = appliedHash === hash;
      if (!alreadyApplied && metaMemory?.sha256 === hash && currentTiers !== null) {
        alreadyApplied = await probeLastDesired(hash);
      }
      if (alreadyApplied && currentTiers !== null) {
        metaMemory = {
          fetchedAt,
          generatedAt: selection.generatedAt ?? metaMemory?.generatedAt ?? null,
          sha256: hash,
          lastError: null,
        };
        try {
          await saveState(ctx.storage, directory, { meta: metaMemory });
        } catch (error) {
          // The refresh itself succeeded; a stale fetchedAt only causes an early refetch.
          log(`${LOG_PREFIX} could not store cache metadata: ${errorMessage(error)}`);
        }
        if (!disposed) log(`${LOG_PREFIX} payload unchanged`);
        return { outcome: "unchanged" };
      }

      // Establish the applied baseline for the previous payload (startup
      // application may not have been verified yet) before diffing below.
      if (appliedHash !== (metaMemory?.sha256 ?? null)) {
        await probeLastDesired(metaMemory?.sha256 ?? null);
      }
      if (disposed) return { outcome: "skipped" };

      currentTiers = selection.tiers;
      currentGeneratedAt = selection.generatedAt;
      metaMemory = {
        fetchedAt,
        generatedAt: selection.generatedAt,
        sha256: hash,
        lastError: null,
      };
      try {
        await saveState(ctx.storage, directory, { payload: raw, meta: metaMemory });
      } catch (error) {
        log(`${LOG_PREFIX} could not store payload: ${errorMessage(error)}`);
      }
      if (disposed) return { outcome: "skipped" };

      const desired = computeDesired({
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
        return failRefresh(error instanceof Error ? error : new Error(String(error)));
      }
      if (disposed) return { outcome: "skipped" };

      // Verify the real end state after the reloads, outside the transforms.
      await verifyDesiredState(desired, hash);
      if (disposed) return { outcome: "skipped" };

      try {
        await saveState(ctx.storage, directory, { applied: appliedMemory });
      } catch (error) {
        log(`${LOG_PREFIX} could not store applied state: ${errorMessage(error)}`);
      }
      log(
        `${LOG_PREFIX} refreshed plan=${options.plan} workload=${options.workload} ` +
          `heavy=${currentTiers.heavy} balanced=${currentTiers.balanced} ` +
          `light=${currentTiers.light} free=${currentTiers.free} ` +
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
    if (
      currentTiers === null ||
      metaMemory === null ||
      isCacheStale(metaMemory, intervalMs, now())
    ) {
      void refreshOnce().then(() => {
        if (!disposed) armTimer(intervalMs);
      });
    } else {
      log(
        `${LOG_PREFIX} serving from cache (payload generated_at ${currentGeneratedAt ?? "unknown"}, ` +
          `plan=${options.plan} workload=${options.workload})`,
      );
      armTimer(cacheRemainingMs(metaMemory, intervalMs, now()));
      scheduleStartupVerification(metaMemory?.sha256 ?? null);
    }

    let cleanupDone = false;
    return async () => {
      if (cleanupDone) return;
      cleanupDone = true;
      disposed = true;
      clearTimer();
      if (startupVerifyTimer !== null) {
        clearTimeout(startupVerifyTimer);
        startupVerifyTimer = null;
      }
      if (inFlightRefresh !== null) {
        try {
          await inFlightRefresh;
        } catch {
          // Refresh errors are already logged where they happened.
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
