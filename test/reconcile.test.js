import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TIER_PROFILES,
  agentMatches,
  applyDesiredToEditor,
  appliedFromDesired,
  computeDesired,
  diffDesired,
  modelRef,
} from "../src/reconcile.js";

const TIERS = {
  heavy: "opencode-go/heavy-model",
  balanced: "opencode-go/balanced-model",
  light: "opencode-go/light-model",
  free: "opencode-go/free-model",
};

/**
 * Minimal editor double: Map-backed draft with list/get/update.
 * @param {Array<{ id: string, model?: { id: string, providerID: string }, mode?: string, description?: string }>} initial
 */
function fakeEditor(initial) {
  const draft = new Map(initial.map((agent) => [agent.id, { ...agent }]));
  /** @type {string[]} */
  const updates = [];
  return {
    updates,
    draft,
    list() {
      return [...draft.values()].map((agent) => ({ ...agent }));
    },
    /** @param {string} id */
    get(id) {
      const agent = draft.get(id);
      return agent ? { ...agent } : undefined;
    },
    /**
     * @param {string} id
     * @param {(agent: Record<string, unknown>) => void} mutate
     */
    update(id, mutate) {
      updates.push(id);
      const agent = draft.get(id) ?? { id };
      mutate(agent);
      draft.set(id, agent);
    },
  };
}

test("modelRef splits at the first slash", () => {
  assert.deepEqual(modelRef("opencode-go/minimax-m4"), {
    id: "minimax-m4",
    providerID: "opencode-go",
  });
  assert.deepEqual(modelRef("opencode-go/a/b"), {
    id: "a/b",
    providerID: "opencode-go",
  });
});

test("computeDesired creates the four tier profiles as primary agents", () => {
  const desired = computeDesired({ tiers: TIERS });
  assert.equal(desired.agents.size, 4);
  for (const profile of TIER_PROFILES) {
    const agent = desired.agents.get(profile.id);
    assert.ok(agent, profile.id);
    assert.equal(
      agent.model,
      TIERS[/** @type {keyof typeof TIERS} */ (profile.tier)],
    );
    assert.equal(agent.mode, "primary");
    assert.equal(agent.description, profile.description);
    assert.ok(agent.description.length > 0);
  }
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired default model follows defaultTier, and off disables it", () => {
  assert.equal(
    computeDesired({ tiers: TIERS, defaultTier: "heavy" }).defaultModel,
    TIERS.heavy,
  );
  assert.equal(
    computeDesired({ tiers: TIERS, defaultTier: "free" }).defaultModel,
    TIERS.free,
  );
  assert.equal(
    computeDesired({ tiers: TIERS, defaultTier: "off" }).defaultModel,
    null,
  );
});

test("computeDesired with no tiers is empty", () => {
  const desired = computeDesired({ tiers: null });
  assert.equal(desired.agents.size, 0);
  assert.equal(desired.defaultModel, null);
});

test("computeDesired maps present gsd agents and skips absent ones", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["build", "gsd-planner", "gsd-codebase-mapper"],
  });
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.heavy);
  assert.equal(desired.agents.get("gsd-codebase-mapper")?.model, TIERS.light);
  // GSD entries manage the model only.
  assert.equal(desired.agents.get("gsd-planner")?.mode, undefined);
  assert.equal(desired.agents.has("gsd-executor"), false);
});

test("computeDesired applies per-agent overrides last, including free", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-doc-classifier"],
    overrides: { "gsd-planner": "light", "gsd-doc-classifier": "free" },
  });
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.light);
  assert.equal(desired.agents.get("gsd-doc-classifier")?.model, TIERS.free);
});

test("computeDesired skips overrides for agents that are not present", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["build"],
    overrides: { "ghost-agent": "free" },
  });
  assert.equal(desired.agents.has("ghost-agent"), false);
});

test("computeDesired never defaults a gsd agent to free without an override", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-doc-classifier", "gsd-unknown-future"],
  });
  assert.equal(desired.agents.get("gsd-doc-classifier")?.model, TIERS.light);
  assert.equal(desired.agents.get("gsd-unknown-future")?.model, TIERS.balanced);
});

test("computeDesired with gsd off touches no gsd agents, even via override", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner"],
    gsdMode: "off",
    overrides: { "gsd-planner": "free" },
  });
  assert.equal(desired.agents.has("gsd-planner"), false);
});

test("computeDesired with gsdProfile budget shifts gsd agents but not tier profiles or default", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper", "gsd-future-thing"],
    gsdProfile: "budget",
  });
  // GSD agents shift one tier down: heavy -> balanced, standard -> light,
  // light -> free, unknown -> light.
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.balanced);
  assert.equal(desired.agents.get("gsd-executor")?.model, TIERS.light);
  assert.equal(desired.agents.get("gsd-codebase-mapper")?.model, TIERS.free);
  assert.equal(desired.agents.get("gsd-future-thing")?.model, TIERS.light);
  // The four ogmo-* tier profiles are completely unaffected.
  for (const profile of TIER_PROFILES) {
    assert.equal(
      desired.agents.get(profile.id)?.model,
      TIERS[/** @type {keyof typeof TIERS} */ (profile.tier)],
      profile.id,
    );
  }
  assert.equal(desired.agents.get("ogmo-heavy")?.model, TIERS.heavy);
  // The default model is completely unaffected.
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired with gsdTiers overrides gsd routing tiers but not tier profiles or default", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper"],
    gsdProfile: "standard",
    gsdTiers: { heavy: "light", light: "free" },
  });
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.light);
  assert.equal(desired.agents.get("gsd-executor")?.model, TIERS.balanced);
  assert.equal(desired.agents.get("gsd-codebase-mapper")?.model, TIERS.free);
  assert.equal(desired.agents.get("ogmo-heavy")?.model, TIERS.heavy);
  assert.equal(desired.agents.get("ogmo-balanced")?.model, TIERS.balanced);
  assert.equal(desired.agents.get("ogmo-light")?.model, TIERS.light);
  assert.equal(desired.agents.get("ogmo-free")?.model, TIERS.free);
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired with gsdProfile free maps all gsd agents to free but leaves tier profiles and default alone", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor"],
    gsdProfile: "free",
  });
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.free);
  assert.equal(desired.agents.get("gsd-executor")?.model, TIERS.free);
  assert.equal(desired.agents.get("ogmo-heavy")?.model, TIERS.heavy);
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired with profile budget shifts OpenCode tiers, default, and GSD via inheritance", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper", "gsd-future-thing"],
    profile: "budget",
  });
  // OpenCode tier agents: heavy -> balanced, balanced -> light, light -> free.
  assert.equal(desired.agents.get("ogmo-heavy")?.model, TIERS.balanced);
  assert.equal(desired.agents.get("ogmo-balanced")?.model, TIERS.light);
  assert.equal(desired.agents.get("ogmo-light")?.model, TIERS.free);
  assert.equal(desired.agents.get("ogmo-free")?.model, TIERS.free);
  // The default tier (`balanced`) resolves through the profile.
  assert.equal(desired.defaultModel, TIERS.light);
  // GSD inherits the shared profile when `gsdProfile` is not specified.
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.balanced);
  assert.equal(desired.agents.get("gsd-executor")?.model, TIERS.light);
  assert.equal(desired.agents.get("gsd-codebase-mapper")?.model, TIERS.free);
  assert.equal(desired.agents.get("gsd-future-thing")?.model, TIERS.light);
  for (const [agentId, agent] of desired.agents) {
    assert.notEqual(agent.model, TIERS.heavy, agentId);
  }
});

test("computeDesired lets gsdProfile select a different profile from the shared pool", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper"],
    profile: "budget",
    gsdProfile: "standard",
  });
  // OpenCode follows `profile: budget`.
  assert.equal(desired.agents.get("ogmo-heavy")?.model, TIERS.balanced);
  assert.equal(desired.defaultModel, TIERS.light);
  // GSD follows its own `gsdProfile: standard`.
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.heavy);
  assert.equal(desired.agents.get("gsd-executor")?.model, TIERS.balanced);
  assert.equal(desired.agents.get("gsd-codebase-mapper")?.model, TIERS.light);

  const onlyGsd = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper"],
    profile: "standard",
    gsdProfile: "free",
  });
  assert.equal(onlyGsd.agents.get("ogmo-heavy")?.model, TIERS.heavy);
  assert.equal(onlyGsd.defaultModel, TIERS.balanced);
  assert.equal(onlyGsd.agents.get("gsd-planner")?.model, TIERS.free);
  assert.equal(onlyGsd.agents.get("gsd-executor")?.model, TIERS.free);
  assert.equal(onlyGsd.agents.get("gsd-codebase-mapper")?.model, TIERS.free);
});

test("computeDesired resolves defaultTier through profile and supports the free profile", () => {
  assert.equal(
    computeDesired({ tiers: TIERS, profile: "budget", defaultTier: "heavy" }).defaultModel,
    TIERS.balanced,
  );
  assert.equal(
    computeDesired({ tiers: TIERS, profile: "budget", defaultTier: "free" }).defaultModel,
    TIERS.free,
  );
  assert.equal(
    computeDesired({ tiers: TIERS, profile: "budget", defaultTier: "off" }).defaultModel,
    null,
  );
  const free = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor"],
    profile: "free",
  });
  assert.equal(free.defaultModel, TIERS.free);
  for (const agentId of ["ogmo-heavy", "ogmo-balanced", "ogmo-light", "ogmo-free"]) {
    assert.equal(free.agents.get(agentId)?.model, TIERS.free, agentId);
  }
  assert.equal(free.agents.get("gsd-planner")?.model, TIERS.free);
  assert.equal(free.agents.get("gsd-executor")?.model, TIERS.free);
});

test("computeDesired explicit gsdTiers and agents overrides name final tiers and win over profile", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner"],
    profile: "budget",
    gsdProfile: "budget",
    gsdTiers: { heavy: "free" },
    overrides: { "ogmo-heavy": "heavy", "gsd-planner": "balanced" },
  });
  assert.equal(desired.agents.get("ogmo-heavy")?.model, TIERS.heavy);
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.balanced);
  assert.equal(desired.defaultModel, TIERS.light);

  const gsdTiersOnly = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner"],
    profile: "budget",
    gsdTiers: { heavy: "heavy" },
  });
  assert.equal(gsdTiersOnly.agents.get("gsd-planner")?.model, TIERS.heavy);
});

test("computeDesired with gsd off ignores gsd agents even with gsdProfile budget", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner"],
    gsdMode: "off",
    gsdProfile: "budget",
    gsdTiers: { heavy: "free" },
    overrides: { "gsd-planner": "free" },
  });
  assert.equal(desired.agents.has("gsd-planner"), false);
  // Tier profiles and the default still apply normally.
  assert.equal(desired.agents.get("ogmo-heavy")?.model, TIERS.heavy);
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired reports unknown gsd agents via onUnknown", () => {
  /** @type {string[]} */
  const unknown = [];
  computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-future"],
    onUnknown: (id) => unknown.push(id),
  });
  assert.deepEqual(unknown, ["gsd-future"]);
});

test("applyDesiredToEditor upserts absent tier agents as primary", () => {
  const editor = fakeEditor([]);
  const desired = computeDesired({ tiers: TIERS });
  const changed = applyDesiredToEditor(editor, desired.agents);
  assert.deepEqual(changed.sort(), TIER_PROFILES.map((p) => p.id).sort());
  const heavy = editor.draft.get("ogmo-heavy");
  assert.deepEqual(heavy?.model, { id: "heavy-model", providerID: "opencode-go" });
  assert.equal(heavy?.mode, "primary");
});

test("applyDesiredToEditor skips updates that already match model, mode, description", () => {
  const profile = TIER_PROFILES[1]; // balanced
  const editor = fakeEditor([
    {
      id: profile.id,
      model: { id: "balanced-model", providerID: "opencode-go" },
      mode: "primary",
      description: profile.description,
    },
  ]);
  const desired = computeDesired({ tiers: TIERS });
  applyDesiredToEditor(editor, desired.agents);
  assert.ok(!editor.updates.includes(profile.id));
  // The other three profiles still needed creating.
  assert.equal(editor.updates.length, 3);
});

test("applyDesiredToEditor updates when only the description differs", () => {
  const profile = TIER_PROFILES[0];
  const editor = fakeEditor([
    {
      id: profile.id,
      model: { id: "heavy-model", providerID: "opencode-go" },
      mode: "primary",
      description: "stale words",
    },
  ]);
  const desired = computeDesired({ tiers: TIERS });
  applyDesiredToEditor(editor, desired.agents);
  assert.ok(editor.updates.includes(profile.id));
  assert.equal(editor.draft.get(profile.id)?.description, profile.description);
});

test("applyDesiredToEditor skips a gsd agent whose model already matches", () => {
  const editor = fakeEditor([
    {
      id: "gsd-planner",
      model: { id: "heavy-model", providerID: "opencode-go" },
      mode: "subagent",
      description: "planner words",
    },
  ]);
  const desired = computeDesired({ tiers: TIERS, presentIds: ["gsd-planner"] });
  const changed = applyDesiredToEditor(editor, desired.agents);
  assert.ok(!changed.includes("gsd-planner"));
  // Mode/description of a gsd agent are not ours to manage.
  assert.equal(editor.draft.get("gsd-planner")?.mode, "subagent");
});

test("agentMatches handles string models defensively", () => {
  assert.equal(
    agentMatches({ model: "opencode-go/heavy-model" }, { model: TIERS.heavy }),
    true,
  );
  assert.equal(
    agentMatches({ model: "opencode-go/other" }, { model: TIERS.heavy }),
    false,
  );
  assert.equal(agentMatches(undefined, { model: TIERS.heavy }), false);
  assert.equal(agentMatches({}, { model: TIERS.heavy }), false);
});

test("diffDesired: unchanged map means no reloads", () => {
  const applied = appliedFromDesired(computeDesired({ tiers: TIERS }));
  const diff = diffDesired(applied, applied);
  assert.equal(diff.agentsChanged, false);
  assert.equal(diff.defaultChanged, false);
  assert.deepEqual(diff.changedAgentIds, []);
});

test("diffDesired: a changed tier model changes its agents and the default", () => {
  const before = appliedFromDesired(computeDesired({ tiers: TIERS }));
  const after = appliedFromDesired(
    computeDesired({ tiers: { ...TIERS, balanced: "opencode-go/new-balanced" } }),
  );
  const diff = diffDesired(before, after);
  assert.equal(diff.agentsChanged, true);
  assert.equal(diff.defaultChanged, true);
  assert.ok(diff.changedAgentIds.includes("ogmo-balanced"));
});

test("diffDesired: a free-only change does not change the default", () => {
  const before = appliedFromDesired(computeDesired({ tiers: TIERS }));
  const after = appliedFromDesired(
    computeDesired({ tiers: { ...TIERS, free: "opencode-go/new-free" } }),
  );
  const diff = diffDesired(before, after);
  assert.equal(diff.agentsChanged, true);
  assert.equal(diff.defaultChanged, false);
  assert.deepEqual(diff.changedAgentIds, ["ogmo-free"]);
});

test("diffDesired: an agent dropping out of desired counts as changed", () => {
  const before = {
    agents: { "ogmo-heavy": TIERS.heavy, "gsd-gone": TIERS.light },
    defaultModel: TIERS.balanced,
  };
  const after = { agents: { "ogmo-heavy": TIERS.heavy }, defaultModel: TIERS.balanced };
  const diff = diffDesired(before, after);
  assert.equal(diff.agentsChanged, true);
  assert.ok(diff.changedAgentIds.includes("gsd-gone"));
});
