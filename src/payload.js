// Payload fetch, validation, and tier selection.
//
// Validation is hand-written instead of zod so the plugin needs no runtime
// dependencies.

/** @type {readonly string[]} */
export const PLANS = ["go", "go-plus", "go-teams"];

/** @type {readonly string[]} */
export const WORKLOADS = ["general", "engineering", "fast"];

/** @type {readonly string[]} */
export const TIERS = ["heavy", "balanced", "light", "free"];

/** @type {number} */
export const SUPPORTED_SCHEMA_VERSION = 1;

// Sync must finish well inside any caller's budget, so the fetch gets 20 seconds.
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;
const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;

// An OpenCode Go model id: the "opencode-go/" provider prefix and a slug of letters,
// digits, dots, underscores, and hyphens. Anything else is refused before it is applied.
/** @type {RegExp} */
export const MODEL_ID_PATTERN = /^opencode-go\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * @typedef {Record<string, string | null>} TierModels
 * @typedef {{ tiers: TierModels, generatedAt: string | null }} Selection
 * @typedef {{ fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number }} FetchOptions
 */

export class PayloadError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "PayloadError";
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates one `{ tiers, generated_at? }` selection object.
 * @param {unknown} value
 * @returns {{ issues: string[] } | { tiers: TierModels, generatedAt: string | undefined }}
 */
function parseSelection(value) {
  /** @type {string[]} */
  const issues = [];
  if (!isRecord(value)) {
    return { issues: ["(root): expected an object"] };
  }
  if (value.generated_at !== undefined && typeof value.generated_at !== "string") {
    issues.push("generated_at: expected a string");
  }
  const tiersValue = value.tiers;
  if (!isRecord(tiersValue)) {
    issues.push("tiers: expected an object");
  } else {
    for (const tier of TIERS) {
      const model = tiersValue[tier];
      // The optimizer publishes "" when no free-tier model is available. Accept
      // "" and null as unavailable (normalized to null) while still rejecting
      // invalid model ids and empty paid tiers.
      if (tier === "free" && (model === "" || model === null)) {
        continue;
      }
      if (typeof model !== "string") {
        issues.push(`tiers.${tier}: expected a string`);
      } else if (!MODEL_ID_PATTERN.test(model)) {
        issues.push(`tiers.${tier}: not an opencode-go/<model> id`);
      }
    }
  }
  if (issues.length > 0) {
    return { issues };
  }
  const tiers = /** @type {Record<string, unknown>} */ (tiersValue);
  return {
    tiers: {
      heavy: /** @type {string} */ (tiers.heavy),
      balanced: /** @type {string} */ (tiers.balanced),
      light: /** @type {string} */ (tiers.light),
      free:
        typeof tiers.free === "string" && tiers.free !== ""
          ? tiers.free
          : null,
    },
    generatedAt:
      typeof value.generated_at === "string" ? value.generated_at : undefined,
  };
}

/**
 * Picks the four tier models for one plan and workload out of a parsed `select.json`.
 * The optimizer publishes `plans.<plan>.profiles.<workload>.tiers`; the plan's own
 * `tiers` are its `general` workload, so they are the fallback only for `general`.
 * @param {unknown} raw
 * @param {string} plan
 * @param {string} workload
 * @returns {Selection}
 */
export function selectTiers(raw, plan, workload) {
  if (!isRecord(raw)) {
    throw new PayloadError(
      "Payload is not an optimizer select.json: (root): expected an object",
    );
  }
  /** @type {string[]} */
  const issues = [];
  if (typeof raw.schema_version !== "number" || Number.isNaN(raw.schema_version)) {
    issues.push("schema_version: expected a number");
  }
  if (raw.generated_at !== undefined && typeof raw.generated_at !== "string") {
    issues.push("generated_at: expected a string");
  }
  if (!isRecord(raw.plans)) {
    issues.push("plans: expected an object");
  }
  if (issues.length > 0) {
    throw new PayloadError(
      `Payload is not an optimizer select.json: ${issues.join("; ")}`,
    );
  }
  const schemaVersion = /** @type {number} */ (raw.schema_version);
  if (schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    throw new PayloadError(
      `Unsupported payload schema_version ${schemaVersion}; this plugin reads version ${SUPPORTED_SCHEMA_VERSION}`,
    );
  }
  const plans = /** @type {Record<string, unknown>} */ (raw.plans);
  const planEntry = plans[plan];
  if (planEntry === undefined) {
    const available = Object.keys(plans).join(", ") || "none";
    throw new PayloadError(`Plan "${plan}" is not in the payload (available: ${available})`);
  }
  if (!isRecord(planEntry)) {
    throw new PayloadError(`Plan "${plan}" is malformed: (root): expected an object`);
  }
  /** @type {string[]} */
  const planIssues = [];
  if (planEntry.generated_at !== undefined && typeof planEntry.generated_at !== "string") {
    planIssues.push("generated_at: expected a string");
  }
  if (planEntry.profiles !== undefined && !isRecord(planEntry.profiles)) {
    planIssues.push("profiles: expected an object");
  }
  if (planIssues.length > 0) {
    throw new PayloadError(`Plan "${plan}" is malformed: ${planIssues.join("; ")}`);
  }

  const profiles = isRecord(planEntry.profiles) ? planEntry.profiles : undefined;
  const workloadEntry = profiles?.[workload];
  /** @type {{ tiers: TierModels, generatedAt: string | undefined }} */
  let selection;
  if (workloadEntry !== undefined) {
    const parsed = parseSelection(workloadEntry);
    if ("issues" in parsed) {
      throw new PayloadError(
        `Workload "${workload}" of plan "${plan}" is malformed: ${parsed.issues.join("; ")}`,
      );
    }
    selection = parsed;
  } else if (workload === "general") {
    const parsed = parseSelection(planEntry);
    if ("issues" in parsed) {
      throw new PayloadError(
        `Plan "${plan}" is malformed: ${parsed.issues.join("; ")}`,
      );
    }
    selection = parsed;
  } else {
    throw new PayloadError(`Workload "${workload}" is not published for plan "${plan}"`);
  }

  const generatedAt =
    selection.generatedAt ??
    (typeof raw.generated_at === "string" ? raw.generated_at : null);
  return { tiers: selection.tiers, generatedAt };
}

/**
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new PayloadError(`Payload is ${declared} bytes; the limit is ${maxBytes}`);
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PayloadError(`Payload exceeds the ${maxBytes}-byte limit`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Redirects are followed by hand so that a hop to plain HTTP is refused before any
// request leaves the machine unencrypted.
/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {AbortSignal} signal
 * @returns {Promise<Response>}
 */
async function fetchFollowingHttpsRedirects(fetchImpl, url, signal) {
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(target, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal,
    });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) {
      return response;
    }
    await response.body?.cancel();
    target = new URL(location, target).toString();
    if (!target.startsWith("https://")) {
      throw new PayloadError("The payload URL redirected to a non-HTTPS location");
    }
  }
  throw new PayloadError(`The payload URL redirected more than ${MAX_REDIRECTS} times`);
}

/**
 * Fetches and JSON-parses the payload: HTTPS only, every redirect target HTTPS,
 * at most 3 redirects, 20 s timeout, 5 MB cap.
 * @param {string} url
 * @param {FetchOptions} [options]
 * @returns {Promise<unknown>}
 */
export async function fetchPayload(url, options = {}) {
  if (!url.startsWith("https://")) {
    throw new PayloadError("The payload URL must use HTTPS");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? FETCH_TIMEOUT_MS);
  let text;
  try {
    const response = await fetchFollowingHttpsRedirects(fetchImpl, url, controller.signal);
    if (!response.ok) {
      throw new PayloadError(`Payload request failed with HTTP ${response.status}`);
    }
    text = await readCapped(response, options.maxBytes ?? MAX_PAYLOAD_BYTES);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new PayloadError("Payload request timed out");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    throw new PayloadError("Payload is not valid JSON");
  }
}
