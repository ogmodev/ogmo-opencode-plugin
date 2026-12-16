// GSD add-on: the bundled 36-agent table and tier mapping.
//
// Each GSD agent carries a routing tier (`heavy`, `standard`, or `light`).
// A GSD profile maps routing tiers to OGMO tiers: `standard` maps
// heavy -> heavy, standard -> balanced, light -> light (the historical
// default); `budget` maps every routing tier one down (heavy -> balanced,
// standard -> light, light -> free); `free` maps everything to `free`.
// `gsdTiers` overrides individual routing tiers on top of a profile, and
// per-agent overrides (`agents`) win last. Unknown `gsd-*` agents default
// via the profile's `standard` routing tier.

/**
 * The three GSD routing tiers.
 * @type {readonly string[]}
 */
export const GSD_ROUTING_TIERS = Object.freeze(["heavy", "standard", "light"]);

/**
 * Named GSD profiles: GSD routing tier -> OGMO tier.
 * @type {Readonly<Record<string, Readonly<Record<string, string>>>>}
 */
export const GSD_PROFILES = Object.freeze({
  standard: Object.freeze({ heavy: "heavy", standard: "balanced", light: "light" }),
  budget: Object.freeze({ heavy: "balanced", standard: "light", light: "free" }),
  free: Object.freeze({ heavy: "free", standard: "free", light: "free" }),
});

/**
 * @type {readonly string[]}
 */
export const GSD_PROFILE_NAMES = Object.freeze(Object.keys(GSD_PROFILES));

/**
 * Agent id -> GSD routing tier for every agent in the GSD model catalog.
 * This is the canonical table (9 heavy, 13 standard, 14 light);
 * `GSD_AGENT_TIERS` is derived from it under the `standard` profile.
 * @type {Readonly<Record<string, string>>}
 */
export const GSD_AGENT_ROUTING_TIERS = Object.freeze({
  "gsd-advisor-researcher": "standard",
  "gsd-ai-researcher": "standard",
  "gsd-assumptions-analyzer": "heavy",
  "gsd-behavior-verifier": "light",
  "gsd-code-fixer": "standard",
  "gsd-code-reviewer": "standard",
  "gsd-codebase-mapper": "light",
  "gsd-debug-session-manager": "heavy",
  "gsd-debugger": "heavy",
  "gsd-doc-classifier": "light",
  "gsd-doc-synthesizer": "standard",
  "gsd-doc-verifier": "light",
  "gsd-doc-writer": "standard",
  "gsd-dom-verifier": "light",
  "gsd-domain-researcher": "standard",
  "gsd-eval-auditor": "standard",
  "gsd-eval-planner": "heavy",
  "gsd-executor": "standard",
  "gsd-framework-selector": "heavy",
  "gsd-integration-checker": "light",
  "gsd-intel-updater": "light",
  "gsd-mempalace-curator": "light",
  "gsd-nyquist-auditor": "light",
  "gsd-pattern-mapper": "light",
  "gsd-phase-researcher": "standard",
  "gsd-plan-checker": "light",
  "gsd-planner": "heavy",
  "gsd-project-researcher": "standard",
  "gsd-research-synthesizer": "light",
  "gsd-roadmapper": "heavy",
  "gsd-security-auditor": "heavy",
  "gsd-ui-auditor": "light",
  "gsd-ui-checker": "light",
  "gsd-ui-researcher": "standard",
  "gsd-user-profiler": "heavy",
  "gsd-verifier": "standard",
});

/**
 * Agent id -> OGMO tier under the `standard` profile (the historical
 * default), derived from `GSD_AGENT_ROUTING_TIERS` so there is a single
 * source of truth.
 * @type {Readonly<Record<string, string>>}
 */
export const GSD_AGENT_TIERS = Object.freeze(
  Object.fromEntries(
    Object.entries(GSD_AGENT_ROUTING_TIERS).map(([agentId, routingTier]) => [
      agentId,
      GSD_PROFILES.standard[routingTier],
    ]),
  ),
);

/**
 * Resolves the effective routing-tier -> OGMO-tier map for a profile plus
 * optional per-routing-tier overrides. An unknown profile name falls back
 * to `standard`. Only own `heavy`/`standard`/`light` keys of `gsdTiers`
 * are overlaid, and only when defined.
 * @param {string} [profile]
 * @param {Record<string, string>} [gsdTiers]
 * @returns {{ heavy: string, standard: string, light: string }}
 */
export function resolveGsdTierMap(profile = "standard", gsdTiers = {}) {
  const base = Object.prototype.hasOwnProperty.call(GSD_PROFILES, profile)
    ? GSD_PROFILES[profile]
    : GSD_PROFILES.standard;
  /** @type {{ heavy: string, standard: string, light: string }} */
  const result = {
    heavy: base.heavy ?? "heavy",
    standard: base.standard ?? "balanced",
    light: base.light ?? "light",
  };
  const overlay = gsdTiers ?? {};
  if (Object.prototype.hasOwnProperty.call(overlay, "heavy") && overlay.heavy !== undefined) {
    result.heavy = overlay.heavy;
  }
  if (
    Object.prototype.hasOwnProperty.call(overlay, "standard") &&
    overlay.standard !== undefined
  ) {
    result.standard = overlay.standard;
  }
  if (Object.prototype.hasOwnProperty.call(overlay, "light") && overlay.light !== undefined) {
    result.light = overlay.light;
  }
  return result;
}

/**
 * @param {string} agentId
 * @returns {boolean}
 */
export function isGsdAgentId(agentId) {
  return agentId.startsWith("gsd-");
}

/**
 * Whether the GSD add-on applies for this pass.
 * @param {string} mode `"auto" | "on" | "off"`
 * @param {readonly string[]} presentIds
 * @returns {boolean}
 */
export function gsdEnabled(mode, presentIds) {
  if (mode === "off") return false;
  if (mode === "on") return true;
  return presentIds.some((id) => isGsdAgentId(id));
}

/**
 * Tier for one agent: per-agent override first, then the bundled table
 * mapped through `tierMap`, then the profile's `standard` tier for an
 * unknown `gsd-*` agent, otherwise null (not managed here).
 * @param {string} agentId
 * @param {Record<string, string>} [overrides]
 * @param {Readonly<Record<string, string>>} [tierMap]
 * @returns {string | null}
 */
export function resolveAgentTier(agentId, overrides = {}, tierMap = GSD_PROFILES.standard) {
  if (Object.prototype.hasOwnProperty.call(overrides, agentId)) {
    return overrides[agentId];
  }
  if (Object.prototype.hasOwnProperty.call(GSD_AGENT_ROUTING_TIERS, agentId)) {
    return tierMap[GSD_AGENT_ROUTING_TIERS[agentId]];
  }
  if (isGsdAgentId(agentId)) {
    return tierMap.standard;
  }
  return null;
}

/**
 * Desired tiers for the present `gsd-*` agents. Returns an empty object when
 * the add-on is disabled for this pass. Precedence: `profile` ->
 * `gsdTiers` -> per-agent `overrides` (consulted first, so they win last).
 * An explicit `tierMap` takes precedence over `profile`/`gsdTiers` when
 * given. `onUnknown` fires once per unknown `gsd-*` agent per call.
 * @param {readonly string[]} presentIds
 * @param {{ mode?: string, profile?: string, gsdTiers?: Record<string, string>, tierMap?: Readonly<Record<string, string>>, overrides?: Record<string, string>, onUnknown?: (agentId: string) => void }} [options]
 * @returns {Record<string, string>}
 */
export function computeGsdTiers(presentIds, options = {}) {
  const mode = options.mode ?? "auto";
  const profile = options.profile ?? "standard";
  const gsdTiers = options.gsdTiers ?? {};
  const overrides = options.overrides ?? {};
  const onUnknown = options.onUnknown ?? (() => {});
  /** @type {Readonly<Record<string, string>>} */
  const effectiveTierMap = options.tierMap ?? resolveGsdTierMap(profile, gsdTiers);
  /** @type {Record<string, string>} */
  const result = {};
  if (!gsdEnabled(mode, presentIds)) {
    return result;
  }
  for (const agentId of presentIds) {
    if (!isGsdAgentId(agentId)) continue;
    if (Object.prototype.hasOwnProperty.call(overrides, agentId)) {
      result[agentId] = overrides[agentId];
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(GSD_AGENT_ROUTING_TIERS, agentId)) {
      result[agentId] = effectiveTierMap[GSD_AGENT_ROUTING_TIERS[agentId]];
    } else {
      result[agentId] = effectiveTierMap.standard;
      onUnknown(agentId);
    }
  }
  return result;
}
