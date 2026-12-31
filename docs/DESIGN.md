# DESIGN: OGMO OpenCode model plugin

Status: design only, not implemented.
Target: OpenCode v2 plugin API (verified against OpenCode v2.4.5).
Names (decided): plugin id `ogmo`, package `ogmo-opencode-plugin`, repository
`ogmodev/ogmo-opencode-plugin`. The name lives in one module (`src/brand.js`):
`PLUGIN_ID = "ogmo"` and `LOG_PREFIX = "[ogmo]"`.
No other code hardcodes the repository name.

## Goal

OGMO is a general OpenCode v2 plugin that keeps OpenCode's model choices aligned with the
models the [OGMO optimizer](https://github.com/ogmodev/ogmo) at
[ogmo.dev/ogmo](https://ogmo.dev/ogmo/) selects, reading its payload at
`https://ogmo.dev/ogmo/select.json`. It does three things, in priority order:

1. **Default model at startup.** Set OpenCode's default model to the optimizer pick for a
   user-configurable tier role (`heavy`, `balanced`, `light`, `free`; default `balanced`),
   resolved through the active OpenCode tier profile.
2. **Build and plan models.** Set the model of OpenCode's built-in `build` and `plan` agents
   to the optimizer pick for `defaultTier` resolved through the active OpenCode tier profile
   (the same model as the default model in item 1), model only. No tier agents are created.
3. **GSD add-on.** When open-gsd is present, set every `gsd-*` agent's model from the shared
   profile pool and the agent-to-role mapping in [GSD add-on](#gsd-add-on). This replaces stale
   baked models and runtime fallbacks instead of editing the generated `gsd-*.md` files.

It refreshes on a schedule (default every 4 hours), is idempotent, and never fails silently:
a failed refresh keeps the last good payload and logs a visible error.

### Safety and operating constraints

These constraints apply to this design work and to the probes, and the shipped plugin keeps the
config-write part of them:

- The design and probes do not modify the user's OpenCode config directory, GSD
  configuration, or any running OpenCode process. Nothing is restarted.
- Runtime experiments use an isolated config directory. `OPENCODE_CONFIG_DIR` is the config
  directory and wins over `XDG_CONFIG_HOME`; `HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and
  `XDG_STATE_HOME` are isolated too. Isolation is proven with `opencode debug paths` before
  anything is written (see [Probe transcript](#probe-transcript)).
- The plugin never writes user configuration. It applies models in memory through the v2
  transform API and caches only in OpenCode's own plugin storage.
- No secrets are printed. The payload is public; plugin options may contain no credentials by
  design.

## Verified OpenCode v2 API

Every claim below is backed by the probe at `scripts/probe-ogmo-plugin.sh`, by a file and line in
an installed artifact, or both. The probe is self-contained and isolated.

### The installed OpenCode loads the v2 plugin API, not v1 hooks

| Claim | Evidence |
|---|---|
| The installed binary is `opencode v2.4.5`. | `opencode --version` → `opencode v2.4.5`. |
| OpenCode 2.x calls a v2 `setup(ctx)` entrypoint; 1.x loaded the v1 `server` hooks object. | The installed GSD core plugin in the OpenCode config dir's `plugins` directory documents this in its v2 adapter ("OpenCode 2.x calls `setup(ctx)` … 1.x loads `server`"); the probe log shows `setup()` being called. |
| A v1-only plugin is not called by v2.4.5. | A probe plugin exporting only `server()` with a `config` hook wrote no log line under v2.4.5. |
| The v1 hook types still installed locally are stale for this binary. | In `@opencode-ai/plugin@1.14.50`, `dist/index.d.ts` defines `Hooks`, with the v1 `config` hook. |
| The v2 types ship in the current npm package under a subpath. | `npm view @opencode-ai/plugin versions` ends at `1.19.6`. In `@opencode-ai/plugin@1.19.6`: `dist/v2/promise/plugin.d.ts:4` (`setup: (context: PluginContext) => Promise<void> \| void`), `dist/v2/promise/registration.d.ts:2` (`dispose`), `:5` (`reload`), `dist/v2/effect/agent.d.ts:11` (`transform: AgentDraft`). |
| There is no plugin package version that equals the binary version. | `npm view @opencode-ai/plugin@2.4.5 version` → `E404 No match found for version 2.4.5`. Binary and plugin package versions are decoupled. |

**Minimum supported OpenCode version: 2.4.5**, the version this design was verified on. The v2
plugin API appeared in the 2.x line (gsd-core's own adapter comments cite verification on 2.0.27
for tool hooks), but `ctx.model.default.set`, `ctx.storage` and the transform-ordering behavior
used here are verified only on 2.4.5. There is no `engines.opencode` declaration: nothing has
verified that OpenCode reads such a field. Instead, the minimum is enforced at runtime by the
API-surface guard — at `setup` time the plugin checks that `ctx.agent?.transform`,
`ctx.model?.transform` and `ctx.storage` exist. If they do not, it logs one clear line and
registers no transforms.

**OpenCode v1 is not supported.** There is no v1 fallback, no `server()` shim and no v1 hook
adapter. On v1 the package has no `server` export, so v1's plugin loader rejects it rather than
silently running a partial plugin. The failure should be loud by construction; the README states
that v1 is unsupported.

### Plugin discovery and options

- OpenCode scans **both** `<config>/plugin` and `<config>/plugins` for `.js`/`.ts` files,
  directories and symlinks. The v2.4.5 binary's `PluginSourceDirectory.discover` uses
  `qp = ["plugin", "plugins"]`. Probe run 3 loads one plugin from each directory and asserts both
  markers.
- The `plugins` array in `opencode.json(c)` in the OpenCode config dir also registers plugins.
  Entries may be a package spec string or an object
  `{ "package": "...", "options": { ... } }`.
- **The tuple form is rejected by 2.4.5.** The TypeScript type says
  `Array<string | [string, PluginOptions]>` (`@opencode-ai/plugin@1.19.6 dist/index.d.ts`), but
  `["./ext/opt-plugin", {"foo":"bar"}]` produced
  `configuration normalization diagnostic … $.plugins.0 kind=invalid action="skipped malformed recognized value"`.
  Use the object form.
- **Options only flow through the `opencode.json` entry.** A plugin loaded from the plugins
  directory receives `ctx.options = {}`; an entry
  `{"package": "./ext/opt-plugin", "options": {"foo": "bar"}}` produced
  `options={"foo":"bar"}` (probe log; `ctx.options` is part of `PluginContext` in
  `@opencode-ai/plugin@1.19.6 dist/v2/promise/context.d.ts:12`).
- Local entries are directories, resolved relative to the config file. A file path is rejected
  with "configured plugin path must be a directory" (v2.4.5 binary, `ConfigPluginSource.scan`).

### Config isolation

`opencode debug paths` proves the following on 2.4.5:

| Environment | `config` path |
|---|---|
| `OPENCODE_CONFIG_DIR=<dir>` only | `<dir>` |
| `XDG_CONFIG_HOME=<dir>` only | `<dir>/opencode` |
| both set | `OPENCODE_CONFIG_DIR` wins |

`HOME` controls the default OpenCode directory under the home directory and the other XDG
defaults. Every probe in this design sets
`OPENCODE_CONFIG_DIR`, `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME` and
`XDG_STATE_HOME` inside one `mktemp -d`, then asserts the reported paths before running.

### Context surface used by OGMO

The v2 `setup(ctx)` context observed on 2.4.5 exposes:
`app, location, options, agent, aisdk, command, credential, event, experimental, generate, model,
provider, integration, mcp, permission, plugin, reference, rpc, skill, storage, tool, vcs,
websearch, worktree, session, shell`.

| Surface | API used | Evidence |
|---|---|---|
| `ctx.options` | Plugin options from the `opencode.json` entry. | Probe log `options={"plan":"go",...}`. |
| `ctx.agent` | `get`, `list`, `transform`, `reload`. | Probe log of `Object.keys(ctx.agent)`. `AgentDraft` (`list/get/default/update/remove`) is typed at `@opencode-ai/plugin@1.19.6 dist/v2/effect/agent.d.ts:3-9`. |
| `ctx.model` | `list`, `default`, `transform`, `reload`; the transform editor has `list/get/update/remove/default/provider`, where `default` is `{ get, set }` and `set` takes two arguments. | Probe log of `Object.keys` and a successful `default.set("opencode","subq-savant-1.4-free")`; `ctx.model.default()` then returned that model. |
| Agent `mode` | `"subagent" \| "primary" \| "all"`. | `@opencode-ai/sdk@1.14.50 dist/v2/gen/types.gen.d.ts:1230-1241` (`Agent` type). `primary` means directly selectable; `subagent` is reachable only through the subagent tool; `all` is both. |
| `ctx.storage` | `get`, `set`, `remove`, `scan`; a per-plugin key-value store that persists across processes in `opencode.db` under the data dir. | Two probe runs: the second run read `{"run":1,...}` written by the first; the key is stored as `plugin:<id>:<key>` in `opencode.db`. |
| `ctx.plugin` | Only `list` on 2.4.5, despite the published type declaring `add`/`remove` (`@opencode-ai/plugin@1.19.6 dist/v2/promise/plugin.d.ts:7-10`). | Probe log `plugin keys=list`; `ctx.plugin.add` was undefined. |
| `ctx.event` | Async event subscription. No startup events were observed in a 600 ms window, so OGMO does not depend on events. | Probe log `event types=[]`. |
| Disposal | A function returned from `setup` is pushed onto the plugin's cleanup list and called at shutdown. Transform registrations also return `{ dispose }`. | Probe log `dispose called`; `@opencode-ai/plugin@1.19.6 dist/v2/promise/registration.d.ts:2`. |
| Timers | `setTimeout` works inside the server process; the probe waits 150 ms and the refresh path waits too. | Probe delays and refresh assertions. |

### Transform ordering and the two-phase pattern

This is the least obvious part of the design, and it was measured rather than assumed.

- Agent transforms run in registration order, and each pass rebuilds a draft from the base state.
  A transform registered during `setup` therefore runs **before** the `agent.md` loader's
  transform: the probe's `agent-phase1` list contains only the built-in agents
  (`build, general, explore, compaction, title, summary, plan`), so it cannot see the agents that
  come from `.md` files. An `editor.update` there is upserted into the draft, but the loader's
  later transform overwrites it (observed with `probe-agent` in the ordering probe).
- A follow-up transform registered **from inside** the first transform is appended to the same
  set and runs later in the same pass, after the `.md` loader. The probe's `agent-phase2` list
  contains `gsd-probe` and `probe-agent`, and the final models are the plugin's.
- The same pattern applies to `ctx.model.transform` for the default model.

Because the ordering is an implementation detail rather than a documented contract, OGMO treats
it defensively:

1. Phase 1 registers phase 2 once.
2. Phase 2 applies the desired state and records it.
3. End-state verification compares the real agent/model state with the desired state from
   outside the transforms (after the startup application and after each reload, via
   `ctx.agent.get` / `ctx.model.default()`). Agents that did not end on the desired model are
   named in one visible warning, and only verification-confirmed state is recorded as applied,
   so a failed or overwritten application is retried on the next refresh. The default model is
   recorded only when the readback confirms it. A readback that differs is kept out of the
   agent warning and instead logs one notice line per distinct actual/desired pair —
   `default model reads back as <actual>, not <desired> (the provider may be unavailable or
   another plugin may override the default)` — never repeated for the same pair, so a real
   override (or a host falling back to a built-in default when the payload model is not
   registered locally) stays visible without becoming an agent warning. A default that was
   previously confirmed and then drifts counts as a failed verification: the cycle falls through,
   reloads the model domain once, and records the readback as unconfirmed, after which it is
   treated like the host-fallback case (notice only, no reload loop).

The probe passes this pattern repeatedly (three consecutive full runs). The ordering contract
remains an open question.

### Probe transcript

```
$ scripts/probe-ogmo-plugin.sh /path/to/opencode
PASS isolation: home <tmpdir>/home data <tmpdir>/data/opencode config <tmpdir>/config state <tmpdir>/state/opencode
PASS options: ctx.options came from the opencode.json plugins entry
PASS ordering: phase1 ran before the agent.md loader, phase2 after it
PASS gsd detection: gsd-probe visible in phase2
PASS transform: probe-agent ended on provider-b/model-b
PASS build/plan: build and plan ended on the selected tier model, no ogmo-* agents created
PASS gsd mapping: unknown gsd-* agent defaulted to balanced
PASS default model: ctx.model.transform set it to the configured tier
PASS reload: refreshed agent and default models applied without a restart
PASS discovery: both <config>/plugin and <config>/plugins are scanned
PASS precedence: plugin default outranks the static opencode.json model key
PASS precedence: an explicit -m flag outranks the plugin default
ALL PROBES PASSED
```

What each assertion proves:

| Assertion | API claim |
|---|---|
| isolation | `OPENCODE_CONFIG_DIR` + XDG vars fully isolate the run. |
| options | `ctx.options` receives the `opencode.json` entry options. |
| ordering | Setup-time transforms precede the `.md` loader; a nested transform follows it. |
| gsd detection | `gsd-*` ids are visible in the phase-2 editor list. |
| transform | `editor.update(id, a => a.model = …)` changes an agent's effective model. |
| build/plan | `editor.update` sets a built-in agent's model and its `mode: "primary"` persists. |
| gsd mapping | The mapping falls back to `balanced` for an unknown `gsd-*` agent. |
| default model | `editor.default.set(providerID, modelID)` sets OpenCode's default model. |
| reload | `ctx.agent.reload()` / `ctx.model.reload()` re-apply refreshed desired state. |
| discovery | Both plugin directories are scanned. |
| precedence | `-m` > plugin default > static `opencode.json` `model` > built-in default, in a real `opencode run`. |

## Default model

OGMO sets OpenCode's default model at startup and after every payload change:

```ts
// phase 2 of ctx.model.transform
const [providerID, ...rest] = modelId.split("/");
editor.default.set(providerID, rest.join("/"));
```

- `defaultTier` chooses which optimizer tier role supplies the model. It defaults to `balanced`
  and accepts `heavy`, `balanced`, `light`, `free` or `off`. The role is resolved through the
  active OpenCode profile (see [Shared tier profiles](#shared-tier-profiles)): under `budget`,
  `balanced` resolves to `light`, and `heavy` resolves to `balanced`. With `off`, OGMO
  registers no model transform.
- The model id must be `opencode-go/<slug>` after validation; the provider prefix is taken
  from the payload, not hardcoded.
- Idempotence: the refresh run compares the desired model with the recorded applied model and
  with the live `ctx.model.default()` (read asynchronously, outside the transform). Inside a
  transform, `editor.default.get()` is empty until the draft sets it, so the transform is not the
  comparison point. If nothing differs, no `set` is issued and no reload follows.
- Refresh: when the desired default changes, OGMO calls `ctx.model.reload()`. The probe proves
  that a changed desired value re-applies through the same phase-2 transform.
- Precedence, measured in a real `opencode run` on 2.4.5 (probe run 4): an explicit `-m` flag
  wins, then the plugin default, then the static `opencode.json` `model` key, then OpenCode's
  built-in default. Two fake OpenAI-compatible providers on `127.0.0.1` recorded which model
  each request targeted. With both a static `model` and the plugin default present, the request
  went to the plugin's model. The static key works when no plugin sets a default.
- Consequence: enabling OGMO's default model **replaces** a `model` the user pinned in
  `opencode.json`. `defaultTier: "off"` leaves the default model (and the tier-derived
  `build`/`plan` models) alone so that a pinned `model` (for example a self-hosted model)
  keeps working while the GSD add-on still applies. At startup, OGMO logs the tier and model
  it set as the default, so the override is visible.
- `ctx.model.default()` does not reflect the static `model` key, so OGMO cannot detect a pinned
  model from inside the plugin. The `off` value is the explicit opt-out.

## Build and plan models

OGMO does not create tier agents. Instead, through the phase-2 agent transform, it sets the
model of OpenCode's built-in primary agents `build` and `plan`:

| Agent id | Model |
|---|---|
| `build` | `tiers[profileMap[defaultTier]]` |
| `plan` | `tiers[profileMap[defaultTier]]` |

Both agents carry the same model: the default-tier model resolved through the active
OpenCode profile (see [Shared tier profiles](#shared-tier-profiles)), which is also the
default model. For example, the `standard` profile with the default `balanced` tier gives
both agents the `balanced` model; `budget` with `balanced` gives them `light`; `free` gives
them `free`.

**Model only.** `build` and `plan` are built-in primary agents with their own mode and
description. OGMO sets only `model` on them and never overwrites their mode or description;
the probe confirms their `primary` mode persists in the agent listing. The update is skipped
when the model already matches.

**`defaultTier: "off"`.** The tier-derived model is not applied to `build`/`plan` (and no
default model is set). An explicit per-agent `agents` override for `build` or `plan`, if
configured, still wins last — `build`/`plan` count as managed/present for override purposes.

OGMO does not set a default agent and does not create selectable tier profiles; tier
selection is expressed by choosing `profile`/`defaultTier` (and per-agent overrides).

## Shared tier profiles

OpenCode and the GSD add-on draw from one profile pool. A profile maps each OGMO tier role
(`heavy`, `balanced`, `light`, `free`) to the optimizer tier whose model is used:

| Profile | `heavy` role | `balanced` role | `light` role | `free` role |
|---|---|---|---|---|
| `standard` (default) | `heavy` | `balanced` | `light` | `free` |
| `budget` | `balanced` | `light` | `free` | `free` |
| `free` | `free` | `free` | `free` | `free` |

- **OpenCode:** `defaultTier` names one of the four roles (`heavy`, `balanced`, `light`,
  `free`). The role resolves through the active OpenCode profile, and the resulting model is
  set on both built-in agents, `build` and `plan`, and as the default model.
- **GSD** maps each agent's routing tier to a role first — GSD `heavy` → `heavy`, GSD
  `standard` → `balanced`, GSD `light` → `light` — and then applies the effective GSD profile.
- `profile` (default `standard`) selects the shared profile for both surfaces. `opencodeProfile`
  overrides OpenCode only and `gsdProfile` overrides GSD only. An omitted individual knob
  inherits `profile`. Setting only `gsdProfile` (the historical configuration) leaves
  OpenCode on `standard` unless `profile` or `opencodeProfile` is set explicitly.
- `gsdTiers` and `agents` name final OGMO tiers, not roles. They are applied after the profile
  mapping and are never remapped by it; `agents` wins last.

## GSD add-on

### Enablement and detection

`gsd: "auto" | "on" | "off"` (default `auto`).

- `auto`: enabled when at least one `gsd-*` agent id is present in the phase-2 editor list.
- `on`: always apply the mapping; log a notice if no `gsd-*` agent is present.
- `off`: never touch `gsd-*` agents.

The detection signal is the in-process `editor.list()` result, because it reflects exactly what
OpenCode loaded in this process. The probe creates `gsd-probe.md` and asserts
`gsd-detected=true` in phase 2. Alternatives were considered and rejected:

- A GSD config-directory marker: the directory can exist while OpenCode loads a different
  config dir (the plugin itself supports `OPENCODE_CONFIG_DIR`), and it says nothing about
  whether the GSD plugin or agents are loaded.
- Checking for a GSD core plugin file at a fixed path in the OpenCode config dir:
  path-dependent, may be disabled, and the file can be stale.
- An environment variable: no such variable is set by open-gsd's OpenCode install.

### Mapping rule

The GSD model catalog gives each of its 36 agents a routing tier and an adaptive alias
(`model-catalog.json:4-8` `adaptiveTierMap`, `model-catalog.cjs:76-83`
`MODEL_PROFILES`/`AGENT_DEFAULT_TIERS`). The routing tiers map to shared profile roles
(see [Shared tier profiles](#shared-tier-profiles)):

- GSD `heavy` (adaptive alias `opus`) → OGMO role `heavy`
- GSD `standard` (`sonnet`) → OGMO role `balanced`
- GSD `light` (`haiku`) → OGMO role `light`

Under the default `standard` profile those roles yield OGMO `heavy`, `balanced` and `light`.
`gsdProfile` selects a profile from the shared pool for GSD, defaulting to `profile` (which
itself defaults to `standard`); `gsdTiers` overrides individual routing tiers on top of it with
final OGMO tiers:

| Effective GSD profile | GSD `heavy` | GSD `standard` | GSD `light` |
|---|---|---|---|
| `standard` (default) | `heavy` | `balanced` | `light` |
| `budget` | `balanced` | `light` | `free` |
| `free` | `free` | `free` | `free` |

`budget` maps every GSD agent one tier down from the standard mapping, so
no GSD agent is placed on the `heavy` tier under the profile mapping; with
`profile: "budget"` the `build`/`plan` models and `defaultTier` shift
through the same profile. GSD precedence is effective GSD profile
(`gsdProfile` else `profile` else `standard`) → `gsdTiers` → `agents`:
`gsdTiers` entries overlay the chosen profile with final tiers, and per-agent
`agents` overrides win last. `gsdProfile` and `gsdTiers` affect only this GSD
mapping; the OpenCode profile is selected by `profile` or `opencodeProfile`.
Selecting `budget` or `free` via the profile knobs (or a `gsdTiers` entry
mapping to `free`) for a surface is an explicit opt-in to the `free` tier for
the affected roles/routing tiers on that surface.

Why `free` is opt-in: the optimizer's `free` tier is the zero-cost bucket, not a quality tier. In
the published payload its explanation has `aa_iq: null`, `aa_engineering: null`, `speed_tps:
null` and `is_pareto: null` (no benchmarks), and its privacy note says requests "are retained and
may be reviewed by the provider to detect misuse" (`select.json`, `explanations.free`). It is a
reasonable explicit choice for the most mechanical agents (for example
`agents: {"gsd-doc-classifier": "free"}`), but not a safe automatic default. A previous
baked-in mapping mapped GSD `haiku` to optimizer `free`; this design intentionally does not
do that by default and lets the user opt in per agent.

Per-agent overrides are merged last: `agents: { "<agent-id>": "<tier>" }`. Keys may be any
OpenCode agent id; GSD ids are the intended use. Unknown `gsd-*` agents (a future GSD agent not in
the bundled table) default via the effective GSD profile's GSD `standard` role — `balanced`
under `standard`, `light` under `budget`, `free` under `free` — and log one line naming the
agent (for example `unknown gsd agent gsd-future; defaulting to light` under `budget`).

### Full agent table

Source: `@opengsd/gsd-core` `gsd-core/bin/shared/model-catalog.json` (`agents.*.routingTier`,
`agents.*.phaseType`) and its `adaptiveTierMap`. This is every agent in `MODEL_PROFILES`.
The "Default OGMO tier" column is the tier under the `standard` profile (the default);
with another `profile`, `opencodeProfile`, `gsdProfile`, or `gsdTiers` each GSD agent instead
takes the effective mapping for its routing tier from the tables above.

| Agent | GSD routing tier | Adaptive alias | Default OGMO tier | Phase type |
|---|---|---|---|---|
| `gsd-advisor-researcher` | standard | `sonnet` | balanced | research |
| `gsd-ai-researcher` | standard | `sonnet` | balanced | research |
| `gsd-assumptions-analyzer` | heavy | `opus` | heavy | discuss |
| `gsd-behavior-verifier` | light | `haiku` | light | verification |
| `gsd-code-fixer` | standard | `sonnet` | balanced | execution |
| `gsd-code-reviewer` | standard | `sonnet` | balanced | verification |
| `gsd-codebase-mapper` | light | `haiku` | light | research |
| `gsd-debug-session-manager` | heavy | `opus` | heavy | execution |
| `gsd-debugger` | heavy | `opus` | heavy | execution |
| `gsd-doc-classifier` | light | `haiku` | light | research |
| `gsd-doc-synthesizer` | standard | `sonnet` | balanced | research |
| `gsd-doc-verifier` | light | `haiku` | light | verification |
| `gsd-doc-writer` | standard | `sonnet` | balanced | execution |
| `gsd-dom-verifier` | light | `haiku` | light | verification |
| `gsd-domain-researcher` | standard | `sonnet` | balanced | research |
| `gsd-eval-auditor` | standard | `sonnet` | balanced | verification |
| `gsd-eval-planner` | heavy | `opus` | heavy | planning |
| `gsd-executor` | standard | `sonnet` | balanced | execution |
| `gsd-framework-selector` | heavy | `opus` | heavy | planning |
| `gsd-integration-checker` | light | `haiku` | light | verification |
| `gsd-intel-updater` | light | `haiku` | light | research |
| `gsd-mempalace-curator` | light | `haiku` | light | research |
| `gsd-nyquist-auditor` | light | `haiku` | light | verification |
| `gsd-pattern-mapper` | light | `haiku` | light | planning |
| `gsd-phase-researcher` | standard | `sonnet` | balanced | research |
| `gsd-plan-checker` | light | `haiku` | light | verification |
| `gsd-planner` | heavy | `opus` | heavy | planning |
| `gsd-project-researcher` | standard | `sonnet` | balanced | research |
| `gsd-research-synthesizer` | light | `haiku` | light | research |
| `gsd-roadmapper` | heavy | `opus` | heavy | planning |
| `gsd-security-auditor` | heavy | `opus` | heavy | verification |
| `gsd-ui-auditor` | light | `haiku` | light | verification |
| `gsd-ui-checker` | light | `haiku` | light | verification |
| `gsd-ui-researcher` | standard | `sonnet` | balanced | research |
| `gsd-user-profiler` | heavy | `opus` | heavy | research |
| `gsd-verifier` | standard | `sonnet` | balanced | verification |

Tier counts: heavy 9, standard 13, light 14.

### Installed agent files

Open-gsd may install each agent as a primary `.md` file plus a `.compact.md` variant in the
OpenCode config dir's `agents` directory. The variants share the same frontmatter `name`,
and OpenCode keys agents by id, so they collapse to the unique agent ids in the table above.
The plugin keys on agent id, so the compact/primary split needs no special handling.

## Configuration surface

Options arrive as `ctx.options` from the `opencode.json(c)` entry. Unknown keys are ignored with a
warning; invalid values fail visibly.

| Option | Type | Default | Validation |
|---|---|---|---|
| `enabled` | boolean | `true` | Must be boolean. When false, no transforms and no timer. |
| `plan` | `"go" \| "go-plus" \| "go-teams"` | `"go"` | Must be one of the payload's plans. |
| `workload` | `"general" \| "engineering" \| "fast"` | `"general"` | Must be one of the published profiles. |
| `defaultTier` | `"heavy" \| "balanced" \| "light" \| "free" \| "off"` | `"balanced"` | Selects the default model tier role, resolved through the active OpenCode profile. `"off"` leaves OpenCode's default model untouched. |
| `intervalHours` | integer | `4` | `1..168`. |
| `payloadUrl` | string | `https://ogmo.dev/ogmo/select.json` | Must be `https://`. |
| `profile` | `"standard" \| "budget" \| "free"` | `"standard"` | Shared tier profile applied to both OpenCode and GSD unless overridden per surface (see [Shared tier profiles](#shared-tier-profiles)). |
| `opencodeProfile` | `"standard" \| "budget" \| "free"` | value of `profile` | OpenCode-specific profile override for the `build`/`plan` models and `defaultTier`. |
| `gsd` | `"auto" \| "on" \| "off"` | `"auto"` | Enables the GSD add-on. |
| `gsdProfile` | `"standard" \| "budget" \| "free"` | value of `profile` | GSD-specific profile override. Setting only `gsdProfile` (the historical configuration) leaves OpenCode on `standard` unless `profile` or `opencodeProfile` is set. |
| `gsdTiers` | object | `{}` | Per-routing-tier final OGMO tier overrides on top of the effective GSD profile. Keys are `heavy`/`standard`/`light`; values are `heavy`/`balanced`/`light`/`free` (final tiers, not profile roles). |
| `agents` | object | `{}` | Keys are agent ids, values are `heavy`/`balanced`/`light`/`free` (final tiers); merged last. |

Example:

```json
{
  "plugins": [
    {
      "package": "ogmo-opencode-plugin",
      "options": {
        "plan": "go",
        "workload": "general",
        "defaultTier": "balanced",
        "intervalHours": 4,
        "gsd": "auto",
        "agents": { "gsd-doc-classifier": "free" }
      }
    }
  ]
}
```

Invalid options (wrong enum, non-HTTPS URL, out-of-range interval) produce one
`[ogmo] invalid options: …` log line and no transforms. Existing agent models are left untouched;
the plugin does not half-apply a bad configuration.

## Runtime behavior

### Startup

1. Parse and validate `ctx.options`.
2. Load `payload`, `applied` and `meta` from `ctx.storage`.
3. Register the phase-1 model and agent transforms (see
   [Transform ordering](#transform-ordering-and-the-two-phase-pattern)).
4. In phase 2:
   - apply the default model (`ctx.model` domain);
   - set the `build`/`plan` models from `defaultTier` (model only);
   - if the GSD add-on is enabled and detected, apply the agent mapping.
5. Schedule the first refresh without blocking `setup`: run it immediately when there is no
   cached payload or the cached `meta.fetchedAt` is older than `intervalHours`, and also when the
   cached payload came from a different `payloadUrl` or failed its integrity check (its tiers are
   still served meanwhile). Exception: a stale cache whose last attempt failed recently serves
   the cache and waits out the remaining un-jittered retry window instead. Otherwise arm the
   timer for the remaining time. OpenCode processes are often short-lived (`opencode run`), so a
   fixed delay from process start would rarely fire. The shared `ctx.storage` cache means
   concurrent or repeated processes fetch at most once per interval each and apply the cache
   instantly.
6. Return a cleanup function.

If there is no cached payload yet, phase 2 applies nothing to models and logs one visible line:
`[ogmo] no cached payload yet; keeping existing models until the first refresh`.

### Background refresh

Each fetch applies the same rules: HTTPS-only URL, HTTPS-only redirects, timeout, size cap,
schema-version check, plan/workload selection and model-id validation. OGMO caches the last
good payload locally in plugin storage and never writes user configuration.

A `setTimeout` chain (not `setInterval`) with an `unref()` so it never keeps a headless process
alive. One run is in flight at a time; a trigger that arrives during a run joins it. A successful
run anchors the next timer to `fetchedAt + intervalHours`; a failed run retries with capped
exponential backoff (5 minutes doubling per consecutive failure, ±20% jitter, capped at
`intervalHours`). Each run:

1. Fetch the payload: HTTPS only, 20 s timeout, 5 MB cap, at most 3 redirects and every
   redirect must stay HTTPS, then JSON parse.
2. Validate `schema_version === 1`, the plan entry, the workload profile and every tier model id
   (`^opencode-go/[A-Za-z0-9][A-Za-z0-9._-]*$`). An empty `tiers.free` (`""` or `null`) is
   normalized to `null` (unavailable); any target resolving to `free` is skipped with a
   warning so existing models stay untouched rather than failing or falling back to a paid tier.
3. Select the four tier models. `plans.<plan>.profiles.<workload>.tiers` is primary; for
   `general`, `plans.<plan>.tiers` is a fallback.
4. If the payload hash or the four selected tier models match what was last applied, probe the
   live end state. When the probe confirms, log `[ogmo] payload unchanged` and reschedule; a
   tiers-equal payload with a different raw hash is stored too so `meta.sha256` stays accurate.
   When the probe fails, continue with step 5 in the same run.
5. Otherwise store it as the last good payload, recompute the desired default model and agent
   map, and reload only the domains that changed:
   - `ctx.model.reload()` when the default model changed;
   - `ctx.agent.reload()` when any agent model changed.

### Failure and offline behavior

Failures are visible and never destructive:

```
[ogmo] refresh failed: Payload request timed out (using cached payload generated_at <timestamp>)
[ogmo] refresh failed: The payload URL redirected to a non-HTTPS location (using cached payload ...)
```

The last good payload and the last applied map are kept. A failed refresh never clears models and
never writes a partial map. The `generated_at` note names the generation the agents were last
applied from when known, otherwise the cached meta generation. If there is no cached payload,
agents keep whatever OpenCode loaded from their `.md` files, and the log says so.

### Idempotence

- Agent updates are skipped when the managed model already matches (`editor.get(id)`);
  mode and description are not managed for `build`/`plan` or for GSD agents.
- The default model is set only when the refresh run finds it differs from
  `ctx.model.default()` (the transform itself cannot read the live default; see above).
- A reload is issued only when the desired map differs from the applied map.
- A second refresh with the same payload (or one whose selected tier models are equal) probes
  the live end state first: when it confirms, it makes no model or agent writes and no reloads;
  it only refreshes the fetch timestamp, which is correct because it stops short-lived processes
  from refetching within the interval. When the probe finds drift, the run reloads only the
  affected domains instead of skipping.

### State and caching

`ctx.storage` is the state directory. It is per plugin id, persists across processes in
`opencode.db` under the data dir, and does not touch user configuration. Keys:

| Key | Value |
|---|---|
| `payload` | Last good `select.json` (validated). |
| `applied` | `{ "agent-id": "provider/model", ... }` and the applied default model. |
| `meta` | `{ fetchedAt, generatedAt, sha256, lastError, lastAttemptAt, failures, payloadUrl }`. |

For multi-workspace safety, keys are suffixed with a hash of `ctx.location.directory`, because
`ctx.storage` is shared by plugin id, not by workspace.

### Disposal

`setup` returns a function that clears the timer and disposes both transform registrations
(`Registration.dispose`). The probe shows the function is called at shutdown. No config write can
land after disposal because the refresh run is awaited or abandoned before cleanup.

### Logging

All lines use the `[ogmo]` prefix and go to stderr (`console.error`), which the server log
captures. Success lines are one per run: the tier models, the plan/workload, and the number of
agents changed. Errors name the failing stage and say whether the cached payload is being used.

## Distribution

**Recommendation: publish an npm package and reference it from `opencode.json`.**

```json
"plugins": [
  { "package": "ogmo-opencode-plugin", "options": { "defaultTier": "balanced" } }
]
```

Reasons:

- Options only flow through the config entry. A file copied into `<config>/plugins` gets
  `ctx.options = {}` (probe), which would make `plan`, `workload`, `defaultTier`, `intervalHours`,
  `payloadUrl`, `profile`, `opencodeProfile`, `gsd`, `gsdProfile`, `gsdTiers` and `agents`
  unusable.
- A package is versioned and upgradeable with `opencode plugin update` (the CLI has
  `plugin list/add/check/update/remove`), and it keeps the user's config small.
- Local development uses a directory entry (`{"package": "./plugins/ogmo-opencode-plugin",
  "options": {...}}`) with the same shape.

The plugins directory remains a valid zero-configuration fallback (`<config>/plugins/ogmo.js`
with all defaults), but it is not the recommended install.

Package layout:

```
ogmo-opencode-plugin/
  package.json          # type: module, exports: ./index.js, engines.node >= 22 (no engines.opencode)
  index.js              # export default { id: "ogmo", setup(ctx) { ... } }
  src/payload.js        # fetch + validate + selectTiers
  src/mapping.js        # GSD agent table + tier mapping
  src/reconcile.js      # desired map + idempotence
  src/state.js          # ctx.storage cache
  test/*.test.js        # node:test
```

The plugin id is `ogmo` and the log prefix is `[ogmo]`, both single constants in
`src/brand.js`.

## Relationship with open-gsd config

### Baked-in models go stale

Some setups bake model ids into generated `gsd-*.md` agent files, and related GSD
configuration, at install time — for example with `runtime: "opencode"`,
`model_profile: "adaptive"`, `resolve_model_ids: "omit"`, and a filled
`model_profile_overrides.opencode` tier map. `open-gsd` documents that OpenCode embeds the
model into each agent's static config at install time, so a `model_overrides` change needs a
reinstall (see its `how-to_configure-model-profiles.md` guide). Baked-in models go stale when
the optimizer's picks change.

### Decision: plugin-only for models

The plugin is the single model authority. It does **not** write GSD configuration,
`model_overrides.<agent>.opencode`, or any other user config. Instead, set the GSD OpenCode
tier overrides once, declaratively, to `inherit`.

Evidence for this decision:

| Configuration | `gsd-tools query resolve-model gsd-planner --raw` |
|---|---|
| A filled-in tier map (`model_profile_overrides.opencode`) | that map's model for the tier |
| No user tier map (OpenCode runtime) | a built-in provider model from the default catalog table |
| `model_profile_overrides.opencode = {opus: "inherit", ...}` | `inherit` |
| `model_overrides.gsd-planner.opencode = "inherit"` | `inherit` |
| `model_overrides.gsd-planner.opencode = "opencode-go/fresh"` | `opencode-go/fresh` |

The second row matters: simply deleting the tier map is **not** safe, because the GSD model
resolver (`gsd-core/bin/lib/model-resolver.cjs`) returns the runtime tier map before the
`resolve_model_ids: "omit"` gate. GSD workflows pass the resolved model to the spawn (see
`gsd-core/workflows/secure-phase.md` and
`gsd-core/references/model-profile-resolution.md`) unless it is `inherit` or empty. Setting
the tiers to `inherit` makes GSD omit `model=`, so the subagent inherits the agent
configuration that OGMO controls.

Mirroring the optimizer models into GSD configuration was rejected: it would require a
recurring writer to user config, could race with whatever manages that file, would duplicate
OGMO's state, and would reintroduce exactly the install-time/reinstall coupling the plugin is
meant to remove.

### Moving from a baked-in setup

1. Install `ogmo-opencode-plugin` and add its `opencode.json(c)` entry with the desired options.
2. Set `model_profile_overrides.opencode` to
   `{opus: "inherit", sonnet: "inherit", haiku: "inherit"}` (or per-agent
   `model_overrides.<agent>.opencode: "inherit"`). Keep `runtime`, `model_profile` and
   `resolve_model_ids` unless a later cleanup decides otherwise.
3. Remove any previously generated optimizer model file and any local refresh script or
   scheduled task that used to rewrite the tier map or the generated `gsd-*.md` files.
4. Re-run the open-gsd install/sync once so the generated agent files are regenerated without
   baked-in models.
5. Verify:
   - `gsd-tools query resolve-model gsd-planner --raw` prints `inherit`;
   - `opencode debug agents` shows every `gsd-*` agent on an `opencode-go/*` model chosen by OGMO;
   - no `gsd-*.md` file pins a stale model that differs from OGMO's log;
   - the plugin's refresh log shows no failures.

Rollback: restore the previous GSD configuration and re-run the open-gsd install/sync; or
disable the plugin with `enabled: false` without touching GSD. When moving away from a
baked-in setup, delete the old mechanism rather than merely bypassing it.

## Test plan

### Unit tests (`node:test`)

Vendor the real payload as `test/fixtures/select.json` byte-for-byte from
`https://ogmo.dev/ogmo/select.json`, record its SHA-256 and source in
`test/fixtures/README.md`, and test:

- `selectTiers` for every plan (`go`, `go-plus`, `go-teams`) × workload
  (`general`, `engineering`, `fast`), including the `general` fallback to `plans.<plan>.tiers`.
- Rejection: unknown plan, unknown workload (non-general), missing tier, malformed tier object,
  `schema_version` 0/2, non-`opencode-go` model id, non-string model.
- `fetchPayload` with a fake `fetch`: non-HTTPS URL, HTTPS → HTTP redirect, more than 3 redirects,
  HTTP error, oversized body (declared and streamed), timeout/abort, invalid JSON.
- Mapping: shared `PROFILES` pool (`standard` identity, `budget` one tier down, `free` all
  `free`), OpenCode tier roles and `defaultTier` resolved through `profile`/`opencodeProfile`,
  GSD heavy/standard/light roles through `gsdProfile` (inheriting `profile` when omitted),
  `gsdTiers` final-tier overlays, per-agent overrides, unknown `gsd-*` → the effective GSD
  profile's GSD `standard` role, `free` never picked under `standard` except via an explicit
  profile, `gsdTiers`, or an override.
- Reconcile: desired map, unchanged map → no reload, changed map → one reload, agent not present
  → skipped.
- Options: defaults, every enum, interval bounds, non-HTTPS URL, unknown keys, invalid values
  → no transforms.
- Cache: a failed fetch keeps the last good payload and `applied` map.
- Catalog drift (when `@opengsd/gsd-core` is installed): the bundled 36-agent table matches
  `model-catalog.json` exactly; skip otherwise.

### Integration probe

`scripts/probe-ogmo-plugin.sh` is the committed end-to-end proof. It creates an isolated config
with a plugin entry and options, a probe agent, and a `gsd-*` stand-in; runs
`opencode debug agents --standalone`; and asserts options, ordering, GSD detection, the
`build`/`plan` models, default model, mapping, reload and both plugin directory discovery
paths. It never
touches the real config. Run it in CI when an OpenCode binary is available, and locally with:

```bash
scripts/probe-ogmo-plugin.sh /path/to/opencode
```

### Manual verification

After setup: `gsd-tools query resolve-model` returns `inherit`, `opencode debug agents`
shows OGMO's models, `opencode debug config` lists only the intended config sources, and a forced
payload change updates models without an OpenCode restart.

## Open questions

1. **Transform ordering is not contractual.** The two-phase pattern relies on observed
   registration-order behavior in 2.4.5. A future version could change it. End-state
   verification outside the transforms is the defense; a documented ordering or priority API
   would be better.
2. **Build/plan precedence.** OGMO sets the `build`/`plan` models in its phase-2 transform.
   If a user pins models on those agents in configuration, or another transform runs later,
   the pinned or later value may win; end-state verification names the mismatch. Whether
   configuration pinning outranks a phase-2 update in an interactive session is unverified.
3. **Resolved: static `model` precedence.** The plugin default outranks the static `model` key,
   and `-m` outranks the plugin (probe run 4). Still unverified: whether the TUI's remembered
   last-used model outranks the plugin default in an interactive session.
4. **Free tier policy.** Should any GSD agent default to `free`? This design says no because the
   tier is unbenchmarked and has different retention terms; a user can opt in per agent.
5. **Package/binary version skew.** `@opencode-ai/plugin` has no version matching OpenCode 2.4.5
   (latest is 1.19.6). The v2 subpath types are the best available reference, but they can lag
   the binary (for example `ctx.plugin.add` exists in the type but not in 2.4.5).
6. **`setup` cleanup typing.** The runtime treats a returned function as a cleanup
   (`Se.push(async () => Ve())`), but the published type says `Promise<void> | void`. If the type
   is tightened, the cleanup should move to an explicit v2 dispose surface.
7. **Model availability.** If a payload model is not registered locally, `editor.update` still
   accepts it and a later spawn fails. Should OGMO check `ctx.model.list()` and fall back to the
   payload's `fallbacks.<tier>` list? That is a useful safety net but adds provider-dependent
   behavior.
8. **Multi-workspace storage.** `ctx.storage` is keyed by plugin id, so the design hashes
   `ctx.location.directory` into keys. Whether one plugin instance serves several locations at
   once on 2.4.5 is unverified.
9. **GSD `resolve_model_ids`.** The recommended setup keeps `omit`. If a user removes it, GSD may pass
   concrete models again; OGMO should probably warn when a concrete OpenCode model is pinned.

## Appendix: evidence index

- Probe: `scripts/probe-ogmo-plugin.sh` (committed, passing).
- OpenCode v2 plugin adapter: the installed GSD core plugin in the OpenCode config dir's
  `plugins` directory.
- v1 plugin types: `@opencode-ai/plugin@1.14.50 dist/index.d.ts`.
- v2 plugin types: `@opencode-ai/plugin@1.19.6 dist/v2/promise/{plugin,registration,context,agent}.d.ts`,
  `dist/v2/effect/agent.d.ts`.
- OpenCode v2 SDK agent type:
  `@opencode-ai/sdk@1.14.50 dist/v2/gen/types.gen.d.ts`.
- GSD catalog: `@opengsd/gsd-core gsd-core/bin/shared/model-catalog.json`;
  `gsd-core/bin/lib/model-catalog.cjs`.
- GSD resolver: `gsd-core/bin/lib/model-resolver.cjs`.
- GSD spawn protocol: `gsd-core/references/model-profile-resolution.md`;
  `gsd-core/workflows/secure-phase.md`.
- open-gsd docs: `how-to_configure-model-profiles.md`.
