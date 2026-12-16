// Desired-state computation and idempotent application to the agent editor.
//
// The editor is the phase-2 transform draft: `list()` / `get(id)` read it and
// `update(id, mutate)` upserts into it. An update is skipped when everything
// this plugin manages for that agent (model, and mode/description for the tier
// profiles) already matches.

import { AGENT_PREFIX } from "./brand.js";
import { computeGsdTiers, isGsdAgentId, resolveProfileMap } from "./mapping.js";

/**
 * @typedef {{ id: string, providerID: string }} ModelRef
 * @typedef {{ model: string, mode?: string, description?: string }} DesiredAgent
 * @typedef {{ list: () => Array<Record<string, unknown>>, get?: (id: string) => Record<string, unknown> | undefined, update: (id: string, mutate: (agent: Record<string, unknown>) => void) => void }} AgentEditor
 * @typedef {{ agents: Map<string, DesiredAgent>, defaultModel: string | null }} DesiredState
 * @typedef {{ agents: Record<string, string>, defaultModel: string | null }} AppliedState
 */

/**
 * The four native tier profiles, in selection order.
 * @type {ReadonlyArray<{ tier: string, id: string, description: string }>}
 */
export const TIER_PROFILES = Object.freeze([
  {
    tier: "heavy",
    id: AGENT_PREFIX + "heavy",
    description:
      "Hardest work: multi-file architecture, deep debugging, complex refactors where quality matters more than latency or cost.",
  },
  {
    tier: "balanced",
    id: AGENT_PREFIX + "balanced",
    description:
      "Ordinary implementation work: feature slices, tests, and refactors with a clear specification. This is the default.",
  },
  {
    tier: "light",
    id: AGENT_PREFIX + "light",
    description:
      "Mechanical or high-volume work: renames, formatting, boilerplate, quick lookups, first-pass triage.",
  },
  {
    tier: "free",
    id: AGENT_PREFIX + "free",
    description:
      "Throwaway or exploratory zero-cost work, and a fallback when subscription quota is exhausted.",
  },
]);

const TIER_PROFILE_IDS = new Set(TIER_PROFILES.map((profile) => profile.id));

/**
 * Splits a payload model id at the first `/` into `{ id, providerID }`.
 * @param {string} modelId
 * @returns {ModelRef}
 */
export function modelRef(modelId) {
  const slash = modelId.indexOf("/");
  if (slash === -1) {
    return { id: modelId, providerID: "" };
  }
  return { id: modelId.slice(slash + 1), providerID: modelId.slice(0, slash) };
}

/**
 * Normalizes an editor agent model (object ref or `provider/id` string) to a ref.
 * @param {unknown} model
 * @returns {ModelRef | null}
 */
function normalizeRef(model) {
  if (typeof model === "string") {
    return model === "" ? null : modelRef(model);
  }
  if (typeof model === "object" && model !== null) {
    const record = /** @type {Record<string, unknown>} */ (model);
    if (typeof record.id === "string" && typeof record.providerID === "string") {
      return { id: record.id, providerID: record.providerID };
    }
  }
  return null;
}

/**
 * Whether an editor agent already matches everything managed for it.
 * @param {Record<string, unknown> | undefined} current
 * @param {DesiredAgent} want
 * @returns {boolean}
 */
export function agentMatches(current, want) {
  if (!current) return false;
  const wantRef = modelRef(want.model);
  const currentRef = normalizeRef(current.model);
  if (!currentRef) return false;
  if (currentRef.id !== wantRef.id || currentRef.providerID !== wantRef.providerID) {
    return false;
  }
  if (want.mode !== undefined && current.mode !== want.mode) return false;
  if (want.description !== undefined && current.description !== want.description) {
    return false;
  }
  return true;
}

/**
 * Computes the desired agent map and default model for one pass.
 * Order: tier profiles, then the GSD mapping, then per-agent overrides merged
 * last. `profile` maps the four `ogmo-*` tier profiles and `defaultTier`
 * through the shared profile pool; `gsdProfile`/`gsdTiers` select the GSD
 * mapping from the same pool. Explicit `gsdTiers`/`agents` entries name final
 * tiers and win last. Overrides apply only to agents present in this pass
 * (tier profiles count as present because this plugin creates them); with
 * `gsd: "off"`, `gsd-*` agents are never touched, not even via an override.
 * @param {{ tiers: Record<string, string> | null, presentIds?: readonly string[], gsdMode?: string, profile?: string, gsdProfile?: string, gsdTiers?: Record<string, string>, overrides?: Record<string, string>, defaultTier?: string, onUnknown?: (agentId: string) => void }} input
 * @returns {DesiredState}
 */
export function computeDesired(input) {
  /** @type {Map<string, DesiredAgent>} */
  const agents = new Map();
  const tiers = input.tiers;
  const profileMap = resolveProfileMap(input.profile);
  const defaultTier = input.defaultTier ?? "balanced";
  /** @type {string | null} */
  const defaultModel =
    tiers !== null && defaultTier !== "off"
      ? (tiers[profileMap[defaultTier] ?? defaultTier] ?? null)
      : null;
  if (tiers === null) {
    return { agents, defaultModel };
  }
  const presentIds = input.presentIds ?? [];
  const gsdMode = input.gsdMode ?? "auto";
  const overrides = input.overrides ?? {};

  for (const definition of TIER_PROFILES) {
    const effectiveTier = profileMap[definition.tier] ?? definition.tier;
    agents.set(definition.id, {
      model: tiers[effectiveTier],
      mode: "primary",
      description: definition.description,
    });
  }

  const gsdAgentTiers = computeGsdTiers(presentIds, {
    mode: gsdMode,
    profile: input.gsdProfile ?? input.profile,
    gsdTiers: input.gsdTiers,
    overrides,
    onUnknown: input.onUnknown,
  });
  for (const [agentId, tier] of Object.entries(gsdAgentTiers)) {
    agents.set(agentId, { model: tiers[tier] });
  }

  const present = new Set(presentIds);
  for (const [agentId, tier] of Object.entries(overrides)) {
    if (gsdMode === "off" && isGsdAgentId(agentId)) continue;
    if (!present.has(agentId) && !TIER_PROFILE_IDS.has(agentId)) continue;
    const model = tiers[tier];
    if (model === undefined) continue;
    const existing = agents.get(agentId);
    if (existing) {
      agents.set(agentId, { ...existing, model });
    } else {
      agents.set(agentId, { model });
    }
  }

  return { agents, defaultModel };
}

/**
 * Applies the desired agents to the editor, skipping upserts that already
 * match. Returns the ids actually updated.
 * @param {AgentEditor} editor
 * @param {Map<string, DesiredAgent>} desiredAgents
 * @param {(agentId: string, error: unknown) => void} [onGetError]
 * @returns {string[]}
 */
export function applyDesiredToEditor(editor, desiredAgents, onGetError) {
  /** @type {string[]} */
  const changed = [];
  for (const [agentId, want] of desiredAgents) {
    /** @type {Record<string, unknown> | undefined} */
    let current;
    try {
      current =
        typeof editor.get === "function"
          ? editor.get(agentId)
          : editor.list().find((agent) => agent.id === agentId);
    } catch (error) {
      // A thrown get is not proof the agent is absent; report it (the caller
      // logs once per agent) and keep the safe upsert below.
      onGetError?.(agentId, error);
      current = undefined;
    }
    if (agentMatches(current, want)) continue;
    const ref = modelRef(want.model);
    editor.update(agentId, (agent) => {
      agent.model = { id: ref.id, providerID: ref.providerID };
      if (want.mode !== undefined) agent.mode = want.mode;
      if (want.description !== undefined) agent.description = want.description;
    });
    changed.push(agentId);
  }
  return changed;
}

/**
 * @param {AppliedState | Map<string, string>} value
 * @returns {Map<string, string>}
 */
function toAgentModelMap(value) {
  if (value instanceof Map) return value;
  return new Map(Object.entries(value.agents ?? {}));
}

/**
 * Flattens a desired state to its persistable applied form.
 * @param {DesiredState} desired
 * @returns {AppliedState}
 */
export function appliedFromDesired(desired) {
  /** @type {Record<string, string>} */
  const agents = {};
  for (const [agentId, want] of desired.agents) {
    agents[agentId] = want.model;
  }
  return { agents, defaultModel: desired.defaultModel };
}

/**
 * Compares the previously applied state with the next desired state so the
 * caller reloads only the domains that changed.
 * @param {AppliedState} previous
 * @param {AppliedState} next
 * @returns {{ agentsChanged: boolean, defaultChanged: boolean, changedAgentIds: string[] }}
 */
export function diffDesired(previous, next) {
  const previousAgents = toAgentModelMap(previous);
  const nextAgents = toAgentModelMap(next);
  /** @type {string[]} */
  const changedAgentIds = [];
  for (const [agentId, model] of nextAgents) {
    if (previousAgents.get(agentId) !== model) {
      changedAgentIds.push(agentId);
    }
  }
  for (const agentId of previousAgents.keys()) {
    if (!nextAgents.has(agentId)) {
      changedAgentIds.push(agentId);
    }
  }
  return {
    agentsChanged: changedAgentIds.length > 0,
    defaultChanged: previous.defaultModel !== next.defaultModel,
    changedAgentIds,
  };
}
