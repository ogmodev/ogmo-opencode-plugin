// Helpers for the vendored real payload (test/fixtures/select.json).

import { readFileSync } from "node:fs";

/**
 * @typedef {{ heavy: string, balanced: string, light: string, free: string }} FixtureTiers
 */

/** @returns {unknown} */
export function loadFixture() {
  const text = readFileSync(new URL("./fixtures/select.json", import.meta.url), "utf8");
  return JSON.parse(text);
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
export function cloneUnknown(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * @param {unknown} value
 * @param {string} context
 * @returns {Record<string, unknown>}
 */
export function asRecord(value, context) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`fixture ${context} is not an object`);
  }
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} context
 * @returns {string}
 */
export function asString(value, context) {
  if (typeof value !== "string") {
    throw new Error(`fixture ${context} is not a string`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} context
 * @returns {FixtureTiers}
 */
export function tierSetFrom(value, context) {
  const record = asRecord(value, context);
  return {
    heavy: asString(record.heavy, `${context}.heavy`),
    balanced: asString(record.balanced, `${context}.balanced`),
    light: asString(record.light, `${context}.light`),
    free: asString(record.free, `${context}.free`),
  };
}

/**
 * @param {unknown} fixture
 * @param {string} plan
 * @returns {Record<string, unknown>}
 */
export function planEntry(fixture, plan) {
  const plans = asRecord(asRecord(fixture, "root").plans, "plans");
  return asRecord(plans[plan], `plans.${plan}`);
}

/**
 * @param {unknown} fixture
 * @param {string} plan
 * @param {string} workload
 * @returns {Record<string, unknown>}
 */
export function workloadEntry(fixture, plan, workload) {
  const profiles = asRecord(planEntry(fixture, plan).profiles, `plans.${plan}.profiles`);
  return asRecord(profiles[workload], `plans.${plan}.profiles.${workload}`);
}

/**
 * @param {unknown} fixture
 * @param {string} plan
 * @param {string} workload
 * @returns {FixtureTiers}
 */
export function fixtureTiers(fixture, plan, workload) {
  return tierSetFrom(
    workloadEntry(fixture, plan, workload).tiers,
    `plans.${plan}.profiles.${workload}.tiers`,
  );
}

/**
 * @param {unknown} fixture
 * @param {string} plan
 * @returns {FixtureTiers}
 */
export function fixturePlanTiers(fixture, plan) {
  return tierSetFrom(planEntry(fixture, plan).tiers, `plans.${plan}.tiers`);
}

/**
 * @param {unknown} fixture
 * @param {string} plan
 * @param {string} workload
 * @returns {string | null}
 */
export function fixtureGeneratedAt(fixture, plan, workload) {
  const own = workloadEntry(fixture, plan, workload).generated_at;
  if (typeof own === "string") return own;
  const root = asRecord(fixture, "root");
  return typeof root.generated_at === "string" ? root.generated_at : null;
}
