// GSD add-on: the bundled 36-agent table and tier mapping.
//
// GSD routing tiers map heavy -> heavy, standard -> balanced, light -> light.
// The OGMO `free` tier is opt-in only (per-agent override); the default rule
// never selects it. Unknown `gsd-*` agents default to `balanced`.

/**
 * Agent id -> OGMO tier for every agent in the GSD model catalog.
 * @type {Readonly<Record<string, string>>}
 */
export const GSD_AGENT_TIERS = Object.freeze({
  "gsd-advisor-researcher": "balanced",
  "gsd-ai-researcher": "balanced",
  "gsd-assumptions-analyzer": "heavy",
  "gsd-behavior-verifier": "light",
  "gsd-code-fixer": "balanced",
  "gsd-code-reviewer": "balanced",
  "gsd-codebase-mapper": "light",
  "gsd-debug-session-manager": "heavy",
  "gsd-debugger": "heavy",
  "gsd-doc-classifier": "light",
  "gsd-doc-synthesizer": "balanced",
  "gsd-doc-verifier": "light",
  "gsd-doc-writer": "balanced",
  "gsd-dom-verifier": "light",
  "gsd-domain-researcher": "balanced",
  "gsd-eval-auditor": "balanced",
  "gsd-eval-planner": "heavy",
  "gsd-executor": "balanced",
  "gsd-framework-selector": "heavy",
  "gsd-integration-checker": "light",
  "gsd-intel-updater": "light",
  "gsd-mempalace-curator": "light",
  "gsd-nyquist-auditor": "light",
  "gsd-pattern-mapper": "light",
  "gsd-phase-researcher": "balanced",
  "gsd-plan-checker": "light",
  "gsd-planner": "heavy",
  "gsd-project-researcher": "balanced",
  "gsd-research-synthesizer": "light",
  "gsd-roadmapper": "heavy",
  "gsd-security-auditor": "heavy",
  "gsd-ui-auditor": "light",
  "gsd-ui-checker": "light",
  "gsd-ui-researcher": "balanced",
  "gsd-user-profiler": "heavy",
  "gsd-verifier": "balanced",
});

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
 * Tier for one agent: per-agent override first, then the bundled table, then
 * `balanced` for an unknown `gsd-*` agent, otherwise null (not managed here).
 * `free` is reachable only through an override.
 * @param {string} agentId
 * @param {Record<string, string>} [overrides]
 * @returns {string | null}
 */
export function resolveAgentTier(agentId, overrides = {}) {
  if (Object.prototype.hasOwnProperty.call(overrides, agentId)) {
    return overrides[agentId];
  }
  const tableTier = GSD_AGENT_TIERS[agentId];
  if (tableTier !== undefined) {
    return tableTier;
  }
  if (isGsdAgentId(agentId)) {
    return "balanced";
  }
  return null;
}

/**
 * Desired tiers for the present `gsd-*` agents. Returns an empty object when
 * the add-on is disabled for this pass. Overrides are merged last (handled by
 * consulting them before the table). `onUnknown` fires once per unknown
 * `gsd-*` agent per call.
 * @param {readonly string[]} presentIds
 * @param {{ mode?: string, overrides?: Record<string, string>, onUnknown?: (agentId: string) => void }} [options]
 * @returns {Record<string, string>}
 */
export function computeGsdTiers(presentIds, options = {}) {
  const mode = options.mode ?? "auto";
  const overrides = options.overrides ?? {};
  const onUnknown = options.onUnknown ?? (() => {});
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
    const tableTier = GSD_AGENT_TIERS[agentId];
    if (tableTier !== undefined) {
      result[agentId] = tableTier;
    } else {
      result[agentId] = "balanced";
      onUnknown(agentId);
    }
  }
  return result;
}
