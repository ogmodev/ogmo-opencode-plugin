// Setup/transform behaviour against a fake ctx that reproduces the real
// two-phase ordering. Assertions check observable outcomes (effective
// agents/default, reload counts, storage, logs), not just call counts.

import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "../index.js";
import { hashPayload, loadState, stateKeys } from "../src/state.js";
import { createFakeCtx } from "./fake-ctx.js";

const NOW = Date.parse("2026-01-01T12:00:00Z");
const FOUR_HOURS_MS = 4 * 3600 * 1000;
const GENERATED_AT = "2026-01-01T00:00:00Z";
const GENERATED_AT_B = "2026-01-02T00:00:00Z";

const TIERS_A = {
  heavy: "opencode-go/a-heavy",
  balanced: "opencode-go/a-balanced",
  light: "opencode-go/a-light",
  free: "opencode-go/a-free",
};
const TIERS_B = {
  heavy: "opencode-go/b-heavy",
  balanced: "opencode-go/b-balanced",
  light: "opencode-go/b-light",
  free: "opencode-go/b-free",
};

// The plugin must never create or update these agents any more.
const OGMO_TIER_AGENT_IDS = ["ogmo-heavy", "ogmo-balanced", "ogmo-light", "ogmo-free"];

/**
 * Asserts the built-in build and plan agents both carry the given model id.
 * @param {any} fake
 * @param {string} modelId
 */
function assertBuildPlan(fake, modelId) {
  assert.equal(fake.effectiveAgent("build")?.model?.id, modelId, "build model");
  assert.equal(fake.effectiveAgent("plan")?.model?.id, modelId, "plan model");
}

/**
 * @param {any} fake
 */
function assertNoOgmoTierAgents(fake) {
  for (const agentId of OGMO_TIER_AGENT_IDS) {
    assert.equal(fake.effectiveAgent(agentId), undefined, agentId);
  }
}

/**
 * @param {Record<string, string>} tiers
 * @param {string} [generatedAt]
 * @returns {any}
 */
function makePayload(tiers, generatedAt = GENERATED_AT) {
  const profile = () => ({ tiers, generated_at: generatedAt });
  return {
    schema_version: 1,
    generated_at: generatedAt,
    plans: {
      go: {
        tiers,
        generated_at: generatedAt,
        profiles: { general: profile(), engineering: profile(), fast: profile() },
      },
    },
  };
}

/**
 * @param {any} payload
 * @returns {(...args: any[]) => Promise<Response>}
 */
function fetchReturning(payload) {
  return async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
}

function deferred() {
  /** @type {(value: any) => void} */
  let resolveFn = () => {};
  /** @type {(reason?: unknown) => void} */
  let rejectFn = () => {};
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

async function flush(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Seeds ctx.storage with a cached payload/meta/applied triple.
 * @param {any} fake
 * @param {{ payload: any, fetchedAtMs: number, applied?: any, sha256?: string, meta?: Record<string, unknown> }} seed
 */
async function seedCache(fake, seed) {
  const keys = stateKeys(fake.ctx.location.directory);
  const meta = {
    fetchedAt: new Date(seed.fetchedAtMs).toISOString(),
    generatedAt: GENERATED_AT,
    sha256: seed.sha256 ?? hashPayload(seed.payload),
    lastError: null,
    ...seed.meta,
  };
  await fake.ctx.storage.set(keys.payload, seed.payload);
  await fake.ctx.storage.set(keys.meta, meta);
  if (seed.applied !== undefined) {
    await fake.ctx.storage.set(keys.applied, seed.applied);
  }
  return meta;
}

/**
 * Fake timers that capture callbacks and record unref/clear usage.
 */
function fakeTimers() {
  /** @type {Array<{ cb: () => void, ms: number, handle: any, unrefCalled: boolean }>} */
  const timers = [];
  /** @type {any[]} */
  const cleared = [];
  return {
    timers,
    cleared,
    /** @param {() => void} cb @param {number} ms */
    setTimeout(cb, ms) {
      /** @type {{ cb: () => void, ms: number, handle: any, unrefCalled: boolean }} */
      const entry = { cb, ms, handle: null, unrefCalled: false };
      entry.handle = {
        unref() {
          entry.unrefCalled = true;
        },
      };
      timers.push(entry);
      return entry.handle;
    },
    /** @param {any} handle */
    clearTimeout(handle) {
      cleared.push(handle);
    },
  };
}

/**
 * @param {any} [over]
 */
function baseDeps(over = {}) {
  /** @type {string[]} */
  const logs = [];
  return {
    logs,
    deps: {
      log: (/** @type {string} */ line) => logs.push(line),
      now: () => NOW,
      ...over,
    },
  };
}


test("setup registers nothing and logs one error when the v2 API is missing", async () => {
  const fake = createFakeCtx();
  delete fake.ctx.storage;
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  assert.equal(typeof cleanup, "function");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[ogmo\] /);
  assert.match(logs[0], /unsupported OpenCode version/);
  assert.equal(fake.records.registrationsMade.agent, 0);
  assert.equal(fake.records.registrationsMade.model, 0);
  await cleanup();
});

test("invalid options log one line and register nothing", async () => {
  const fake = createFakeCtx({ options: { plan: "enterprise" } });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  const invalid = logs.filter((line) => line.includes("invalid options"));
  assert.equal(invalid.length, 1);
  assert.match(invalid[0], /plan/);
  assert.equal(fake.records.registrationsMade.agent, 0);
  assert.equal(fake.records.registrationsMade.model, 0);
  await cleanup();
});

test("unknown option keys warn but do not block registration", async () => {
  const fake = createFakeCtx({
    options: { bogus: true },
    loadedAgents: [],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  assert.ok(logs.some((line) => /unknown option\(s\): bogus/.test(line)));
  assert.ok(fake.records.registrationsMade.agent >= 1);
  await fake.settle();
  assertBuildPlan(fake, "a-balanced");
  await cleanup();
});

test("enabled:false registers no transforms and no timer", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx({ options: { enabled: false } });
  const { deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      throw new Error("must not fetch");
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  assert.equal(fake.records.registrationsMade.agent, 0);
  assert.equal(fake.records.registrationsMade.model, 0);
  assert.equal(timers.timers.length, 0);
  await cleanup();
});

test("fresh cache is served without fetching and the timer waits the remainder", async () => {
  const timers = fakeTimers();
  let fetchCalls = 0;
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
      { id: "gsd-codebase-mapper", model: "stale/mapper-old", mode: "subagent", description: "Mapper" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 5000 });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      fetchCalls += 1;
      return fetchReturning(makePayload(TIERS_B))();
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  assert.equal(fetchCalls, 0);
  assert.ok(logs.some((line) => line.includes("serving from cache")));
  assert.equal(timers.timers.length, 2);
  assert.equal(timers.timers[0].ms, FOUR_HOURS_MS - 5000);
  assert.equal(timers.timers[0].unrefCalled, true);
  // The one-shot startup verification is scheduled on the same timer seam.
  assert.equal(timers.timers[1].ms, 150);

  await fake.settle();
  // build/plan (standard profile, balanced default tier) carry the balanced
  // model; their built-in mode and description are preserved.
  assertBuildPlan(fake, "a-balanced");
  assert.equal(fake.effectiveAgent("build")?.model?.providerID, "opencode-go");
  assert.equal(fake.effectiveAgent("build")?.mode, "primary");
  assert.equal(fake.effectiveAgent("build")?.description, "The default agent.");
  assert.equal(fake.effectiveAgent("plan")?.mode, "primary");
  assert.equal(fake.effectiveAgent("plan")?.description, "Plan agent.");
  assertNoOgmoTierAgents(fake);
  // GSD mapping: planner heavy, mapper light.
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-heavy");
  assert.equal(fake.effectiveAgent("gsd-codebase-mapper")?.model?.id, "a-light");
  // Default model comes from the balanced tier.
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  assert.ok(logs.some((line) => line.includes(`default model set to ${TIERS_A.balanced}`)));

  await cleanup();
  assert.ok(timers.cleared.includes(timers.timers[0].handle));
  assert.ok(fake.records.disposeCalls.length >= 2);
});

test("cleanup awaits an in-flight startup verification", async () => {
  const timers = fakeTimers();
  const gate = deferred();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      throw new Error("must not fetch");
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  const originalAgentGet = fake.ctx.agent.get;
  let firstGet = true;
  fake.ctx.agent.get = async (/** @type {any} */ input) => {
    if (firstGet) {
      firstGet = false;
      await gate.promise;
    }
    return originalAgentGet(input);
  };

  const startupVerify = timers.timers.find((entry) => entry.ms === 150);
  assert.ok(startupVerify, "startup verification is scheduled");
  startupVerify.cb();
  await flush(2);

  let cleaned = false;
  const cleanupPromise = cleanup().then(() => {
    cleaned = true;
  });
  await flush(2);
  assert.equal(cleaned, false, "cleanup must wait for the startup verification");

  gate.resolve(undefined);
  await cleanupPromise;
  assert.equal(cleaned, true);
});

test("startup verification is skipped when a refresh already verified the hash", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  const payloadA = makePayload(TIERS_A);
  await seedCache(fake, { payload: payloadA, fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(payloadA),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  let agentGetCalls = 0;
  const originalAgentGet = fake.ctx.agent.get;
  fake.ctx.agent.get = async (/** @type {any} */ input) => {
    agentGetCalls += 1;
    return originalAgentGet(input);
  };

  // An unchanged refresh verifies payload A and records it as verified.
  timers.timers[0].cb();
  await flush(10);
  const callsAfterRefresh = agentGetCalls;
  assert.ok(callsAfterRefresh > 0);

  // The 150ms startup verification for the same hash is now skipped.
  const startupVerify = timers.timers.find((entry) => entry.ms === 150);
  assert.ok(startupVerify, "startup verification is scheduled");
  startupVerify.cb();
  await flush(10);
  assert.equal(agentGetCalls, callsAfterRefresh);
  await cleanup();
});

test("a cached payload from a different URL is refetched while its tiers are served", async () => {
  const fake = createFakeCtx();
  const payloadA = makePayload(TIERS_A);
  await seedCache(fake, {
    payload: payloadA,
    fetchedAtMs: NOW - 1000,
    meta: { payloadUrl: "https://old.example/select.json" },
  });
  let fetchCalls = 0;
  const { logs, deps } = baseDeps({
    fetchImpl: async () => {
      fetchCalls += 1;
      return fetchReturning(payloadA)();
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(10);
  // The cache is fresh, but its payload came from another URL.
  assert.equal(fetchCalls, 1);
  assert.ok(
    logs.some(
      (line) =>
        line.includes("cached payload came from https://old.example/select.json") &&
        line.includes("refetching from https://ogmo.dev/ogmo/select.json"),
    ),
    logs.join("\n"),
  );
  await fake.settle();
  assertBuildPlan(fake, "a-balanced");
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(
    /** @type {any} */ (stored.meta)?.payloadUrl,
    "https://ogmo.dev/ogmo/select.json",
  );
  await cleanup();
});

test("phase 1 sees only built-ins; phase 2 sees loaded agents (two-phase ordering)", async () => {
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-probe", model: "provider-d/model-d", mode: "subagent", description: "Probe" },
      { id: "probe-agent", model: "provider-a/model-a", mode: "subagent", description: "Probe agent" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  const agentPasses = fake.records.passRecords.filter(
    (/** @type {any} */ r) => r.domain === "agent",
  );
  const firstCallback = agentPasses.find(
    (/** @type {any} */ r) => r.pass === 1 && r.callbackIndex === 0,
  );
  const secondCallback = agentPasses.find(
    (/** @type {any} */ r) => r.pass === 1 && r.callbackIndex === 1,
  );
  assert.ok(firstCallback, "phase 1 ran");
  assert.ok(!firstCallback.ids.includes("gsd-probe"), "phase 1 must not see loaded agents");
  assert.ok(secondCallback, "phase 2 ran");
  assert.ok(secondCallback.ids.includes("gsd-probe"), "phase 2 must see loaded agents");

  // Unknown gsd agent defaults to balanced with exactly one log line.
  assert.equal(fake.effectiveAgent("gsd-probe")?.model?.id, "a-balanced");
  const unknownLines = logs.filter((line) => line.includes("unknown gsd agent gsd-probe"));
  assert.equal(unknownLines.length, 1);
  // Non-managed loaded agents are untouched.
  assert.equal(fake.effectiveAgent("probe-agent")?.model?.id, "model-a");
  await cleanup();
});

test("defaultTier off registers no model transform and leaves the default and build/plan alone", async () => {
  const fake = createFakeCtx({
    options: { defaultTier: "off" },
    loadedAgents: [
      { id: "build", model: "stale/build-old", mode: "primary", description: "The default agent." },
      { id: "plan", model: "stale/plan-old", mode: "primary", description: "Plan agent." },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  assert.equal(fake.records.registrationsMade.model, 0);
  assert.ok(fake.records.registrationsMade.agent >= 1);
  await fake.settle();
  assert.equal(fake.effectiveDefaultString(), null);
  // build/plan models are untouched when the tier-derived model is off.
  assert.equal(fake.effectiveAgent("build")?.model?.id, "build-old");
  assert.equal(fake.effectiveAgent("build")?.model?.providerID, "stale");
  assert.equal(fake.effectiveAgent("plan")?.model?.id, "plan-old");
  assert.equal(fake.effectiveAgent("plan")?.model?.providerID, "stale");
  assertNoOgmoTierAgents(fake);
  await cleanup();
});

test("defaultTier off with no gsd agents still takes the unchanged fast path", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx({ options: { defaultTier: "off", gsd: "off" } });
  await seedCache(fake, {
    payload: makePayload(TIERS_A),
    fetchedAtMs: NOW - FOUR_HOURS_MS - 1000,
  });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(makePayload(TIERS_A)),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  await flush(10);

  assert.ok(logs.some((line) => line.includes("payload unchanged")), logs.join("\n"));
  assert.equal(fake.records.reloadCounts.model, 0);
  assert.equal(fake.records.reloadCounts.agent, 0);
  assert.equal(fake.effectiveAgent("build")?.model, undefined);

  // A second identical cycle stays on the fast path too.
  timers.timers[timers.timers.length - 1].cb();
  await flush(10);
  assert.equal(
    logs.filter((line) => line.includes("payload unchanged")).length,
    2,
    logs.join("\n"),
  );
  assert.equal(fake.records.reloadCounts.model, 0);
  assert.equal(fake.records.reloadCounts.agent, 0);
  await cleanup();
});

test("gsd off leaves gsd agents untouched", async () => {
  const fake = createFakeCtx({
    options: { gsd: "off" },
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "planner-old");
  assertBuildPlan(fake, "a-balanced");
  await cleanup();
});

test("gsd on with no gsd agents present logs a notice", async () => {
  const fake = createFakeCtx({ options: { gsd: "on" } });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.ok(logs.some((line) => line.includes("gsd:on but no gsd-* agents present")));
  await cleanup();
});

test("per-agent overrides apply (free only via override) and absent agents are skipped", async () => {
  const fake = createFakeCtx({
    options: { agents: { "gsd-doc-classifier": "free", ghost: "free" } },
    loadedAgents: [
      { id: "gsd-doc-classifier", model: "stale/doc-old", mode: "subagent", description: "Doc" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.equal(fake.effectiveAgent("gsd-doc-classifier")?.model?.id, "a-free");
  assert.equal(fake.effectiveAgent("ghost"), undefined);
  await cleanup();
});

test("profile budget applies the shared profile to OpenCode and GSD together", async () => {
  const fake = createFakeCtx({
    options: { profile: "budget" },
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
      { id: "gsd-executor", model: "stale/executor-old", mode: "subagent", description: "Executor" },
      {
        id: "gsd-codebase-mapper",
        model: "stale/mapper-old",
        mode: "subagent",
        description: "Mapper",
      },
      { id: "gsd-future", model: "stale/future-old", mode: "subagent", description: "Future" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  // build/plan carry the default-tier model: balanced resolves through the
  // budget profile to light.
  assertBuildPlan(fake, "a-light");
  assertNoOgmoTierAgents(fake);
  // The default tier (balanced) resolves through the profile to light.
  assert.equal(fake.effectiveDefaultString(), TIERS_A.light);
  // GSD inherits the same profile and shifts down identically.
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-executor")?.model?.id, "a-light");
  assert.equal(fake.effectiveAgent("gsd-codebase-mapper")?.model?.id, "a-free");
  assert.equal(fake.effectiveAgent("gsd-future")?.model?.id, "a-light");
  const unknownLines = logs.filter((line) => line.includes("unknown gsd agent gsd-future"));
  assert.equal(unknownLines.length, 1, logs.join("\n"));
  assert.ok(unknownLines[0].includes("defaulting to light"), unknownLines[0]);
  assert.ok(
    logs.some((line) => line.includes("default model set to") && line.includes("balanced -> light")),
    logs.join("\n"),
  );
  for (const agentId of [
    "build",
    "plan",
    "gsd-planner",
    "gsd-executor",
    "gsd-codebase-mapper",
    "gsd-future",
  ]) {
    assert.notEqual(fake.effectiveAgent(agentId)?.model?.id, "a-heavy", agentId);
  }
  await cleanup();
});

test("opencodeProfile and gsdProfile override profile independently", async () => {
  const fake = createFakeCtx({
    options: { profile: "budget", opencodeProfile: "standard", gsdProfile: "free" },
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
      { id: "gsd-executor", model: "stale/executor-old", mode: "subagent", description: "Executor" },
      {
        id: "gsd-codebase-mapper",
        model: "stale/mapper-old",
        mode: "subagent",
        description: "Mapper",
      },
      { id: "gsd-future", model: "stale/future-old", mode: "subagent", description: "Future" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  // OpenCode follows its explicit `standard` override.
  assertBuildPlan(fake, "a-balanced");
  assertNoOgmoTierAgents(fake);
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  // GSD follows its explicit `free` override.
  for (const agentId of ["gsd-planner", "gsd-executor", "gsd-codebase-mapper", "gsd-future"]) {
    assert.equal(fake.effectiveAgent(agentId)?.model?.id, "a-free", agentId);
  }
  const unknownLines = logs.filter((line) => line.includes("unknown gsd agent gsd-future"));
  assert.equal(unknownLines.length, 1, logs.join("\n"));
  assert.ok(unknownLines[0].includes("defaulting to free"), unknownLines[0]);
  await cleanup();
});

test("gsdProfile budget maps gsd agents one tier down without touching build/plan or the default", async () => {
  const fake = createFakeCtx({
    options: { gsdProfile: "budget" },
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
      { id: "gsd-executor", model: "stale/executor-old", mode: "subagent", description: "Executor" },
      {
        id: "gsd-codebase-mapper",
        model: "stale/mapper-old",
        mode: "subagent",
        description: "Mapper",
      },
      { id: "gsd-future", model: "stale/future-old", mode: "subagent", description: "Future" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  // budget: heavy -> balanced, standard -> light, light -> free, unknown -> light.
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-executor")?.model?.id, "a-light");
  assert.equal(fake.effectiveAgent("gsd-codebase-mapper")?.model?.id, "a-free");
  assert.equal(fake.effectiveAgent("gsd-future")?.model?.id, "a-light");
  const unknownLines = logs.filter((line) => line.includes("unknown gsd agent gsd-future"));
  assert.equal(unknownLines.length, 1, logs.join("\n"));
  assert.ok(unknownLines[0].includes("defaulting to light"), unknownLines[0]);
  // build/plan and the default model are unaffected.
  assertBuildPlan(fake, "a-balanced");
  assertNoOgmoTierAgents(fake);
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  await cleanup();
});

test("gsdTiers partial override applies on top of the standard profile without touching build/plan or the default", async () => {
  const fake = createFakeCtx({
    options: { gsdTiers: { heavy: "balanced", light: "free" } },
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
      { id: "gsd-executor", model: "stale/executor-old", mode: "subagent", description: "Executor" },
      {
        id: "gsd-codebase-mapper",
        model: "stale/mapper-old",
        mode: "subagent",
        description: "Mapper",
      },
      { id: "gsd-future", model: "stale/future-old", mode: "subagent", description: "Future" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  // heavy -> balanced (overridden), standard -> balanced (standard profile),
  // light -> free (overridden), unknown -> standard tier -> balanced.
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-executor")?.model?.id, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-codebase-mapper")?.model?.id, "a-free");
  assert.equal(fake.effectiveAgent("gsd-future")?.model?.id, "a-balanced");
  const unknownLines = logs.filter((line) => line.includes("unknown gsd agent gsd-future"));
  assert.equal(unknownLines.length, 1, logs.join("\n"));
  assert.ok(unknownLines[0].includes("defaulting to balanced"), unknownLines[0]);
  assertBuildPlan(fake, "a-balanced");
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  await cleanup();
});

test("an already-matching build model is not updated again (idempotence)", async () => {
  const fake = createFakeCtx({
    loadedAgents: [
      {
        id: "build",
        model: TIERS_A.balanced,
        mode: "primary",
        description: "The default agent.",
      },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.equal(fake.updatesFor("build", 1), 0);
  assert.ok(fake.updatesFor("plan", 1) >= 1);
  assertBuildPlan(fake, "a-balanced");
  assertNoOgmoTierAgents(fake);
  await cleanup();
});

test("profile free sets build and plan to the free model", async () => {
  const fake = createFakeCtx({
    options: { profile: "free" },
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assertBuildPlan(fake, "a-free");
  assertNoOgmoTierAgents(fake);
  assert.equal(fake.effectiveDefaultString(), TIERS_A.free);
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-free");
  await cleanup();
});

test("per-agent overrides for build and plan win last over the tier-derived model", async () => {
  const fake = createFakeCtx({
    options: { agents: { build: "heavy", plan: "light" } },
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.equal(fake.effectiveAgent("build")?.model?.id, "a-heavy");
  assert.equal(fake.effectiveAgent("plan")?.model?.id, "a-light");
  // The default model still follows defaultTier, unaffected by the overrides.
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  assertNoOgmoTierAgents(fake);
  await cleanup();
});

test("no cache: first pass keeps models, refresh applies via reload and stores cache", async () => {
  const gate = deferred();
  let fetchCalls = 0;
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  const { logs, deps } = baseDeps({
    fetchImpl: () => {
      fetchCalls += 1;
      return gate.promise;
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(2);
  assert.equal(fetchCalls, 1);
  await fake.settle();
  assert.ok(
    logs.some((line) =>
      line.includes("no cached payload yet; keeping existing models until the first refresh"),
    ),
  );
  assert.equal(fake.effectiveAgent("build")?.model, undefined);
  assert.equal(fake.effectiveAgent("plan")?.model, undefined);
  assertNoOgmoTierAgents(fake);
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "planner-old");

  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_B)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();
  assert.ok(fake.records.reloadCounts.agent >= 1);
  assert.ok(fake.records.reloadCounts.model >= 1);
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.equal(fake.effectiveDefaultString(), TIERS_B.balanced);

  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(
    /** @type {any} */ (stored.payload)?.plans?.go?.tiers?.heavy,
    TIERS_B.heavy,
  );
  assert.equal(
    /** @type {any} */ (stored.meta)?.sha256,
    hashPayload(makePayload(TIERS_B)),
  );
  assert.ok(logs.some((line) => line.includes("refreshed plan=go workload=general")));
  await cleanup();
});

test("stale cache with an unchanged payload performs no reloads", async () => {
  const gate = deferred();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const { logs, deps } = baseDeps({ fetchImpl: () => gate.promise });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assertBuildPlan(fake, "a-balanced");

  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_A)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();
  assert.ok(logs.some((line) => line.includes("payload unchanged")));
  assert.equal(fake.records.reloadCounts.agent, 0);
  assert.equal(fake.records.reloadCounts.model, 0);
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  // fetchedAt advanced to the (injected) refresh time.
  assert.equal(
    /** @type {any} */ (stored.meta)?.fetchedAt,
    new Date(NOW).toISOString(),
  );
  await cleanup();
});

test("a tiers-equal payload with a different raw hash takes the unchanged fast path", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  const payloadA = makePayload(TIERS_A);
  const payloadTiersEqual = makePayload(TIERS_A, GENERATED_AT_B);
  await seedCache(fake, { payload: payloadA, fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(payloadTiersEqual),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  timers.timers[0].cb();
  await flush(10);
  assert.equal(fake.records.reloadCounts.agent, 0);
  assert.equal(fake.records.reloadCounts.model, 0);
  assert.ok(logs.some((line) => line.includes("payload unchanged")), logs.join("\n"));
  assert.ok(!logs.some((line) => line.includes("refreshed plan=")), logs.join("\n"));
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(/** @type {any} */ (stored.meta)?.sha256, hashPayload(payloadTiersEqual));
  // The newly fetched payload is persisted alongside the new meta hash.
  assert.equal(
    /** @type {any} */ (stored.payload)?.plans?.go?.generated_at,
    GENERATED_AT_B,
  );
  await cleanup();
});

test("an unchanged payload probes live state and reloads when an agent drifted", async () => {
  const timers = fakeTimers();
  const payloadA = makePayload(TIERS_A);
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: payloadA, fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(payloadA),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  // One unchanged refresh probes the live state and marks the payload applied.
  timers.timers[0].cb();
  await flush();
  assert.ok(logs.some((line) => line.includes("payload unchanged")), logs.join("\n"));
  assert.equal(fake.records.reloadCounts.agent, 0);

  // Post-apply drift: the planner now reads back a different model.
  const originalAgentGet = fake.ctx.agent.get;
  fake.ctx.agent.get = async (/** @type {any} */ input) => {
    const result = await originalAgentGet(input);
    return input.agentID === "gsd-planner"
      ? { data: { ...result.data, model: { id: "drifted", providerID: "evil" } } }
      : result;
  };

  // The next refresh with the same payload must not take the fast path: it
  // reloads the agent domain and the post-reload verification warns.
  const timerEntry = timers.timers[timers.timers.length - 1];
  assert.ok(timerEntry, "a follow-up timer is armed after the first refresh");
  timerEntry.cb();
  await flush();
  assert.equal(fake.records.reloadCounts.agent, 1);
  const warnings = logs.filter((line) => line.includes("did not end on the desired model"));
  assert.equal(warnings.length, 1, logs.join("\n"));
  assert.match(warnings[0], /gsd-planner/);
  await cleanup();
});

test("a failed unchanged-cycle probe does not repeat as the baseline probe", async () => {
  const timers = fakeTimers();
  const payloadA = makePayload(TIERS_A);
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: payloadA, fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(payloadA),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  // One unchanged refresh confirms and marks the payload applied.
  timers.timers[0].cb();
  await flush();
  assert.ok(logs.some((line) => line.includes("payload unchanged")), logs.join("\n"));

  // Post-apply drift for one agent, counting end-state reads.
  let agentGetCalls = 0;
  const originalAgentGet = fake.ctx.agent.get;
  fake.ctx.agent.get = async (/** @type {any} */ input) => {
    agentGetCalls += 1;
    const result = await originalAgentGet(input);
    return input.agentID === "gsd-planner"
      ? { data: { ...result.data, model: { id: "drifted", providerID: "evil" } } }
      : result;
  };

  const timerEntry = timers.timers[timers.timers.length - 1];
  timerEntry.cb();
  await flush(10);
  // 3 desired agents (build, plan, gsd-planner) x (unchanged probe + post-
  // reload verify); the baseline probe is deduped because the unchanged
  // probe already verified the same stored payload.
  assert.equal(agentGetCalls, 6);
  assert.equal(fake.records.reloadCounts.agent, 1);
  const warnings = logs.filter((line) => line.includes("did not end on the desired model"));
  assert.equal(warnings.length, 1, logs.join("\n"));
  assert.match(warnings[0], /gsd-planner/);
  await cleanup();
});

test("a refresh uses a fresh agent list for its desired map", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(makePayload(TIERS_B, GENERATED_AT_B)),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  const originalList = fake.ctx.agent.list;
  let listCalls = 0;
  fake.ctx.agent.list = async () => {
    listCalls += 1;
    const result = await originalList();
    return {
      data: [...result.data, { id: "gsd-late", mode: "subagent", description: "Late" }],
    };
  };

  timers.timers[0].cb();
  await flush(10);
  assert.ok(listCalls >= 1);
  assert.ok(logs.some((line) => line.includes("agentsChanged=4")), logs.join("\n"));
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  await cleanup();
});

test("a throwing agent list falls back to the phase-2 present ids", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(makePayload(TIERS_B, GENERATED_AT_B)),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  fake.ctx.agent.list = async () => {
    throw new Error("list down");
  };

  timers.timers[0].cb();
  await flush(10);
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.ok(
    logs.some((line) => line.includes("refreshed plan=go workload=general")),
    logs.join("\n"),
  );
  await cleanup();
});

test("a free-only payload change with no free consumers reloads nothing", async () => {
  const gate = deferred();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const { logs, deps } = baseDeps({ fetchImpl: () => gate.promise });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  assertBuildPlan(fake, "a-balanced");

  const changed = { ...TIERS_A, free: "opencode-go/a-free-v2" };
  gate.resolve(
    new Response(JSON.stringify(makePayload(changed)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();
  // Under the standard profile with no GSD agents and no free override,
  // nothing consumes the free tier: build/plan and the default (balanced)
  // are unchanged, so neither domain reloads.
  assert.equal(fake.records.reloadCounts.model, 0);
  assert.equal(fake.records.reloadCounts.agent, 0);
  assertBuildPlan(fake, "a-balanced");
  assertNoOgmoTierAgents(fake);
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  assert.ok(logs.some((line) => line.includes("agentsChanged=0")));
  await cleanup();
});

test("a balanced payload change reloads both domains", async () => {
  const gate = deferred();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const { deps } = baseDeps({ fetchImpl: () => gate.promise });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_B)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();
  assert.equal(fake.records.reloadCounts.model, 1);
  assert.equal(fake.records.reloadCounts.agent, 1);
  assert.equal(fake.effectiveDefaultString(), TIERS_B.balanced);
  assertBuildPlan(fake, "b-balanced");
  await cleanup();
});

test("a failed refresh keeps the last good payload and models", async () => {
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  const payloadA = makePayload(TIERS_A);
  await seedCache(fake, { payload: payloadA, fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const { logs, deps } = baseDeps({
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  await fake.settle();
  assert.ok(
    logs.some(
      (line) =>
        line.includes("refresh failed: network down") &&
        line.includes(`using cached payload generated_at ${GENERATED_AT}`),
    ),
  );
  assertBuildPlan(fake, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-heavy");
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.deepEqual(stored.payload, payloadA);
  assert.equal(/** @type {any} */ (stored.meta)?.lastError, "network down");
  await cleanup();
});

test("a failed refresh backs off exponentially and persists the failure metadata", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  const staleFetchedAt = NOW - FOUR_HOURS_MS - 1000;
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: staleFetchedAt });
  const { deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();

  const firstRetry = timers.timers[timers.timers.length - 1];
  // 5m base with +/-20% jitter.
  assert.ok(firstRetry.ms >= 240_000 && firstRetry.ms <= 360_000, String(firstRetry.ms));
  assert.ok(firstRetry.ms < FOUR_HOURS_MS);
  let stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(/** @type {any} */ (stored.meta)?.failures, 1);
  assert.equal(/** @type {any} */ (stored.meta)?.lastError, "network down");
  assert.equal(
    /** @type {any} */ (stored.meta)?.lastAttemptAt,
    new Date(NOW).toISOString(),
  );
  // The stale fetch time is preserved: backoff does not fake a fresh cache.
  assert.equal(
    /** @type {any} */ (stored.meta)?.fetchedAt,
    new Date(staleFetchedAt).toISOString(),
  );

  firstRetry.cb();
  await flush();
  const secondRetry = timers.timers[timers.timers.length - 1];
  assert.notEqual(secondRetry, firstRetry);
  // 10m base with +/-20% jitter.
  assert.ok(secondRetry.ms >= 480_000 && secondRetry.ms <= 720_000, String(secondRetry.ms));
  stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(/** @type {any} */ (stored.meta)?.failures, 2);
  await cleanup();
});

test("a successful refresh after failures resets the failure metadata", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  let failing = true;
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      if (failing) throw new Error("network down");
      return new Response(JSON.stringify(makePayload(TIERS_B, GENERATED_AT_B)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  assert.ok(timers.timers[timers.timers.length - 1].ms < FOUR_HOURS_MS);

  failing = false;
  timers.timers[timers.timers.length - 1].cb();
  await flush();
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(/** @type {any} */ (stored.meta)?.failures, 0);
  assert.equal(/** @type {any} */ (stored.meta)?.lastError, null);
  assert.equal(
    /** @type {any} */ (stored.meta)?.lastAttemptAt,
    /** @type {any} */ (stored.meta)?.fetchedAt,
  );
  assert.ok(logs.some((line) => line.includes("refreshed plan=go workload=general")));
  // Constant injected now: fetchedAt is NOW, so the success timer is a full interval.
  assert.equal(timers.timers[timers.timers.length - 1].ms, FOUR_HOURS_MS);
  await cleanup();
});

test("a successful refresh anchors the next timer to the fetch time", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  let currentNow = NOW;
  const originalAgentReload = fake.ctx.agent.reload;
  fake.ctx.agent.reload = async () => {
    currentNow += 120_000;
    return originalAgentReload();
  };
  const { deps } = baseDeps({
    now: () => currentNow,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      currentNow += 60_000;
      return new Response(JSON.stringify(makePayload(TIERS_B, GENERATED_AT_B)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(10);

  // fetchedAt is stamped after the fetch (NOW + 60s); the reload finishes at
  // NOW + 180s, so the next timer is anchored 120s into the interval, not a
  // full interval from completion.
  const next = timers.timers[timers.timers.length - 1];
  assert.equal(next.ms, FOUR_HOURS_MS - 120_000);
  await cleanup();
});

test("a recent failed attempt suppresses the startup fetch and waits out the retry window", async () => {
  const timers = fakeTimers();
  const payloadA = makePayload(TIERS_A);
  const fake = createFakeCtx();
  await seedCache(fake, {
    payload: payloadA,
    fetchedAtMs: NOW - FOUR_HOURS_MS - 1000,
    meta: {
      lastAttemptAt: new Date(NOW - 60_000).toISOString(),
      lastError: "network down",
      failures: 1,
    },
  });
  let fetchCalls = 0;
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      fetchCalls += 1;
      return fetchReturning(payloadA)();
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  assert.equal(fetchCalls, 0);
  assert.ok(logs.some((line) => line.includes("serving from cache")));
  // 5m un-jittered window minus the 60s already elapsed.
  const retryTimer = timers.timers.find((entry) => entry.ms === 240_000);
  assert.ok(retryTimer, timers.timers.map((entry) => entry.ms).join(","));

  await fake.settle();
  assertBuildPlan(fake, "a-balanced");

  retryTimer.cb();
  await flush();
  assert.equal(fetchCalls, 1);
  await cleanup();
});

test("failure retry delays stay positive and capped at the interval", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const { deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const entry = timers.timers[timers.timers.length - 1];
    assert.ok(entry.ms > 0 && entry.ms <= FOUR_HOURS_MS, `attempt ${attempt}: ${entry.ms}`);
    entry.cb();
    await flush();
  }
  await cleanup();
});

test("a failed refresh arms its retry only after the failure meta save completes", async () => {
  const timers = fakeTimers();
  const gate = deferred();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const keys = stateKeys(fake.ctx.location.directory);
  const originalSet = fake.ctx.storage.set;
  fake.ctx.storage.set = async (/** @type {string} */ key, /** @type {unknown} */ value) => {
    if (key === keys.meta) {
      await gate.promise;
      throw new Error("storage down");
    }
    return originalSet(key, value);
  };
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  // The failure save is still pending: no error log and no retry timer yet.
  assert.ok(
    !logs.some((line) => line.includes("could not store refresh error")),
    logs.join("\n"),
  );
  assert.equal(timers.timers.length, 0);

  gate.resolve(undefined);
  await flush();
  assert.ok(
    logs.some((line) => line.includes("could not store refresh error: storage down")),
    logs.join("\n"),
  );
  assert.equal(timers.timers.length, 1);
  await cleanup();
});

test("a reload failure reports the generation agents were last applied from", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  fake.ctx.agent.reload = async () => {
    throw new Error("agent reload down");
  };
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(makePayload(TIERS_B, GENERATED_AT_B)),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();

  timers.timers[0].cb();
  await flush();
  const failure = logs.find((line) => line.includes("refresh failed: agent reload down"));
  assert.ok(failure, logs.join("\n"));
  // Agents are still on A even though the fetched payload is B.
  assert.ok(failure.includes(`generated_at ${GENERATED_AT}`), failure);
  assert.ok(!failure.includes(GENERATED_AT_B), failure);
  await cleanup();
});

test("overlapping refresh triggers join the single in-flight run", async () => {
  const timers = fakeTimers();
  const gate = deferred();
  let fetchCalls = 0;
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: () => {
      fetchCalls += 1;
      return gate.promise;
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  // The refresh timer plus the one-shot startup verification.
  assert.equal(timers.timers.length, 2);
  timers.timers[0].cb();
  timers.timers[0].cb();
  await flush(2);
  assert.equal(fetchCalls, 1);
  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_A)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();
  assert.equal(fetchCalls, 1);
  await cleanup();
});

test("cleanup waits for an in-flight refresh, then disposes registrations", async () => {
  const gate = deferred();
  const fake = createFakeCtx();
  const { deps } = baseDeps({ fetchImpl: () => gate.promise });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(2);
  // Run one pass so both phase-2 registrations exist before disposal.
  await fake.settle();

  let cleaned = false;
  const cleanupPromise = cleanup().then(() => {
    cleaned = true;
  });
  await flush(2);
  assert.equal(cleaned, false, "cleanup must wait for the refresh");

  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_B)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await cleanupPromise;
  assert.equal(cleaned, true);
  // Disposed before the refresh could reload anything.
  assert.equal(fake.records.reloadCounts.agent, 0);
  assert.equal(fake.records.reloadCounts.model, 0);
  assert.ok(fake.records.disposeCalls.length >= 4);
});

test("a second process with the same storage serves the cache without fetching", async () => {
  const storageMap = new Map();
  const first = createFakeCtx({ storageMap });
  const firstDeps = baseDeps({ fetchImpl: fetchReturning(makePayload(TIERS_B)) });
  const cleanup1 = await plugin.setup(first.ctx, firstDeps.deps);
  await flush();
  await cleanup1();

  let fetchCalls = 0;
  const second = createFakeCtx({
    storageMap,
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  const secondDeps = baseDeps({
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("must not fetch");
    },
  });
  const cleanup2 = await plugin.setup(second.ctx, secondDeps.deps);
  await second.settle();
  assert.equal(fetchCalls, 0);
  assertBuildPlan(second, "b-balanced");
  assert.equal(second.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.ok(secondDeps.logs.some((line) => line.includes("serving from cache")));
  await cleanup2();
});

test("an agent overwritten after phase 2 is reported by end-state verification", async () => {
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
    overwritesAfterPhase2: { "gsd-planner": "evil/overwritten" },
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const gate = deferred();
  const { logs, deps } = baseDeps({
    fetchImpl: async () => {
      await gate.promise;
      return new Response(JSON.stringify(makePayload(TIERS_A)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  // The late transform wins the draft; the planner ends on the wrong model.
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "overwritten");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.providerID, "evil");

  // The first refresh (same payload) verifies the real end state outside
  // the transforms and reports the overwrite.
  gate.resolve(undefined);
  await flush();
  const warnings = logs.filter((line) => line.includes("did not end on the desired model"));
  assert.equal(warnings.length, 1, logs.join("\n"));
  assert.match(warnings[0], /gsd-planner/);
  assert.match(warnings[0], /another transform may be overriding/);
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "overwritten");

  // Only verification-confirmed state is recorded as applied: the planner
  // must not be recorded on the desired model.
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  const appliedAgents =
    /** @type {any} */ (stored.applied)?.agents ?? {};
  assert.equal(appliedAgents["gsd-planner"], undefined);
  assert.equal(appliedAgents["build"], TIERS_A.balanced);
  assert.equal(appliedAgents["plan"], TIERS_A.balanced);
  await cleanup();
});

test("startup verification still runs when the cache shortcut marked the payload applied", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
    overwritesAfterPhase2: { "gsd-planner": "evil/overwritten" },
  });
  // The stored applied record matches the load-time shortcut condition
  // (tier profiles + default) but says nothing about gsd agents.
  /** @type {Record<string, string>} */
  const appliedAgents = { build: TIERS_A.balanced, plan: TIERS_A.balanced };
  await seedCache(fake, {
    payload: makePayload(TIERS_A),
    fetchedAtMs: NOW - 1000,
    applied: { agents: appliedAgents, defaultModel: TIERS_A.balanced },
  });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  // The late transform wins the draft; only the startup verification can see it.
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "overwritten");

  const startupVerify = timers.timers.find((entry) => entry.ms === 150);
  assert.ok(startupVerify, "startup verification is scheduled");
  startupVerify.cb();
  await flush();
  const warnings = logs.filter((line) => line.includes("did not end on the desired model"));
  assert.equal(warnings.length, 1, logs.join("\n"));
  assert.match(warnings[0], /gsd-planner/);
  await cleanup();
});

test("a failed reload is recorded and retried on the next refresh with the same payload", async () => {
  const timers = fakeTimers();
  const gate = deferred();
  const payloadB = makePayload(TIERS_B, GENERATED_AT_B);
  let fetchCalls = 0;
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  const originalAgentReload = fake.ctx.agent.reload;
  let agentReloadAttempts = 0;
  fake.ctx.agent.reload = async () => {
    agentReloadAttempts += 1;
    if (agentReloadAttempts === 1) throw new Error("agent reload down");
    return originalAgentReload();
  };
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      fetchCalls += 1;
      await gate.promise;
      return new Response(JSON.stringify(payloadB), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(2);
  await fake.settle();
  assert.equal(fake.effectiveAgent("build")?.model, undefined);
  assert.equal(fake.effectiveAgent("plan")?.model, undefined);
  assertNoOgmoTierAgents(fake);

  gate.resolve(undefined);
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(agentReloadAttempts, 1);
  assert.ok(
    logs.some(
      (line) =>
        line.includes("refresh failed: agent reload down") &&
        line.includes(`using cached payload generated_at ${GENERATED_AT_B}`),
    ),
    logs.join("\n"),
  );
  const storedAfterFailure = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(/** @type {any} */ (storedAfterFailure.meta)?.lastError, "agent reload down");
  assert.equal(
    /** @type {any} */ (storedAfterFailure.meta)?.sha256,
    hashPayload(payloadB),
  );

  // The next refresh fetches the same payload and must re-issue the reload
  // instead of taking the "payload unchanged" fast path.
  const timerEntry = timers.timers[timers.timers.length - 1];
  assert.ok(timerEntry, "a follow-up timer is armed after the first refresh");
  timerEntry.cb();
  await flush();
  assert.equal(fetchCalls, 2);
  assert.equal(agentReloadAttempts, 2);
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.equal(fake.effectiveDefaultString(), TIERS_B.balanced);
  assert.ok(logs.some((line) => line.includes("refreshed plan=go workload=general")));
  await cleanup();
});

test("a reload failure after a payload switch is retried instead of confirming the previous desired state", async () => {
  const timers = fakeTimers();
  const payloadA = makePayload(TIERS_A);
  const payloadB = makePayload(TIERS_B, GENERATED_AT_B);
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  // Payload A is applied from cache and settled, so phase 2 has recorded A's
  // desired state before B is ever fetched.
  await seedCache(fake, { payload: payloadA, fetchedAtMs: NOW - 1000 });
  const originalAgentReload = fake.ctx.agent.reload;
  let agentReloadAttempts = 0;
  fake.ctx.agent.reload = async () => {
    agentReloadAttempts += 1;
    if (agentReloadAttempts === 1) throw new Error("agent reload down");
    return originalAgentReload();
  };
  let fetchCalls = 0;
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify(payloadB), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assertBuildPlan(fake, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-heavy");

  // First refresh fetches B and fails inside agent.reload before B's phase-2
  // pass records the new desired state; the default has already moved to B.
  timers.timers[0].cb();
  await flush();
  assert.equal(fetchCalls, 1);
  assert.equal(agentReloadAttempts, 1);
  assert.ok(
    logs.some((line) => line.includes("refresh failed: agent reload down")),
    logs.join("\n"),
  );
  assertBuildPlan(fake, "a-balanced");
  assert.equal(fake.effectiveDefaultString(), TIERS_B.balanced);

  // The next refresh fetches the same B. The recorded desired state still
  // describes A, so it must not confirm B as already applied: the reload is
  // retried and agents and default both converge on B.
  const timerEntry = timers.timers[timers.timers.length - 1];
  assert.ok(timerEntry, "a follow-up timer is armed after the first refresh");
  timerEntry.cb();
  await flush();
  assert.equal(fetchCalls, 2);
  assert.equal(agentReloadAttempts, 2);
  assert.ok(!logs.some((line) => line.includes("payload unchanged")), logs.join("\n"));
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.equal(fake.effectiveDefaultString(), TIERS_B.balanced);
  assert.ok(logs.some((line) => line.includes("refreshed plan=go workload=general")));
  await cleanup();
});

test("state keys used by the plugin are namespaced per directory", async () => {
  const fake = createFakeCtx({ directory: "/some/workspace" });
  const keys = stateKeys("/some/workspace");
  assert.ok(keys.payload.startsWith("payload:"));
  assert.ok(!fake.storageMap.has(keys.payload));
  const { deps } = baseDeps({ fetchImpl: fetchReturning(makePayload(TIERS_A)) });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  assert.ok(fake.storageMap.has(keys.payload));
  assert.ok(fake.storageMap.has(keys.meta));
  await cleanup();
});

test("storage failures during a successful refresh are logged and models still apply", async () => {
  const gate = deferred();
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  fake.ctx.storage.set = async () => {
    throw new Error("storage down");
  };
  const { logs, deps } = baseDeps({ fetchImpl: () => gate.promise });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(2);
  await fake.settle();
  assert.equal(fake.effectiveAgent("build")?.model, undefined);
  assert.equal(fake.effectiveAgent("plan")?.model, undefined);
  assertNoOgmoTierAgents(fake);

  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_B)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();

  // The refresh still applies the fetched tiers in memory.
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.equal(fake.effectiveDefaultString(), TIERS_B.balanced);
  assert.ok(logs.some((line) => line.includes("refreshed plan=go workload=general")));
  // But the storage failures at the boundary are visible, not swallowed.
  assert.ok(logs.some((line) => line.includes("could not store")));
  assert.ok(
    logs.some((line) => line.includes("could not store applied state: storage down")),
  );
  await cleanup();
});

test("a failed refresh with failing storage logs both failures and no unhandled rejection", async () => {
  /** @type {unknown[]} */
  const unhandled = [];
  /** @param {any} reason */
  const onUnhandledRejection = (reason) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    const fake = createFakeCtx();
    fake.ctx.storage.set = async () => {
      throw new Error("storage down");
    };
    const { logs, deps } = baseDeps({
      fetchImpl: async () => {
        throw new Error("network down");
      },
    });
    const cleanup = await plugin.setup(fake.ctx, deps);
    await flush();

    assert.ok(logs.some((line) => line.includes("refresh failed: network down")));
    assert.ok(
      logs.some((line) =>
        line.includes("could not store refresh error: storage down"),
      ),
    );
    assert.deepEqual(unhandled, []);
    await cleanup();
    await flush();
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener("unhandledRejection", onUnhandledRejection);
  }
});

test("a live default read failure is logged and the refresh still completes", async () => {
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  fake.ctx.model.default = async () => {
    throw new Error("default down");
  };
  const { logs, deps } = baseDeps({ fetchImpl: fetchReturning(makePayload(TIERS_B)) });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();

  assert.ok(
    logs.some((line) =>
      line.includes("could not read the live default model: default down"),
    ),
  );
  // Refresh completed: models and storage reflect the fetched payload.
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.equal(fake.effectiveDefaultString(), TIERS_B.balanced);
  assert.ok(logs.some((line) => line.includes("refreshed plan=go workload=general")));
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(
    /** @type {any} */ (stored.payload)?.plans?.go?.tiers?.heavy,
    TIERS_B.heavy,
  );
  await cleanup();
});

test("storage failure for unchanged cache metadata is logged and models are kept", async () => {
  const gate = deferred();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  fake.ctx.storage.set = async () => {
    throw new Error("storage down");
  };
  const { logs, deps } = baseDeps({ fetchImpl: () => gate.promise });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assertBuildPlan(fake, "a-balanced");

  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_A)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();

  assert.ok(
    logs.some((line) => line.includes("could not store cache metadata: storage down")),
  );
  assert.ok(logs.some((line) => line.includes("payload unchanged")));
  assertBuildPlan(fake, "a-balanced");
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
  await cleanup();
});

test("a failed payload write does not advance meta; the next process fetches anew", async () => {
  const storageMap = new Map();
  const payloadA = makePayload(TIERS_A);
  const payloadB = makePayload(TIERS_B, GENERATED_AT_B);
  const keys = stateKeys("/workspace");

  const first = createFakeCtx({
    storageMap,
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(first, { payload: payloadA, fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const originalSet = first.ctx.storage.set;
  first.ctx.storage.set = /** @param {string} key @param {unknown} value */ async (
    key,
    value,
  ) => {
    if (key === keys.payload) throw new Error("payload write down");
    return originalSet(key, value);
  };

  const gate = deferred();
  let firstFetches = 0;
  const firstDeps = baseDeps({
    fetchImpl: async () => {
      firstFetches += 1;
      await gate.promise;
      return new Response(JSON.stringify(payloadB), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup1 = await plugin.setup(first.ctx, firstDeps.deps);
  await flush(2);
  await first.settle();
  assertBuildPlan(first, "a-balanced");

  gate.resolve(undefined);
  await flush();
  assert.equal(firstFetches, 1);
  assert.ok(
    firstDeps.logs.some((line) => line.includes("could not store payload: payload write down")),
  );
  // The new payload still applies in memory in this process.
  assertBuildPlan(first, "b-balanced");
  const storedAfterFirst = await loadState(first.ctx.storage, first.ctx.location.directory);
  assert.equal(/** @type {any} */ (storedAfterFirst.payload)?.plans?.go?.tiers?.heavy, TIERS_A.heavy);
  assert.equal(/** @type {any} */ (storedAfterFirst.meta)?.sha256, hashPayload(payloadA));
  await cleanup1();

  const gate2 = deferred();
  let secondFetches = 0;
  const second = createFakeCtx({
    storageMap,
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  const secondDeps = baseDeps({
    fetchImpl: async () => {
      secondFetches += 1;
      await gate2.promise;
      return new Response(JSON.stringify(payloadB), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup2 = await plugin.setup(second.ctx, secondDeps.deps);
  await flush(2);
  await second.settle();
  assertBuildPlan(second, "a-balanced");

  gate2.resolve(undefined);
  await flush();
  assert.equal(secondFetches, 1);
  assertBuildPlan(second, "b-balanced");
  assert.equal(second.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  await cleanup2();
});

test("a cached payload whose hash mismatches meta serves its tiers while refetching", async () => {
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, {
    payload: makePayload(TIERS_A),
    fetchedAtMs: NOW - 1000,
    sha256: hashPayload(makePayload(TIERS_B, GENERATED_AT_B)),
  });
  const gate = deferred();
  let fetchCalls = 0;
  const { logs, deps } = baseDeps({
    fetchImpl: async () => {
      fetchCalls += 1;
      await gate.promise;
      return new Response(JSON.stringify(makePayload(TIERS_B, GENERATED_AT_B)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(2);
  assert.ok(logs.some((line) => line.includes("hash mismatch")), logs.join("\n"));
  assert.ok(logs.some((line) => line.includes("cache as a miss")), logs.join("\n"));
  await fake.settle();
  // The usable payload bytes are served from cache while the forced fetch is
  // still in flight.
  assert.equal(fetchCalls, 1);
  assertBuildPlan(fake, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-heavy");

  gate.resolve(undefined);
  await flush();
  assert.equal(fetchCalls, 1);
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  assert.equal(
    /** @type {any} */ (stored.meta)?.sha256,
    hashPayload(makePayload(TIERS_B, GENERATED_AT_B)),
  );
  await cleanup();
});

test("a hash-mismatched cached payload that no longer selects is ignored and refetched", async () => {
  const fake = createFakeCtx();
  await seedCache(fake, {
    payload: { schema_version: 1, plans: {} },
    fetchedAtMs: NOW - 1000,
    sha256: hashPayload(makePayload(TIERS_A)),
  });
  const gate = deferred();
  let fetchCalls = 0;
  const { logs, deps } = baseDeps({
    fetchImpl: async () => {
      fetchCalls += 1;
      await gate.promise;
      return new Response(JSON.stringify(makePayload(TIERS_B, GENERATED_AT_B)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush(2);
  assert.ok(
    logs.some((line) => line.includes("ignoring invalid cached payload")),
    logs.join("\n"),
  );
  await fake.settle();
  // Nothing usable to serve: no tier agents until the fetch resolves.
  assertNoOgmoTierAgents(fake);
  assert.equal(fake.effectiveAgent("build")?.model, undefined);
  assert.ok(fetchCalls >= 1);

  gate.resolve(undefined);
  await flush();
  assertBuildPlan(fake, "b-balanced");
  await cleanup();
});

test("a thrown editor.get is logged once per agent and the update still applies", async () => {
  const fake = createFakeCtx({
    brokenGets: ["gsd-planner"],
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-heavy");
  const lines = () =>
    logs.filter((line) => line.includes("could not read agent gsd-planner from the editor"));
  assert.equal(lines().length, 1);
  assert.match(lines()[0], /editor get down for gsd-planner/);

  await fake.ctx.agent.reload();
  assert.equal(lines().length, 1);
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-heavy");
  await cleanup();
});

test("a rejected nested transform registration is caught, logged, and retried", async () => {
  /** @type {unknown[]} */
  const unhandled = [];
  /** @param {any} reason */
  const onUnhandledRejection = (reason) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    const fake = createFakeCtx({
      loadedAgents: [
        { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
      ],
    });
    await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });

    /**
     * Rejects the first nested (phase-2) registration attempt, succeeds after.
     * @param {any} transform
     * @param {{ calls: number }} counter
     * @param {string} message
     * @returns {any}
     */
    const failFirstNested = (transform, counter, message) =>
      async (/** @type {any} */ cb) => {
        counter.calls += 1;
        if (counter.calls === 2) throw new Error(message);
        return transform(cb);
      };
    const agentCounter = { calls: 0 };
    const modelCounter = { calls: 0 };
    fake.ctx.agent.transform = failFirstNested(
      fake.ctx.agent.transform,
      agentCounter,
      "agent phase-2 registration down",
    );
    fake.ctx.model.transform = failFirstNested(
      fake.ctx.model.transform,
      modelCounter,
      "model phase-2 registration down",
    );

    const { logs, deps } = baseDeps();
    const cleanup = await plugin.setup(fake.ctx, deps);
    await fake.settle();
    await flush();
    assert.equal(fake.effectiveAgent("build")?.model, undefined);
    assert.equal(fake.effectiveAgent("plan")?.model, undefined);
    assertNoOgmoTierAgents(fake);
    assert.ok(
      logs.some((line) =>
        line.includes(
          "could not register phase-2 agent transform: agent phase-2 registration down",
        ),
      ),
      logs.join("\n"),
    );
    assert.ok(
      logs.some((line) =>
        line.includes(
          "could not register phase-2 model transform: model phase-2 registration down",
        ),
      ),
      logs.join("\n"),
    );
    assert.deepEqual(unhandled, []);

    // A later pass retries and succeeds.
    await fake.settle();
    await flush();
    assertBuildPlan(fake, "a-balanced");
    assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-heavy");
    assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);
    assert.deepEqual(unhandled, []);

    await cleanup();
    await flush();
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener("unhandledRejection", onUnhandledRejection);
  }
});

test("a previously confirmed default that drifts triggers one model reload on an unchanged cycle", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  /** @type {Record<string, string>} */
  const appliedAgents = { build: TIERS_A.balanced, plan: TIERS_A.balanced };
  await seedCache(fake, {
    payload: makePayload(TIERS_A),
    fetchedAtMs: NOW - 1000,
    applied: { agents: appliedAgents, defaultModel: TIERS_A.balanced },
  });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(makePayload(TIERS_A)),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assert.equal(fake.effectiveDefaultString(), TIERS_A.balanced);

  // The default drifts after having been confirmed at load time.
  fake.ctx.model.default = async () => ({
    data: { providerID: "evil", modelID: "drifted" },
  });

  timers.timers[0].cb();
  await flush(10);
  // One bounded retry: the model domain reloads, agents do not, and the
  // cycle does not take the unchanged fast path.
  assert.equal(fake.records.reloadCounts.model, 1);
  assert.equal(fake.records.reloadCounts.agent, 0);
  assert.ok(!logs.some((line) => line.includes("payload unchanged")), logs.join("\n"));
  assert.equal(
    logs.filter((line) => line.includes("notice: default model reads back as evil/drifted"))
      .length,
    1,
    logs.join("\n"),
  );
  await cleanup();
});

test("an unconfirmed default does not cause reload loops", async () => {
  const timers = fakeTimers();
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });
  const { logs, deps } = baseDeps({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    fetchImpl: fetchReturning(makePayload(TIERS_A)),
  });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  // Never confirmed: the host falls back to a built-in default.
  fake.ctx.model.default = async () => ({
    data: { providerID: "opencode", modelID: "big-pickle" },
  });

  timers.timers[0].cb();
  await flush(10);
  timers.timers[timers.timers.length - 1].cb();
  await flush(10);

  assert.equal(fake.records.reloadCounts.model, 0);
  assert.equal(fake.records.reloadCounts.agent, 0);
  assert.ok(logs.some((line) => line.includes("payload unchanged")), logs.join("\n"));
  await cleanup();
});

test("an unconfirmed default readback does not warn when agents end correctly", async () => {
  // The host may fall back to a built-in default when the payload model is
  // not registered locally (as in the isolated smoke run, where the live
  // default reads back as opencode/big-pickle). Agents are the
  // authoritative end-state check: record the default only when the
  // readback confirms it, and keep the mismatch out of the agent warning
  // (it gets a separate one-time notice line; see the next test).
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  fake.ctx.model.default = async () => ({
    data: { providerID: "opencode", modelID: "big-pickle" },
  });
  const { logs, deps } = baseDeps({ fetchImpl: fetchReturning(makePayload(TIERS_B)) });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await flush();
  assertBuildPlan(fake, "b-balanced");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "b-heavy");
  assert.ok(logs.some((line) => line.includes("refreshed plan=go workload=general")));
  assert.ok(
    !logs.some((line) => line.includes("did not end on the desired model")),
    logs.join("\n"),
  );
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  const applied = /** @type {any} */ (stored.applied);
  assert.equal(applied?.agents?.["build"], TIERS_B.balanced);
  assert.equal(applied?.agents?.["plan"], TIERS_B.balanced);
  assert.equal(applied?.defaultModel, null);
  await cleanup();
});

test("a default-model readback mismatch logs one notice per distinct pair", async () => {
  // A readback that differs from the desired default stays out of the
  // agent warning, but must be visible: one notice line per distinct
  // actual/desired pair, never repeated for the same pair. Verification
  // runs several times in this flow (baseline probes plus the post-reload
  // check), all with the same pair, so exactly one notice is expected.
  const fake = createFakeCtx({
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
    overwritesAfterPhase2: { "gsd-planner": "evil/overwritten" },
  });
  fake.ctx.model.default = async () => ({
    data: { providerID: "opencode", modelID: "big-pickle" },
  });
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - FOUR_HOURS_MS - 1000 });
  const gate = deferred();
  const { logs, deps } = baseDeps({ fetchImpl: () => gate.promise });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  gate.resolve(
    new Response(JSON.stringify(makePayload(TIERS_A)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();

  assert.deepEqual(
    logs.filter((line) => line.includes("notice: default model reads back as")),
    [
      `[ogmo] notice: default model reads back as opencode/big-pickle, not ${TIERS_A.balanced} ` +
        `(the provider may be unavailable or another plugin may override the default)`,
    ],
    logs.join("\n"),
  );
  // The mismatch stays out of the agent warning: the overwritten planner
  // is still the only agent named there, exactly once.
  const warnings = logs.filter((line) => line.includes("did not end on the desired model"));
  assert.equal(warnings.length, 1, logs.join("\n"));
  assert.match(warnings[0], /gsd-planner/);
  assert.ok(!warnings[0].includes("big-pickle"), warnings[0]);
  // The default is still recorded only when the readback confirms it.
  const stored = await loadState(fake.ctx.storage, fake.ctx.location.directory);
  const applied = /** @type {any} */ (stored.applied);
  assert.equal(applied?.defaultModel, null);
  assert.equal(applied?.agents?.["gsd-planner"], undefined);
  await cleanup();
});

test("transform disposal failures are logged during cleanup", async () => {
  const fake = createFakeCtx();
  await seedCache(fake, { payload: makePayload(TIERS_A), fetchedAtMs: NOW - 1000 });

  /**
   * Wrap a transform so the returned registration's dispose throws.
   * @param {any} transform
   * @returns {any}
   */
  const failingDispose = (transform) =>
    async (/** @type {any} */ cb) => {
      const registration = await transform(cb);
      const originalDispose = registration.dispose;
      registration.dispose = () => {
        originalDispose();
        throw new Error("dispose down");
      };
      return registration;
    };
  fake.ctx.agent.transform = failingDispose(fake.ctx.agent.transform);
  fake.ctx.model.transform = failingDispose(fake.ctx.model.transform);

  const { logs, deps } = baseDeps();
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  assertBuildPlan(fake, "a-balanced");

  await cleanup();
  assert.ok(
    logs.some((line) =>
      line.includes("could not dispose a transform registration: dispose down"),
    ),
  );
  assert.ok(fake.records.disposeCalls.length >= 2);
});

test("empty free tier does not fail refresh and skips affected agents with a warning", async () => {
  const tiersNoFree = { ...TIERS_A, free: "" };
  const fake = createFakeCtx({
    options: { profile: "budget" },
    loadedAgents: [
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
      { id: "gsd-codebase-mapper", model: "stale/mapper-old", mode: "subagent", description: "Mapper" },
    ],
  });
  const { logs, deps } = baseDeps({ fetchImpl: fetchReturning(makePayload(tiersNoFree)) });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  await flush();

  assert.equal(logs.some((line) => line.includes("refresh failed")), false, logs.join("\n"));
  assert.ok(logs.some((line) => line.includes("free=(none)")), logs.join("\n"));
  assert.ok(
    logs.some(
      (line) =>
        line.includes("warning: tier free is empty in the payload") &&
        line.includes("gsd-codebase-mapper"),
    ),
    logs.join("\n"),
  );
  assertBuildPlan(fake, "a-light");
  assert.equal(fake.effectiveDefaultString(), TIERS_A.light);
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "a-balanced");
  assert.equal(fake.effectiveAgent("gsd-codebase-mapper")?.model?.id, "mapper-old");
  assert.equal(fake.effectiveAgent("gsd-codebase-mapper")?.model?.providerID, "stale");

  await cleanup();
});

test("profile free with empty free tier leaves existing default and agents untouched", async () => {
  const tiersNoFree = { ...TIERS_A, free: "" };
  const fake = createFakeCtx({
    options: { profile: "free" },
    loadedAgents: [
      { id: "build", model: "stale/build-old", mode: "primary", description: "Build" },
      { id: "plan", model: "stale/plan-old", mode: "primary", description: "Plan" },
      { id: "gsd-planner", model: "stale/planner-old", mode: "subagent", description: "Planner" },
    ],
  });
  const { logs, deps } = baseDeps({ fetchImpl: fetchReturning(makePayload(tiersNoFree)) });
  const cleanup = await plugin.setup(fake.ctx, deps);
  await fake.settle();
  await flush();

  assert.equal(logs.some((line) => line.includes("refresh failed")), false, logs.join("\n"));
  assert.equal(fake.effectiveDefaultString(), null);
  assert.equal(fake.effectiveAgent("build")?.model?.id, "build-old");
  assert.equal(fake.effectiveAgent("plan")?.model?.id, "plan-old");
  assert.equal(fake.effectiveAgent("gsd-planner")?.model?.id, "planner-old");
  assert.ok(
    logs.some((line) => line.includes("skipping gsd-planner")),
    logs.join("\n"),
  );

  await cleanup();
});
