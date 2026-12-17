// Fake OpenCode v2 plugin context for tests.
//
// Reproduces the verified two-phase transform ordering: each pass rebuilds
// the draft from built-in agents, runs the first registered transform
// (phase 1, which sees only built-ins), merges the `.md` loader agents, then
// runs transforms registered during the pass (phase 2). `reload()` re-runs a
// pass immediately, mirroring the probe. Assertions can then check observable
// outcomes: effective agents, effective default model, recorded editor
// updates, reload counts, disposals, and storage contents.
//
// `overwritesAfterPhase2` (agent id -> model id) registers, right after the
// plugin's phase-2 transform, an extra transform that overwrites the given
// agents on every pass — the "another transform is overriding us" scenario.

/**
 * @param {any} agent
 * @returns {any}
 */
function cloneAgent(agent) {
  return structuredClone(agent);
}

/**
 * @param {any} model
 * @returns {{ id: string, providerID: string } | undefined}
 */
function toRef(model) {
  if (model === undefined || model === null) return undefined;
  if (typeof model === "string") {
    const slash = model.indexOf("/");
    return slash === -1
      ? { id: model, providerID: "" }
      : { id: model.slice(slash + 1), providerID: model.slice(0, slash) };
  }
  return { id: model.id, providerID: model.providerID };
}

/**
 * @param {any} input
 * @returns {any}
 */
function normalizeAgent(input) {
  return {
    id: input.id,
    model: toRef(input.model),
    mode: input.mode,
    description: input.description,
  };
}

const DEFAULT_BUILTINS = [
  { id: "build", mode: "primary", description: "The default agent." },
  { id: "general", mode: "subagent", description: "General-purpose agent." },
  { id: "explore", mode: "subagent", description: "Exploration agent." },
  { id: "plan", mode: "primary", description: "Plan agent." },
];

/**
 * @param {any} [opts]
 * @returns {any}
 */
export function createFakeCtx(opts = {}) {
  const builtinsInput = opts.builtins ?? DEFAULT_BUILTINS;
  const loadedInput = opts.loadedAgents ?? [];
  /** @type {Map<string, any>} */
  const builtins = new Map(
    builtinsInput.map((/** @type {any} */ a) => [a.id, normalizeAgent(a)]),
  );
  /** @type {Map<string, any>} */
  const loaded = new Map(
    loadedInput.map((/** @type {any} */ a) => [a.id, normalizeAgent(a)]),
  );
  /** @type {{ providerID: string, modelID: string } | null} */
  const baseDefault =
    opts.initialDefault === undefined || opts.initialDefault === null
      ? null
      : (() => {
          const ref = toRef(opts.initialDefault);
          return ref ? { providerID: ref.providerID, modelID: ref.id } : null;
        })();
  /** @type {Map<string, unknown>} */
  const storageMap = opts.storageMap ?? new Map();
  /** @type {Set<string>} */
  const brokenUpdates = new Set(opts.brokenUpdates ?? []);
  /** @type {Set<string>} */
  const brokenGets = new Set(opts.brokenGets ?? []);
  /** @type {Record<string, string>} */
  const lateOverwrites = opts.overwritesAfterPhase2 ?? {};
  let lateOverwriteRegistered = false;

  /** @type {any} */
  const records = {
    registrationsMade: { agent: 0, model: 0 },
    disposeCalls: [],
    updateCalls: [],
    defaultSets: [],
    reloadCounts: { agent: 0, model: 0 },
    passRecords: [],
    passesRun: { agent: 0, model: 0 },
  };

  /** @type {Array<{ cb: any, disposed: boolean }>} */
  const agentCallbacks = [];
  /** @type {Array<{ cb: any, disposed: boolean }>} */
  const modelCallbacks = [];

  /** @type {Map<string, any>} */
  let effectiveAgents = new Map();
  for (const [id, agent] of builtins) effectiveAgents.set(id, cloneAgent(agent));
  for (const [id, agent] of loaded) effectiveAgents.set(id, cloneAgent(agent));
  /** @type {any} */
  let effectiveDefault = baseDefault ? { ...baseDefault } : null;

  /**
   * @param {"agent" | "model"} domain
   */
  function makeTransform(domain) {
    return async (/** @type {any} */ cb) => {
      records.registrationsMade[domain] += 1;
      const registration = { cb, disposed: false };
      (domain === "agent" ? agentCallbacks : modelCallbacks).push(registration);
      if (
        domain === "agent" &&
        records.registrationsMade.agent === 2 &&
        !lateOverwriteRegistered &&
        Object.keys(lateOverwrites).length > 0
      ) {
        // The second agent registration is the plugin's phase 2 (registered
        // from inside phase 1): queue the overwriter right behind it so it
        // runs after phase 2 on this and every later pass.
        lateOverwriteRegistered = true;
        const overwriteRegistration = {
          cb: (/** @type {any} */ editor) => {
            for (const [id, model] of Object.entries(lateOverwrites)) {
              const ref = toRef(model);
              editor.update(id, (/** @type {any} */ agent) => {
                agent.model = ref;
              });
            }
          },
          disposed: false,
        };
        agentCallbacks.push(overwriteRegistration);
      }
      return {
        dispose() {
          if (!registration.disposed) {
            registration.disposed = true;
            records.disposeCalls.push(domain);
          }
        },
      };
    };
  }

  /** @param {number} pass */
  function makeAgentEditor(/** @type {Map<string, any>} */ draft, pass) {
    return {
      list: () => [...draft.values()].map(cloneAgent),
      /** @param {string} id */
      get: (id) => {
        if (brokenGets.has(id)) throw new Error(`editor get down for ${id}`);
        const agent = draft.get(id);
        return agent ? cloneAgent(agent) : undefined;
      },
      /**
       * @param {string} id
       * @param {(agent: any) => void} mutate
       */
      update: (id, mutate) => {
        records.updateCalls.push({ id, pass });
        if (brokenUpdates.has(id)) return;
        const agent = draft.get(id) ?? { id, model: undefined, mode: undefined, description: undefined };
        mutate(agent);
        draft.set(id, agent);
      },
      default: () => {},
      /** @param {string} id */
      remove: (/** @type {string} */ id) => {
        draft.delete(id);
      },
    };
  }

  /** @param {number} pass */
  function makeModelEditor(/** @type {{ value: any }} */ draftDefault, pass) {
    return {
      list: () => [],
      get: () => undefined,
      update: () => {},
      remove: () => {},
      default: {
        get: () => draftDefault.value,
        /** @param {string} providerID @param {string} modelID */
        set: (providerID, modelID) => {
          records.defaultSets.push({ providerID, modelID, pass });
          draftDefault.value = { providerID, modelID };
        },
      },
    };
  }

  async function runAgentPass() {
    const pass = ++records.passesRun.agent;
    /** @type {Map<string, any>} */
    const draft = new Map(
      [...builtins.entries()].map(([id, a]) => [id, cloneAgent(a)]),
    );
    let loaderDone = false;
    for (let i = 0; i < agentCallbacks.length; i += 1) {
      if (i === 1 && !loaderDone) {
        for (const [id, agent] of loaded) draft.set(id, cloneAgent(agent));
        loaderDone = true;
      }
      const registration = agentCallbacks[i];
      if (registration.disposed) continue;
      const editor = makeAgentEditor(draft, pass);
      records.passRecords.push({
        domain: "agent",
        pass,
        callbackIndex: i,
        ids: editor.list().map((/** @type {any} */ a) => a.id),
      });
      await registration.cb(editor);
    }
    if (!loaderDone) {
      for (const [id, agent] of loaded) draft.set(id, cloneAgent(agent));
    }
    effectiveAgents = draft;
  }

  async function runModelPass() {
    const pass = ++records.passesRun.model;
    const draftDefault = { value: baseDefault ? { ...baseDefault } : null };
    for (let i = 0; i < modelCallbacks.length; i += 1) {
      const registration = modelCallbacks[i];
      if (registration.disposed) continue;
      await registration.cb(makeModelEditor(draftDefault, pass));
    }
    effectiveDefault = draftDefault.value;
  }

  const ctx = {
    options: opts.options ?? {},
    location: { directory: opts.directory ?? "/workspace" },
    storage: {
      /** @param {string} key */
      async get(key) {
        const value = storageMap.get(key);
        return value === undefined ? undefined : structuredClone(value);
      },
      /**
       * @param {string} key
       * @param {unknown} value
       */
      async set(key, value) {
        storageMap.set(key, structuredClone(value));
      },
      /** @param {string} key */
      async remove(key) {
        storageMap.delete(key);
      },
      async scan() {
        return [];
      },
    },
    agent: {
      transform: makeTransform("agent"),
      async reload() {
        records.reloadCounts.agent += 1;
        await runAgentPass();
      },
      /** @param {{ agentID: string }} input */
      async get({ agentID }) {
        const agent = effectiveAgents.get(agentID);
        if (!agent) throw new Error(`Agent not found: ${agentID}`);
        return { data: cloneAgent(agent) };
      },
      async list() {
        return { data: [...effectiveAgents.values()].map(cloneAgent) };
      },
    },
    model: {
      transform: makeTransform("model"),
      async reload() {
        records.reloadCounts.model += 1;
        await runModelPass();
      },
      async default() {
        return { data: effectiveDefault ? { ...effectiveDefault } : null };
      },
      async list() {
        return { data: [] };
      },
    },
  };

  return {
    ctx,
    records,
    storageMap,
    /** Runs one agent pass and one model pass, in registration order. */
    async settle() {
      await runAgentPass();
      await runModelPass();
    },
    /** @param {string} id */
    effectiveAgent(id) {
      const agent = effectiveAgents.get(id);
      return agent ? cloneAgent(agent) : undefined;
    },
    effectiveDefaultString() {
      return effectiveDefault
        ? `${effectiveDefault.providerID}/${effectiveDefault.modelID}`
        : null;
    },
    /**
     * @param {string} id
     * @param {number} pass
     */
    updatesFor(id, pass) {
      return records.updateCalls.filter(
        (/** @type {any} */ c) => c.id === id && c.pass === pass,
      ).length;
    },
  };
}
