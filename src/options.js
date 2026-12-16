// Plugin option parsing and validation. Hand-written; unknown keys warn, invalid
// values are collected so the caller can log one line and register nothing.

import { PROFILE_NAMES, GSD_ROUTING_TIERS } from "./mapping.js";
import { PLANS, TIERS, WORKLOADS } from "./payload.js";

/** @type {string} */
export const DEFAULT_PAYLOAD_URL =
  "https://ogmo.dev/ogmo/select.json";

/** @type {number} */
export const DEFAULT_INTERVAL_HOURS = 4;

/** @type {number} */
export const MIN_INTERVAL_HOURS = 1;

/** @type {number} */
export const MAX_INTERVAL_HOURS = 168;

/** @type {readonly string[]} */
export const KNOWN_OPTION_KEYS = [
  "enabled",
  "plan",
  "workload",
  "defaultTier",
  "intervalHours",
  "payloadUrl",
  "profile",
  "opencodeProfile",
  "gsd",
  "gsdProfile",
  "gsdTiers",
  "agents",
];

/**
 * @typedef {Object} PluginOptions
 * @property {boolean} enabled
 * @property {string} plan
 * @property {string} workload
 * @property {string} defaultTier
 * @property {number} intervalHours
 * @property {string} payloadUrl
 * @property {string} profile
 * @property {string} opencodeProfile
 * @property {string} gsd
 * @property {string} gsdProfile
 * @property {Partial<Record<"heavy" | "standard" | "light", string>>} gsdTiers
 * @property {Record<string, string>} agents
 *
 * @typedef {{ options: PluginOptions, warnings: string[], errors: string[] } | { options: null, warnings: string[], errors: string[] }} ParseResult
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates raw `ctx.options` and fills in defaults.
 * @param {unknown} raw
 * @returns {ParseResult}
 */
export function parseOptions(raw) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const errors = [];

  if (raw === undefined || raw === null) {
    raw = {};
  }
  if (!isRecord(raw)) {
    return { options: null, warnings, errors: ["options must be an object"] };
  }

  const unknownKeys = Object.keys(raw).filter((key) => !KNOWN_OPTION_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    warnings.push(`unknown option(s): ${unknownKeys.join(", ")}`);
  }

  /** @type {PluginOptions} */
  const options = {
    enabled: true,
    plan: "go",
    workload: "general",
    defaultTier: "balanced",
    intervalHours: DEFAULT_INTERVAL_HOURS,
    payloadUrl: DEFAULT_PAYLOAD_URL,
    profile: "standard",
    opencodeProfile: "standard",
    gsd: "auto",
    gsdProfile: "standard",
    gsdTiers: {},
    agents: {},
  };

  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === "boolean") {
      options.enabled = raw.enabled;
    } else {
      errors.push("enabled must be a boolean");
    }
  }

  if (raw.plan !== undefined) {
    if (typeof raw.plan === "string" && PLANS.includes(raw.plan)) {
      options.plan = raw.plan;
    } else {
      errors.push(`plan must be one of ${PLANS.join(", ")}`);
    }
  }
  if (raw.workload !== undefined) {
    if (typeof raw.workload === "string" && WORKLOADS.includes(raw.workload)) {
      options.workload = raw.workload;
    } else {
      errors.push(`workload must be one of ${WORKLOADS.join(", ")}`);
    }
  }
  if (raw.defaultTier !== undefined) {
    if (
      typeof raw.defaultTier === "string" &&
      [...TIERS, "off"].includes(raw.defaultTier)
    ) {
      options.defaultTier = raw.defaultTier;
    } else {
      errors.push(`defaultTier must be one of ${[...TIERS, "off"].join(", ")}`);
    }
  }
  if (raw.gsd !== undefined) {
    if (typeof raw.gsd === "string" && ["auto", "on", "off"].includes(raw.gsd)) {
      options.gsd = raw.gsd;
    } else {
      errors.push("gsd must be one of auto, on, off");
    }
  }
  if (raw.profile !== undefined) {
    if (typeof raw.profile === "string" && PROFILE_NAMES.includes(raw.profile)) {
      options.profile = raw.profile;
    } else {
      errors.push(`profile must be one of ${PROFILE_NAMES.join(", ")}`);
    }
  }
  if (raw.opencodeProfile !== undefined) {
    if (
      typeof raw.opencodeProfile === "string" &&
      PROFILE_NAMES.includes(raw.opencodeProfile)
    ) {
      options.opencodeProfile = raw.opencodeProfile;
    } else {
      errors.push(`opencodeProfile must be one of ${PROFILE_NAMES.join(", ")}`);
    }
  }
  if (raw.gsdProfile !== undefined) {
    if (typeof raw.gsdProfile === "string" && PROFILE_NAMES.includes(raw.gsdProfile)) {
      options.gsdProfile = raw.gsdProfile;
    } else {
      errors.push(`gsdProfile must be one of ${PROFILE_NAMES.join(", ")}`);
    }
  }
  // A single `profile` applies to both surfaces unless an individual
  // `opencodeProfile` / `gsdProfile` override is explicitly specified.
  if (raw.opencodeProfile === undefined) {
    options.opencodeProfile = options.profile;
  }
  if (raw.gsdProfile === undefined) {
    options.gsdProfile = options.profile;
  }
  if (raw.gsdTiers !== undefined) {
    if (!isRecord(raw.gsdTiers)) {
      errors.push(
        "gsdTiers must be an object mapping GSD routing tiers (heavy, standard, light) to OGMO tiers",
      );
    } else {
      /** @type {Record<string, string>} */
      const gsdTiers = {};
      for (const [routingTier, ogmoTier] of Object.entries(raw.gsdTiers)) {
        if (!GSD_ROUTING_TIERS.includes(routingTier)) {
          errors.push(
            `gsdTiers.${routingTier} key must be one of ${GSD_ROUTING_TIERS.join(", ")}`,
          );
        } else if (typeof ogmoTier !== "string" || !TIERS.includes(ogmoTier)) {
          errors.push(`gsdTiers.${routingTier} must be one of ${TIERS.join(", ")}`);
        } else {
          gsdTiers[routingTier] = ogmoTier;
        }
      }
      options.gsdTiers = gsdTiers;
    }
  }

  if (raw.intervalHours !== undefined) {
    const value = raw.intervalHours;
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= MIN_INTERVAL_HOURS &&
      value <= MAX_INTERVAL_HOURS
    ) {
      options.intervalHours = value;
    } else {
      errors.push(
        `intervalHours must be an integer between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS}`,
      );
    }
  }

  if (raw.payloadUrl !== undefined) {
    const value = raw.payloadUrl;
    if (typeof value === "string" && value.startsWith("https://")) {
      options.payloadUrl = value;
    } else {
      errors.push("payloadUrl must use HTTPS");
    }
  }

  if (raw.agents !== undefined) {
    if (!isRecord(raw.agents)) {
      errors.push("agents must be an object mapping agent ids to tiers");
    } else {
      /** @type {Record<string, string>} */
      const agents = {};
      for (const [agentId, tier] of Object.entries(raw.agents)) {
        if (agentId === "") {
          errors.push("agents keys must be non-empty agent ids");
        } else if (typeof tier !== "string" || !TIERS.includes(tier)) {
          errors.push(`agents.${agentId} must be one of ${TIERS.join(", ")}`);
        } else {
          agents[agentId] = tier;
        }
      }
      options.agents = agents;
    }
  }

  if (errors.length > 0) {
    return { options: null, warnings, errors };
  }
  return { options, warnings, errors };
}
