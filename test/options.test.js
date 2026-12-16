import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PAYLOAD_URL, parseOptions } from "../src/options.js";

test("parseOptions fills in every default for empty input", () => {
  const result = parseOptions({});
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.options, {
    enabled: true,
    plan: "go",
    workload: "general",
    defaultTier: "balanced",
    intervalHours: 4,
    payloadUrl: DEFAULT_PAYLOAD_URL,
    profile: "standard",
    opencodeProfile: "standard",
    gsd: "auto",
    gsdProfile: "standard",
    gsdTiers: {},
    agents: {},
  });
});

test("parseOptions treats undefined and null options as empty", () => {
  for (const raw of [undefined, null]) {
    const result = parseOptions(raw);
    assert.deepEqual(result.errors, []);
    assert.equal(result.options?.plan, "go");
  }
});

test("parseOptions rejects non-object options", () => {
  for (const raw of ["nope", 42, []]) {
    const result = parseOptions(raw);
    assert.equal(result.options, null);
    assert.match(result.errors.join("; "), /object/);
  }
});

test("parseOptions accepts every enum value", () => {
  for (const plan of ["go", "go-plus", "go-teams"]) {
    assert.equal(parseOptions({ plan }).options?.plan, plan);
  }
  for (const workload of ["general", "engineering", "fast"]) {
    assert.equal(parseOptions({ workload }).options?.workload, workload);
  }
  for (const defaultTier of ["heavy", "balanced", "light", "free", "off"]) {
    assert.equal(parseOptions({ defaultTier }).options?.defaultTier, defaultTier);
  }
  for (const gsd of ["auto", "on", "off"]) {
    assert.equal(parseOptions({ gsd }).options?.gsd, gsd);
  }
  for (const profile of ["standard", "budget", "free"]) {
    assert.equal(parseOptions({ profile }).options?.profile, profile);
    assert.equal(parseOptions({ opencodeProfile: profile }).options?.opencodeProfile, profile);
    assert.equal(parseOptions({ gsdProfile: profile }).options?.gsdProfile, profile);
  }
});

test("parseOptions rejects unknown enum values", () => {
  /** @type {Array<[Record<string, unknown>, RegExp]>} */
  const cases = [
    [{ plan: "enterprise" }, /plan/],
    [{ workload: "slow" }, /workload/],
    [{ defaultTier: "medium" }, /defaultTier/],
    [{ gsd: "sometimes" }, /gsd/],
    [{ profile: "cheap" }, /profile/],
    [{ opencodeProfile: "cheap" }, /opencodeProfile/],
    [{ enabled: "yes" }, /enabled/],
  ];
  for (const [raw, pattern] of cases) {
    const result = parseOptions(raw);
    assert.equal(result.options, null, JSON.stringify(raw));
    assert.match(result.errors.join("; "), pattern);
  }
});

test("parseOptions enforces intervalHours bounds", () => {
  assert.equal(parseOptions({ intervalHours: 1 }).options?.intervalHours, 1);
  assert.equal(parseOptions({ intervalHours: 168 }).options?.intervalHours, 168);
  for (const bad of [0, 169, -1, 1.5, "4", Number.NaN]) {
    const result = parseOptions({ intervalHours: bad });
    assert.equal(result.options, null, String(bad));
    assert.match(result.errors.join("; "), /intervalHours/);
  }
});

test("parseOptions requires an HTTPS payloadUrl", () => {
  assert.equal(
    parseOptions({ payloadUrl: "https://example.test/x.json" }).options?.payloadUrl,
    "https://example.test/x.json",
  );
  for (const bad of ["http://example.test/x.json", "example.test/x.json", 42]) {
    const result = parseOptions({ payloadUrl: bad });
    assert.equal(result.options, null, String(bad));
    assert.match(result.errors.join("; "), /HTTPS/);
  }
});

test("parseOptions warns on unknown keys but still applies known ones", () => {
  const result = parseOptions({ plan: "go-plus", mystery: true, other: 1 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.options?.plan, "go-plus");
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /mystery/);
  assert.match(result.warnings[0], /other/);
});

test("parseOptions validates agents overrides", () => {
  const ok = parseOptions({ agents: { "gsd-doc-classifier": "free", "my-agent": "heavy" } });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.options?.agents, {
    "gsd-doc-classifier": "free",
    "my-agent": "heavy",
  });

  for (const bad of [
    { agents: "nope" },
    { agents: { x: "off" } },
    { agents: { x: "medium" } },
    { agents: { x: 3 } },
    { agents: { "": "heavy" } },
  ]) {
    const result = parseOptions(bad);
    assert.equal(result.options, null, JSON.stringify(bad));
    assert.match(result.errors.join("; "), /agents/);
  }
});

test("parseOptions shares profile across surfaces unless overridden", () => {
  const shared = parseOptions({ profile: "budget" });
  assert.deepEqual(shared.errors, []);
  assert.equal(shared.options?.profile, "budget");
  assert.equal(shared.options?.opencodeProfile, "budget");
  assert.equal(shared.options?.gsdProfile, "budget");

  const opencodeOverride = parseOptions({ profile: "budget", opencodeProfile: "standard" });
  assert.deepEqual(opencodeOverride.errors, []);
  assert.equal(opencodeOverride.options?.profile, "budget");
  assert.equal(opencodeOverride.options?.opencodeProfile, "standard");
  assert.equal(opencodeOverride.options?.gsdProfile, "budget");

  const gsdOverride = parseOptions({ profile: "budget", gsdProfile: "free" });
  assert.deepEqual(gsdOverride.errors, []);
  assert.equal(gsdOverride.options?.profile, "budget");
  assert.equal(gsdOverride.options?.opencodeProfile, "budget");
  assert.equal(gsdOverride.options?.gsdProfile, "free");

  // An individual knob without `profile` leaves the other surface standard.
  const onlyGsd = parseOptions({ gsdProfile: "budget" });
  assert.deepEqual(onlyGsd.errors, []);
  assert.equal(onlyGsd.options?.profile, "standard");
  assert.equal(onlyGsd.options?.opencodeProfile, "standard");
  assert.equal(onlyGsd.options?.gsdProfile, "budget");

  const onlyOpencode = parseOptions({ opencodeProfile: "budget" });
  assert.deepEqual(onlyOpencode.errors, []);
  assert.equal(onlyOpencode.options?.profile, "standard");
  assert.equal(onlyOpencode.options?.opencodeProfile, "budget");
  assert.equal(onlyOpencode.options?.gsdProfile, "standard");
});

test("parseOptions accepts every gsdProfile value", () => {
  for (const gsdProfile of ["standard", "budget", "free"]) {
    const result = parseOptions({ gsdProfile });
    assert.deepEqual(result.errors, []);
    assert.equal(result.options?.gsdProfile, gsdProfile);
  }
});

test("parseOptions rejects invalid gsdProfile and opencodeProfile values", () => {
  for (const bad of ["cheap", "", 42, null, true]) {
    const result = parseOptions({ gsdProfile: bad });
    assert.equal(result.options, null, String(bad));
    assert.match(
      result.errors.join("; "),
      /gsdProfile must be one of standard, budget, free/,
    );

    const opencode = parseOptions({ opencodeProfile: bad });
    assert.equal(opencode.options, null, String(bad));
    assert.match(
      opencode.errors.join("; "),
      /opencodeProfile must be one of standard, budget, free/,
    );
  }
});

test("parseOptions rejects invalid profile values", () => {
  for (const bad of ["cheap", "", 42, null, true]) {
    const result = parseOptions({ profile: bad });
    assert.equal(result.options, null, String(bad));
    assert.match(result.errors.join("; "), /profile must be one of standard, budget, free/);
  }
});

test("parseOptions accepts partial and full gsdTiers overrides", () => {
  const partial = parseOptions({ gsdTiers: { heavy: "balanced" } });
  assert.deepEqual(partial.errors, []);
  assert.deepEqual(partial.options?.gsdTiers, { heavy: "balanced" });

  const full = parseOptions({
    gsdTiers: { heavy: "balanced", standard: "light", light: "free" },
  });
  assert.deepEqual(full.errors, []);
  assert.deepEqual(full.options?.gsdTiers, {
    heavy: "balanced",
    standard: "light",
    light: "free",
  });

  const empty = parseOptions({ gsdTiers: {} });
  assert.deepEqual(empty.errors, []);
  assert.deepEqual(empty.options?.gsdTiers, {});
});

test("parseOptions rejects invalid gsdTiers keys, values, and non-objects", () => {
  const badKey = parseOptions({ gsdTiers: { medium: "heavy" } });
  assert.equal(badKey.options, null);
  assert.match(
    badKey.errors.join("; "),
    /gsdTiers\.medium key must be one of heavy, standard, light/,
  );

  const badValue = parseOptions({ gsdTiers: { heavy: "medium" } });
  assert.equal(badValue.options, null);
  assert.match(
    badValue.errors.join("; "),
    /gsdTiers\.heavy must be one of heavy, balanced, light, free/,
  );

  const numericValue = parseOptions({ gsdTiers: { light: 3 } });
  assert.equal(numericValue.options, null);
  assert.match(numericValue.errors.join("; "), /gsdTiers\.light must be one of/);

  for (const bad of ["nope", 42, [], null]) {
    const result = parseOptions({ gsdTiers: bad });
    assert.equal(result.options, null, String(bad));
    assert.match(
      result.errors.join("; "),
      /gsdTiers must be an object mapping GSD routing tiers \(heavy, standard, light\) to OGMO tiers/,
    );
  }
});

test("parseOptions collects multiple errors in one result", () => {
  const result = parseOptions({ plan: "nope", intervalHours: 0, payloadUrl: "http://x" });
  assert.equal(result.options, null);
  assert.equal(result.errors.length, 3);
});
