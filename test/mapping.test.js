import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  GSD_AGENT_TIERS,
  computeGsdTiers,
  gsdEnabled,
  isGsdAgentId,
  resolveAgentTier,
} from "../src/mapping.js";

test("the bundled table covers exactly the 36 GSD agents", () => {
  const ids = Object.keys(GSD_AGENT_TIERS);
  assert.equal(ids.length, 36);
  for (const id of ids) {
    assert.ok(isGsdAgentId(id), id);
  }
  // Spot-check the members called out in the design table.
  for (const id of [
    "gsd-planner",
    "gsd-codebase-mapper",
    "gsd-doc-classifier",
    "gsd-verifier",
    "gsd-executor",
    "gsd-debugger",
  ]) {
    assert.ok(id in GSD_AGENT_TIERS, id);
  }
});

// Every id -> OGMO tier pair from the full 36-agent table in docs/DESIGN.md
// ("Full agent table"), written out literally here rather than imported
// from src/mapping.js so the test stays an independent transcription.
test("every agent maps to the tier in the DESIGN table", () => {
  /** @type {Readonly<Record<string, string>>} */
  const expected = {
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
  };
  assert.equal(Object.keys(expected).length, 36);
  assert.deepEqual(Object.keys(GSD_AGENT_TIERS).sort(), Object.keys(expected).sort());
  for (const [agentId, tier] of Object.entries(expected)) {
    assert.equal(GSD_AGENT_TIERS[agentId], tier, agentId);
    assert.equal(resolveAgentTier(agentId), tier, agentId);
  }
});

/**
 * @returns {string}
 */
function homeDir() {
  return process.env.HOME || homedir();
}

/**
 * The OpenCode config dir: `$OPENCODE_CONFIG_DIR` when set, else
 * `${XDG_CONFIG_HOME:-$HOME/.config}/opencode`.
 * @returns {string}
 */
function opencodeConfigDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR;
  return join(process.env.XDG_CONFIG_HOME || join(homeDir(), ".config"), "opencode");
}

/**
 * Finds `@opengsd/gsd-core`'s model-catalog.json under the global npm root.
 * Appends every location tried to `tried`. Read-only: nothing is installed
 * and nothing is written. Returns null when it cannot be found.
 * @param {string[]} tried
 * @returns {string | null}
 */
function findGsdCatalogInNpmRoot(tried) {
  /** @type {string} */
  let root;
  try {
    root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  } catch {
    tried.push("global npm root: `npm root -g` failed");
    return null;
  }
  if (root === "") {
    tried.push("global npm root: `npm root -g` returned empty");
    return null;
  }
  const candidates = [
    join(root, "@opengsd", "gsd-core", "gsd-core", "bin", "shared", "model-catalog.json"),
    join(root, "@opengsd", "gsd-core", "bin", "shared", "model-catalog.json"),
    join(root, "@opengsd", "gsd-core", "model-catalog.json"),
  ];
  for (const candidate of candidates) {
    tried.push(`global npm root: ${candidate}`);
    if (existsSync(candidate)) return candidate;
  }
  const packageDir = join(root, "@opengsd", "gsd-core");
  tried.push(`global npm root (walk): ${packageDir}`);
  if (!existsSync(packageDir)) return null;
  // Bounded walk (depth <= 6, skipping nested node_modules) as a fallback
  // for package layouts that nest the catalog deeper.
  /** @type {Array<{ dir: string, depth: number }>} */
  const stack = [{ dir: packageDir, depth: 0 }];
  while (stack.length > 0) {
    const current = /** @type {{ dir: string, depth: number }} */ (stack.pop());
    if (current.depth > 6) continue;
    /** @type {import("node:fs").Dirent[]} */
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") {
          stack.push({ dir: entryPath, depth: current.depth + 1 });
        }
      } else if (entry.name === "model-catalog.json") {
        return entryPath;
      }
    }
  }
  return null;
}

/**
 * Finds the installed gsd-core model catalog, searching in order:
 * an explicit `$GSD_CORE_CATALOG` file path, the OpenCode install under
 * the OpenCode config dir (`<config>/gsd-core/bin/shared/model-catalog.json`),
 * the Claude Code install (`~/.claude/gsd-core/bin/shared/model-catalog.json`),
 * then the global npm root. Read-only: those dirs are only read, never
 * written. Every location tried is returned for the skip message.
 * @returns {{ path: string | null, tried: string[] }}
 */
function findGsdCatalog() {
  /** @type {string[]} */
  const tried = [];
  const explicit = process.env.GSD_CORE_CATALOG || "";
  if (explicit !== "") {
    tried.push(`GSD_CORE_CATALOG: ${explicit}`);
    if (existsSync(explicit)) return { path: explicit, tried };
  } else {
    tried.push("GSD_CORE_CATALOG: (unset)");
  }
  const opencodeCatalog = join(
    opencodeConfigDir(),
    "gsd-core",
    "bin",
    "shared",
    "model-catalog.json",
  );
  tried.push(`OpenCode config: ${opencodeCatalog}`);
  if (existsSync(opencodeCatalog)) return { path: opencodeCatalog, tried };
  const claudeCatalog = join(
    homeDir(),
    ".claude",
    "gsd-core",
    "bin",
    "shared",
    "model-catalog.json",
  );
  tried.push(`Claude Code install: ${claudeCatalog}`);
  if (existsSync(claudeCatalog)) return { path: claudeCatalog, tried };
  return { path: findGsdCatalogInNpmRoot(tried), tried };
}

test("the bundled table matches the installed gsd-core catalog when present", (t) => {
  const { path: catalogPath, tried } = findGsdCatalog();
  if (catalogPath === null) {
    t.skip(
      "@opengsd/gsd-core model-catalog.json not found; tried: " +
        `${tried.join("; ")}; skipping the catalog drift check`,
    );
    return;
  }
  t.diagnostic(`catalog drift check using ${catalogPath}`);
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  assert.equal(typeof catalog, "object");
  assert.notEqual(catalog, null);
  const agents = /** @type {Record<string, unknown>} */ (catalog).agents;
  assert.equal(typeof agents, "object");
  assert.notEqual(agents, null);
  /** @type {Record<string, string>} */
  const routingToTier = { heavy: "heavy", standard: "balanced", light: "light" };
  /** @type {Record<string, string>} */
  const derived = {};
  for (const [agentId, entry] of Object.entries(/** @type {Record<string, unknown>} */ (agents))) {
    assert.equal(typeof entry, "object", agentId);
    assert.notEqual(entry, null, agentId);
    const routingTier = /** @type {Record<string, unknown>} */ (entry).routingTier;
    assert.equal(typeof routingTier, "string", agentId);
    const tier = routingToTier[/** @type {string} */ (routingTier)];
    assert.ok(tier !== undefined, `${agentId}: unknown routingTier ${String(routingTier)}`);
    derived[agentId] = tier;
  }
  assert.equal(Object.keys(derived).length, 36);
  assert.deepEqual(Object.keys(derived).sort(), Object.keys(GSD_AGENT_TIERS).sort());
  for (const [agentId, tier] of Object.entries(derived)) {
    assert.equal(GSD_AGENT_TIERS[agentId], tier, agentId);
  }
});

test("tier counts are heavy 9, balanced 13, light 14", () => {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const tier of Object.values(GSD_AGENT_TIERS)) {
    counts[tier] = (counts[tier] ?? 0) + 1;
  }
  assert.deepEqual(counts, { heavy: 9, balanced: 13, light: 14 });
});

test("heavy/standard/light defaults map to heavy/balanced/light", () => {
  assert.equal(resolveAgentTier("gsd-planner"), "heavy");
  assert.equal(resolveAgentTier("gsd-roadmapper"), "heavy");
  assert.equal(resolveAgentTier("gsd-executor"), "balanced");
  assert.equal(resolveAgentTier("gsd-code-reviewer"), "balanced");
  assert.equal(resolveAgentTier("gsd-codebase-mapper"), "light");
  assert.equal(resolveAgentTier("gsd-doc-verifier"), "light");
});

test("free is never a default tier, only an override", () => {
  for (const [agentId, tier] of Object.entries(GSD_AGENT_TIERS)) {
    assert.notEqual(tier, "free", agentId);
  }
  assert.notEqual(resolveAgentTier("gsd-some-future-agent"), "free");
  assert.equal(
    resolveAgentTier("gsd-doc-classifier", { "gsd-doc-classifier": "free" }),
    "free",
  );
});

test("per-agent overrides win over the table", () => {
  assert.equal(resolveAgentTier("gsd-planner", { "gsd-planner": "light" }), "light");
  assert.equal(resolveAgentTier("gsd-planner", { other: "light" }), "heavy");
});

test("unknown gsd-* agents default to balanced", () => {
  assert.equal(resolveAgentTier("gsd-brand-new-agent"), "balanced");
  assert.equal(resolveAgentTier("not-gsd"), null);
  assert.equal(resolveAgentTier("build"), null);
});

test("gsdEnabled follows auto/on/off", () => {
  assert.equal(gsdEnabled("off", ["gsd-planner"]), false);
  assert.equal(gsdEnabled("on", []), true);
  assert.equal(gsdEnabled("on", ["build"]), true);
  assert.equal(gsdEnabled("auto", ["build"]), false);
  assert.equal(gsdEnabled("auto", ["gsd-planner"]), true);
});

test("computeGsdTiers maps present agents and reports unknowns once each", () => {
  /** @type {string[]} */
  const unknown = [];
  const result = computeGsdTiers(
    ["build", "gsd-planner", "gsd-codebase-mapper", "gsd-future-thing"],
    { mode: "auto", overrides: {}, onUnknown: (id) => unknown.push(id) },
  );
  assert.deepEqual(result, {
    "gsd-planner": "heavy",
    "gsd-codebase-mapper": "light",
    "gsd-future-thing": "balanced",
  });
  assert.deepEqual(unknown, ["gsd-future-thing"]);
});

test("computeGsdTiers merges overrides last", () => {
  const result = computeGsdTiers(["gsd-planner", "gsd-doc-classifier"], {
    mode: "auto",
    overrides: { "gsd-planner": "light", "gsd-doc-classifier": "free" },
  });
  assert.deepEqual(result, { "gsd-planner": "light", "gsd-doc-classifier": "free" });
});

test("computeGsdTiers is empty when disabled or no gsd agents are present", () => {
  assert.deepEqual(computeGsdTiers(["gsd-planner"], { mode: "off" }), {});
  assert.deepEqual(computeGsdTiers(["build"], { mode: "auto" }), {});
  assert.deepEqual(computeGsdTiers(["build"], { mode: "on" }), {});
  assert.deepEqual(computeGsdTiers([], { mode: "auto" }), {});
});
