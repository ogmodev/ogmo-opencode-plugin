import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUILD_PLAN_AGENT_IDS,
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

// The plugin must never create or update these agents any more.
const OGMO_TIER_AGENT_IDS = ["ogmo-heavy", "ogmo-balanced", "ogmo-light", "ogmo-free"];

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

/**
 * Asserts both built-in primaries carry `model`, model only, and that no
 * ogmo-* tier agent is present in the desired map.
 * @param {{ agents: Map<string, { model: string, mode?: string, description?: string }> }} desired
 * @param {string} model
 */
function assertBuildPlan(desired, model) {
  for (const agentId of BUILD_PLAN_AGENT_IDS) {
    const agent = desired.agents.get(agentId);
    assert.ok(agent, agentId);
    assert.equal(agent.model, model, agentId);
    // Only the model is managed on the built-ins.
    assert.equal(agent.mode, undefined, agentId);
    assert.equal(agent.description, undefined, agentId);
  }
  for (const agentId of OGMO_TIER_AGENT_IDS) {
    assert.equal(desired.agents.has(agentId), false, agentId);
  }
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

test("computeDesired sets build and plan to the balanced model under the standard profile", () => {
  const desired = computeDesired({ tiers: TIERS });
  assert.equal(desired.agents.size, 2);
  assertBuildPlan(desired, TIERS.balanced);
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired default model follows defaultTier, and off disables it and build/plan", () => {
  const heavy = computeDesired({ tiers: TIERS, defaultTier: "heavy" });
  assert.equal(heavy.defaultModel, TIERS.heavy);
  assertBuildPlan(heavy, TIERS.heavy);

  const free = computeDesired({ tiers: TIERS, defaultTier: "free" });
  assert.equal(free.defaultModel, TIERS.free);
  assertBuildPlan(free, TIERS.free);

  const off = computeDesired({ tiers: TIERS, defaultTier: "off" });
  assert.equal(off.defaultModel, null);
  assert.equal(off.agents.size, 0);
  assert.equal(off.agents.has("build"), false);
  assert.equal(off.agents.has("plan"), false);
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
  // build/plan are managed built-ins carrying the default-tier model.
  assertBuildPlan(desired, TIERS.balanced);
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

test("computeDesired lets build/plan overrides win last even when not listed present", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner"],
    overrides: { build: "heavy", plan: "light" },
  });
  assert.equal(desired.agents.get("build")?.model, TIERS.heavy);
  assert.equal(desired.agents.get("plan")?.model, TIERS.light);
  assert.equal(desired.agents.get("build")?.mode, undefined);
  assert.equal(desired.agents.get("plan")?.description, undefined);
});

test("computeDesired still applies an explicit build override when defaultTier is off", () => {
  // `off` disables the tier-derived model; an explicit per-agent override
  // names a final tier for a present agent and wins last, as before.
  const desired = computeDesired({
    tiers: TIERS,
    defaultTier: "off",
    overrides: { build: "heavy" },
  });
  assert.equal(desired.defaultModel, null);
  assert.equal(desired.agents.get("build")?.model, TIERS.heavy);
  assert.equal(desired.agents.has("plan"), false);
});

test("computeDesired skips overrides for agents that are not present", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["build"],
    overrides: { "ghost-agent": "free" },
  });
  assert.equal(desired.agents.has("ghost-agent"), false);
});

test("computeDesired never creates ogmo tier agents, even via an override naming one", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner"],
    overrides: { "ogmo-heavy": "heavy", "ogmo-balanced": "light" },
  });
  for (const agentId of OGMO_TIER_AGENT_IDS) {
    assert.equal(desired.agents.has(agentId), false, agentId);
  }
  assertBuildPlan(desired, TIERS.balanced);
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
  assertBuildPlan(desired, TIERS.balanced);
});

test("computeDesired with gsdProfile budget shifts gsd agents but not build/plan or default", () => {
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
  // build/plan and the default model are completely unaffected.
  assertBuildPlan(desired, TIERS.balanced);
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired with gsdTiers overrides gsd routing tiers but not build/plan or default", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper"],
    gsdProfile: "standard",
    gsdTiers: { heavy: "light", light: "free" },
  });
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.light);
  assert.equal(desired.agents.get("gsd-executor")?.model, TIERS.balanced);
  assert.equal(desired.agents.get("gsd-codebase-mapper")?.model, TIERS.free);
  assertBuildPlan(desired, TIERS.balanced);
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired with gsdProfile free maps all gsd agents to free but leaves build/plan and default alone", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor"],
    gsdProfile: "free",
  });
  assert.equal(desired.agents.get("gsd-planner")?.model, TIERS.free);
  assert.equal(desired.agents.get("gsd-executor")?.model, TIERS.free);
  assertBuildPlan(desired, TIERS.balanced);
  assert.equal(desired.defaultModel, TIERS.balanced);
});

test("computeDesired with profile budget shifts build/plan, default, and GSD via inheritance", () => {
  const desired = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper", "gsd-future-thing"],
    profile: "budget",
  });
  // build/plan: the default tier (`balanced`) resolves through the profile
  // to `light`.
  assertBuildPlan(desired, TIERS.light);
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
  // build/plan and the default follow `profile: budget` (balanced -> light).
  assertBuildPlan(desired, TIERS.light);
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
  assertBuildPlan(onlyGsd, TIERS.balanced);
  assert.equal(onlyGsd.defaultModel, TIERS.balanced);
  assert.equal(onlyGsd.agents.get("gsd-planner")?.model, TIERS.free);
  assert.equal(onlyGsd.agents.get("gsd-executor")?.model, TIERS.free);
  assert.equal(onlyGsd.agents.get("gsd-codebase-mapper")?.model, TIERS.free);
});

test("computeDesired resolves defaultTier through profile and supports the free profile", () => {
  const budgetHeavy = computeDesired({ tiers: TIERS, profile: "budget", defaultTier: "heavy" });
  assert.equal(budgetHeavy.defaultModel, TIERS.balanced);
  assertBuildPlan(budgetHeavy, TIERS.balanced);

  const budgetFree = computeDesired({ tiers: TIERS, profile: "budget", defaultTier: "free" });
  assert.equal(budgetFree.defaultModel, TIERS.free);
  assertBuildPlan(budgetFree, TIERS.free);

  const budgetOff = computeDesired({ tiers: TIERS, profile: "budget", defaultTier: "off" });
  assert.equal(budgetOff.defaultModel, null);
  assert.equal(budgetOff.agents.has("build"), false);
  assert.equal(budgetOff.agents.has("plan"), false);

  const free = computeDesired({
    tiers: TIERS,
    presentIds: ["gsd-planner", "gsd-executor"],
    profile: "free",
  });
  assert.equal(free.defaultModel, TIERS.free);
  assertBuildPlan(free, TIERS.free);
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
    overrides: { build: "heavy", "gsd-planner": "balanced" },
  });
  // build's override names the final heavy tier; plan keeps the
  // budget-resolved default-tier (balanced -> light) model.
  assert.equal(desired.agents.get("build")?.model, TIERS.heavy);
  assert.equal(desired.agents.get("plan")?.model, TIERS.light);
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
  // build/plan and the default still apply normally.
  assertBuildPlan(desired, TIERS.balanced);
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

test("applyDesiredToEditor upserts absent build/plan with the model only", () => {
  const editor = fakeEditor([]);
  const desired = computeDesired({ tiers: TIERS });
  const changed = applyDesiredToEditor(editor, desired.agents);
  assert.deepEqual(changed.sort(), [...BUILD_PLAN_AGENT_IDS].sort());
  const build = editor.draft.get("build");
  assert.deepEqual(build?.model, { id: "balanced-model", providerID: "opencode-go" });
  assert.equal(build?.mode, undefined);
  assert.equal(build?.description, undefined);
  assert.deepEqual(editor.draft.get("plan")?.model, {
    id: "balanced-model",
    providerID: "opencode-go",
  });
  for (const agentId of OGMO_TIER_AGENT_IDS) {
    assert.equal(editor.draft.has(agentId), false, agentId);
  }
});

test("applyDesiredToEditor preserves build mode and description and skips a matching model", () => {
  const editor = fakeEditor([
    {
      id: "build",
      model: { id: "balanced-model", providerID: "opencode-go" },
      mode: "primary",
      description: "The default agent.",
    },
  ]);
  const desired = computeDesired({ tiers: TIERS });
  applyDesiredToEditor(editor, desired.agents);
  assert.ok(!editor.updates.includes("build"));
  assert.equal(editor.draft.get("build")?.mode, "primary");
  assert.equal(editor.draft.get("build")?.description, "The default agent.");
  // plan was absent, so exactly one update (for plan) was needed.
  assert.deepEqual(editor.updates, ["plan"]);
});

test("agentMatches honours mode and description when the desired agent specifies them", () => {
  const current = {
    model: { id: "heavy-model", providerID: "opencode-go" },
    mode: "primary",
    description: "stale words",
  };
  assert.equal(
    agentMatches(current, {
      model: TIERS.heavy,
      mode: "primary",
      description: "fresh words",
    }),
    false,
  );
  assert.equal(
    agentMatches({ ...current, description: "fresh words" }, {
      model: TIERS.heavy,
      mode: "primary",
      description: "fresh words",
    }),
    true,
  );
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

test("diffDesired: a changed balanced model changes build/plan and the default", () => {
  const before = appliedFromDesired(computeDesired({ tiers: TIERS }));
  const after = appliedFromDesired(
    computeDesired({ tiers: { ...TIERS, balanced: "opencode-go/new-balanced" } }),
  );
  const diff = diffDesired(before, after);
  assert.equal(diff.agentsChanged, true);
  assert.equal(diff.defaultChanged, true);
  assert.deepEqual(diff.changedAgentIds, ["build", "plan"]);
});

test("diffDesired: a free-only change with no free consumers changes nothing", () => {
  const before = appliedFromDesired(computeDesired({ tiers: TIERS }));
  const after = appliedFromDesired(
    computeDesired({ tiers: { ...TIERS, free: "opencode-go/new-free" } }),
  );
  const diff = diffDesired(before, after);
  assert.equal(diff.agentsChanged, false);
  assert.equal(diff.defaultChanged, false);
  assert.deepEqual(diff.changedAgentIds, []);

  // With defaultTier free, build/plan (and the default) do consume it.
  const freeBefore = appliedFromDesired(
    computeDesired({ tiers: TIERS, defaultTier: "free" }),
  );
  const freeAfter = appliedFromDesired(
    computeDesired({
      tiers: { ...TIERS, free: "opencode-go/new-free" },
      defaultTier: "free",
    }),
  );
  const freeDiff = diffDesired(freeBefore, freeAfter);
  assert.equal(freeDiff.agentsChanged, true);
  assert.equal(freeDiff.defaultChanged, true);
  assert.deepEqual(freeDiff.changedAgentIds, ["build", "plan"]);
});

test("diffDesired: an agent dropping out of desired counts as changed", () => {
  const before = {
    agents: { build: TIERS.balanced, "gsd-gone": TIERS.light },
    defaultModel: TIERS.balanced,
  };
  const after = { agents: { build: TIERS.balanced }, defaultModel: TIERS.balanced };
  const diff = diffDesired(before, after);
  assert.equal(diff.agentsChanged, true);
  assert.ok(diff.changedAgentIds.includes("gsd-gone"));
});

test("computeDesired skips agents mapped to an empty free tier and calls onUnavailable", () => {
  /** @type {Array<[string, string]>} */
  const unavailable = [];
  const tiersNoFree = { ...TIERS, free: null };

  const budget = computeDesired({
    tiers: tiersNoFree,
    presentIds: ["gsd-planner", "gsd-executor", "gsd-codebase-mapper"],
    profile: "budget",
    onUnavailable: (agentId, tier) => unavailable.push([agentId, tier]),
  });
  assertBuildPlan(budget, TIERS.light);
  assert.equal(budget.defaultModel, TIERS.light);
  assert.equal(budget.agents.get("gsd-planner")?.model, TIERS.balanced);
  assert.equal(budget.agents.get("gsd-executor")?.model, TIERS.light);
  assert.equal(budget.agents.has("gsd-codebase-mapper"), false);
  assert.deepEqual(unavailable, [["gsd-codebase-mapper", "free"]]);

  /** @type {Array<[string, string]>} */
  const freeUnavailable = [];
  const allFree = computeDesired({
    tiers: tiersNoFree,
    presentIds: ["gsd-planner"],
    profile: "free",
    onUnavailable: (agentId, tier) => freeUnavailable.push([agentId, tier]),
  });
  assert.equal(allFree.defaultModel, null);
  assert.equal(allFree.agents.size, 0);
  assert.deepEqual(freeUnavailable, [
    ["default", "free"],
    ["build", "free"],
    ["plan", "free"],
    ["gsd-planner", "free"],
  ]);
});

test("computeDesired removes earlier mapping when an explicit override points at an empty free tier", () => {
  /** @type {Array<[string, string]>} */
  const unavailable = [];
  const desired = computeDesired({
    tiers: { ...TIERS, free: null },
    presentIds: ["gsd-planner"],
    overrides: { build: "free", "gsd-planner": "free" },
    onUnavailable: (agentId, tier) => unavailable.push([agentId, tier]),
  });
  assert.equal(desired.defaultModel, TIERS.balanced);
  assert.equal(desired.agents.has("build"), false);
  assert.equal(desired.agents.get("plan")?.model, TIERS.balanced);
  assert.equal(desired.agents.has("gsd-planner"), false);
  assert.deepEqual(unavailable, [
    ["build", "free"],
    ["gsd-planner", "free"],
  ]);
});
