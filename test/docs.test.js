// Documentation contracts: the minimum-version story, the install method,
// and the idempotence wording must stay honest about what was verified.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * @param {string} relativePath
 * @returns {string}
 */
function readRepoFile(relativePath) {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

/**
 * Collapses wrapping so phrase assertions do not depend on line breaks.
 * @param {string} text
 * @returns {string}
 */
function normalize(text) {
  return text.replace(/\s+/g, " ");
}

const design = normalize(readRepoFile("docs/DESIGN.md"));
const readme = normalize(readRepoFile("README.md"));
const smoke = readRepoFile("scripts/smoke-ogmo.sh");
const probe = readRepoFile("scripts/probe-ogmo-plugin.sh");
const site = readRepoFile("site/index.html");
const packageJson = JSON.parse(readRepoFile("package.json"));

test("the minimum OpenCode version is enforced at runtime, not via engines.opencode", () => {
  assert.equal(packageJson.engines.opencode, undefined);
  assert.match(design, /\*\*Minimum supported OpenCode version: 2\.4\.5\*\*/);
  assert.ok(
    design.includes("enforced at runtime by the API-surface guard"),
    "DESIGN must say the minimum is enforced at runtime by the API-surface guard",
  );
  assert.ok(
    !design.includes("engines.opencode >="),
    "DESIGN must not promise an engines.opencode declaration",
  );
  assert.ok(
    !design.includes("declares this in `package.json` (`engines`)"),
    "DESIGN must not say package.json declares the OpenCode minimum",
  );
  assert.ok(
    readme.includes("Minimum OpenCode version: 2.4.5"),
    "README must document the minimum OpenCode version",
  );
  assert.ok(
    readme.includes("enforced at runtime by the API-surface guard"),
    "README must say the minimum is enforced at runtime by the API-surface guard",
  );
});

test("the README install leads with a local-directory package entry", () => {
  const absoluteIndex = readme.indexOf('"/absolute/path/to/ogmo-opencode-plugin"');
  const npmIndex = readme.indexOf('"package": "ogmo-opencode-plugin"');
  assert.ok(absoluteIndex >= 0, "README must show a local absolute-path package entry");
  assert.ok(npmIndex >= 0, "README must keep the npm form for after publishing");
  assert.ok(
    absoluteIndex < npmIndex,
    "the local-directory entry must be the primary (first) install method",
  );
  assert.ok(
    readme.toLowerCase().includes("after publishing"),
    "the npm form must be framed as after publishing",
  );
  assert.ok(
    readme.includes("must be a directory"),
    "README must state the package value must be a directory",
  );
  assert.ok(
    readme.includes("resolves relative to the `opencode.json(c)` file"),
    "README must state relative package paths resolve relative to the config file",
  );
});

test("DESIGN idempotence says an unchanged refresh only refreshes the fetch timestamp", () => {
  assert.ok(
    design.includes("makes no model or agent writes and no reloads"),
    "DESIGN must scope the no-writes claim to model/agent writes and reloads",
  );
  assert.ok(
    design.includes("only refreshes the fetch timestamp"),
    "DESIGN must say an unchanged refresh only refreshes the fetch timestamp",
  );
  assert.ok(
    !design.includes("A second refresh with the same payload performs no writes and no reloads."),
    "DESIGN must not claim an unchanged refresh performs no writes at all",
  );
});

test("the smoke script asserts refresh success and scopes idempotence to run 2", () => {
  assert.ok(
    smoke.includes('grep -q "refresh failed"'),
    "smoke must fail when a run's stderr contains a refresh failure",
  );
  assert.ok(
    smoke.includes("refreshed plan=go workload=general"),
    "smoke must assert the first run logs the refreshed line",
  );
  assert.ok(
    smoke.includes("did not end on the desired model"),
    "smoke must assert the end-state verification warning is absent",
  );
  assert.ok(
    smoke.includes(`grep -Eq 'payload unchanged|serving from cache' "$T/stderr.log"`),
    "smoke idempotence grep must be scoped to run 2's own stderr",
  );
  assert.ok(
    !smoke.includes("grep -Rqs") && !smoke.includes('"$T/data" ||'),
    "smoke must not grep the data dir (which holds earlier runs' logs) for idempotence",
  );
});

test("docs describe build/plan models from the selected tier and claim no ogmo tier agents", () => {
  for (const [name, text] of [
    ["README.md", readme],
    ["docs/DESIGN.md", design],
    ["scripts/smoke-ogmo.sh", smoke],
    ["scripts/probe-ogmo-plugin.sh", probe],
    ["site/index.html", site],
  ]) {
    for (const agentId of ["ogmo-heavy", "ogmo-balanced", "ogmo-light", "ogmo-free"]) {
      assert.ok(!text.includes(agentId), `${name} must not mention ${agentId}`);
    }
  }
  assert.ok(
    readme.includes("Sets the model of OpenCode's built-in `build` and `plan` agents"),
    "README must describe setting the build/plan models",
  );
  assert.ok(
    design.includes("## Build and plan models"),
    "DESIGN must document the build/plan model behavior",
  );
  assert.ok(
    smoke.includes("check_build_plan"),
    "smoke must assert the build/plan models against the live payload",
  );
});

test("README and DESIGN document the shared tier profile pool and per-surface overrides", () => {
  assert.ok(
    readme.includes("OpenCode and GSD share one profile pool"),
    "README must describe the shared profile pool",
  );
  assert.ok(
    readme.includes("`opencodeProfile` overrides OpenCode"),
    "README must document the OpenCode-specific profile override",
  );
  assert.ok(
    readme.includes("`gsdProfile` overrides GSD"),
    "README must document the GSD-specific profile override",
  );
  assert.ok(
    readme.includes("An omitted individual knob inherits `profile`"),
    "README must say surfaces inherit profile unless overridden",
  );
  assert.ok(
    design.includes("## Shared tier profiles"),
    "DESIGN must document the shared tier profile pool",
  );
  assert.ok(
    design.includes("OpenCode and the GSD add-on draw from one profile pool"),
    "DESIGN must state that OpenCode and GSD share one profile pool",
  );
  assert.ok(
    design.includes("An omitted individual knob inherits `profile`"),
    "DESIGN must say surfaces inherit profile unless overridden",
  );
  assert.ok(
    design.includes("`gsdTiers` and `agents` name final OGMO tiers, not roles"),
    "DESIGN must say overrides name final tiers and are not remapped by profiles",
  );
});
