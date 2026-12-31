# OGMO — OpenCode Go model plugin

OGMO is an [OpenCode](https://opencode.ai) v2 plugin that keeps OpenCode's
model choices aligned with the models the
[OGMO optimizer](https://github.com/ogmodev/ogmo) at
[ogmo.dev/ogmo](https://ogmo.dev/ogmo/) selects, reading its payload at
`https://ogmo.dev/ogmo/select.json`. It never writes your configuration
files; it applies models in memory through the OpenCode v2 transform API
and caches the last good payload in OpenCode's own plugin storage. The
plugin id is `ogmo`, the npm package is `ogmo-opencode-plugin`, and the
repository is `ogmodev/ogmo-opencode-plugin`.

> **Minimum OpenCode version: 2.4.5.** There is no verified
> `engines.opencode` declaration that OpenCode reads; the minimum is
> enforced at runtime by the API-surface guard, which checks the v2
> plugin API at startup (`engines.node >= 22` is the only `engines`
> entry) and fails loudly (one `[ogmo]` error line, nothing registered)
> on older binaries.
> **OpenCode v1 is not supported** — there is no v1 `server()` shim; on v1
> the package has no `server` export, so v1's loader rejects it instead of
> silently running a partial plugin.

## What it does

In priority order:

1. **Default model.** Sets OpenCode's default model to the optimizer pick
   for a configurable tier (`heavy`, `balanced`, `light`, `free`; default
   `balanced`) resolved through the active OpenCode profile, at startup and
   whenever the payload changes.
2. **Build and plan models.** Sets the model of OpenCode's built-in
   `build` and `plan` agents to the optimizer pick for the selected tier —
   the same `defaultTier` model resolved through the active OpenCode
   profile (for example, the `standard` profile with the default
   `balanced` tier gives them the `balanced` model, `budget` with
   `balanced` gives them the `light` model, and `free` gives them the
   `free` model). Only their model is set; their mode and description are
   left untouched. `"defaultTier": "off"` leaves them untouched.
3. **GSD add-on.** When open-gsd agents are present, sets every `gsd-*`
   agent's model from the shared profile pool and GSD mapping below,
   replacing stale baked-in models at runtime instead of editing generated
   `gsd-*.md` files.

It refreshes the payload on a schedule (default every 4 hours, retrying failures sooner with
capped exponential backoff; short-lived processes like `opencode run` use the shared cache
instead), is idempotent, and never fails silently: a failed refresh keeps the last good payload
and logs a visible `[ogmo]` error. When the payload publishes no free-tier model (`""` or
`null`), `free` is treated as unavailable rather than an error: any target mapped to `free` is
skipped with a warning and keeps its existing model (no paid tier is substituted).

## Install

Plugins load with options only through the `opencode.json` entry, using the
object form (the tuple form `["pkg", {…}]` is rejected by OpenCode 2.4.5).
The current install method is a local-directory entry pointing at a
checkout of this repository:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/ogmo-opencode-plugin",
      "options": { "defaultTier": "balanced", "gsd": "auto" }
    }
  ]
}
```

Package-path rule (the same resolution the probe exercises): the value
must be a directory — a file path is rejected. A relative path resolves
relative to the `opencode.json(c)` file that declares it (the probe uses
`"./ext/ogmo-probe"` under its isolated config directory); an absolute
path is used as-is (the smoke script points `"package"` at this
repository's absolute path).

The plugin is plain ESM JavaScript with no runtime dependencies, so a
local directory entry loads with no `npm install`.

After publishing to npm, the same entry will work through the package
name instead:

```json
{
  "plugins": [
    {
      "package": "ogmo-opencode-plugin",
      "options": { "defaultTier": "balanced", "gsd": "auto" }
    }
  ]
}
```

## Options

| Option | Type | Default | Notes |
|---|---|---|---|
| `enabled` | boolean | `true` | When `false`, no transforms and no timer. |
| `plan` | `"go" \| "go-plus" \| "go-teams"` | `"go"` | Optimizer plan to read. |
| `workload` | `"general" \| "engineering" \| "fast"` | `"general"` | Optimizer workload profile. |
| `defaultTier` | `"heavy" \| "balanced" \| "light" \| "free" \| "off"` | `"balanced"` | Tier role used for OpenCode's default model and for the built-in `build`/`plan` agents' models, resolved through the active OpenCode profile. `"off"` leaves the default model and (apart from any explicit per-agent override) `build`/`plan` untouched. |
| `intervalHours` | integer `1..168` | `4` | Refresh interval. |
| `payloadUrl` | string | `https://ogmo.dev/ogmo/select.json` | Must be `https://`. Redirects must stay HTTPS (max 3). |
| `profile` | `"standard" \| "budget" \| "free"` | `"standard"` | Shared tier profile: applies to both OpenCode and GSD unless overridden per surface. |
| `opencodeProfile` | `"standard" \| "budget" \| "free"` | value of `profile` | OpenCode-specific profile override for the `build`/`plan` models and `defaultTier`. |
| `gsd` | `"auto" \| "on" \| "off"` | `"auto"` | GSD add-on: `auto` enables it when a `gsd-*` agent is present, `on` always applies it, `off` never touches `gsd-*` agents. |
| `gsdProfile` | `"standard" \| "budget" \| "free"` | value of `profile` | GSD-specific profile override. Setting only `gsdProfile` (the historical configuration) leaves OpenCode on `standard` unless `profile` or `opencodeProfile` is also set. |
| `gsdTiers` | object | `{}` | Per-routing-tier final OGMO tier overrides on top of the effective GSD profile, e.g. `{ "heavy": "balanced" }`. Keys are `heavy`/`standard`/`light`; values are `heavy`/`balanced`/`light`/`free`. Values are final tiers, not profile roles. |
| `agents` | object | `{}` | Per-agent final tier overrides, e.g. `{ "gsd-doc-classifier": "free" }`. Values are `heavy`/`balanced`/`light`/`free`; applied after profiles and merged last. |

Unknown keys are ignored with a warning. Invalid values log one
`[ogmo] invalid options: …` line and the plugin registers nothing — existing
agent models are left untouched rather than half-applying a bad
configuration. Example with overrides:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/ogmo-opencode-plugin",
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

## Tier profiles

OpenCode and GSD share one profile pool. A profile maps each OGMO tier role
to the tier whose optimizer model is used:

| Profile | `heavy` role | `balanced` role | `light` role | `free` role |
|---|---|---|---|---|
| `standard` (default) | `heavy` | `balanced` | `light` | `free` |
| `budget` | `balanced` | `light` | `free` | `free` |
| `free` | `free` | `free` | `free` | `free` |

- **OpenCode:** `defaultTier` (`balanced` by default) names a role resolved
  through the same profile. The resulting model is set on both built-in
  agents, `build` and `plan` (model only), and as the default model. With
  `"profile": "budget"` and the default `defaultTier`, `build` and `plan`
  use the `light` pick; no agent is placed on `heavy` by this rule.
- **GSD:** each agent's GSD routing tier maps to a role first — GSD `heavy`
  to the `heavy` role, GSD `standard` to `balanced`, and GSD `light` to
  `light` — and then goes through the selected profile.
- `profile` applies to both surfaces. `opencodeProfile` overrides OpenCode
  only; `gsdProfile` overrides GSD only. An omitted individual knob inherits
  `profile`. Omitting `profile` defaults it to `standard`.
- `gsdTiers` and `agents` name final OGMO tiers, not profile roles. They are
  applied after the profile mapping and are never remapped by it; `agents`
  wins last.

## Precedence note: the default model

Measured precedence on OpenCode 2.4.5 is: explicit `-m` flag, then OGMO's
default model, then a static `"model"` key in `opencode.json`, then
OpenCode's built-in default.

That means **enabling OGMO's default model replaces a `model` you pinned in
`opencode.json`**. If you pin a model there (for example a self-hosted one)
and want to keep it while still using the GSD add-on (and any explicit
per-agent `build`/`plan` overrides you configure), set
`"defaultTier": "off"`. OGMO logs the tier and model it sets as
the default at startup so the override is visible.

## GSD add-on

Each of the 36 open-gsd agents carries a routing tier in the GSD model
catalog. OGMO maps the routing tier to an OGMO role (GSD `heavy` → `heavy`,
GSD `standard` → `balanced`, GSD `light` → `light`) and applies the effective
GSD profile — `gsdProfile` when set, otherwise `profile`, defaulting to
`standard`:

| Effective GSD profile | GSD `heavy` | GSD `standard` | GSD `light` |
|---|---|---|---|
| `standard` (default) | OGMO `heavy` (for example `gsd-planner`, `gsd-debugger`) | OGMO `balanced` (for example `gsd-executor`, `gsd-verifier`) | OGMO `light` (for example `gsd-codebase-mapper`, `gsd-doc-verifier`) |
| `budget` | OGMO `balanced` | OGMO `light` | OGMO `free` |
| `free` | OGMO `free` | OGMO `free` | OGMO `free` |

Under the `budget` profile mapping, every GSD agent shifts one tier down
from the standard mapping, so none is placed on `heavy`; under `profile:
"budget"` the OpenCode `build`/`plan` models and default model shift the
same way.
`gsdTiers` customizes individual routing tiers on top of the effective GSD
profile, for example
`{ "profile": "budget", "gsdTiers": { "heavy": "heavy" } }` keeps the
budget mapping for GSD `standard`/`light` agents while restoring `heavy`
for GSD `heavy` agents. GSD precedence is effective GSD profile
(`gsdProfile` else `profile` else `standard`) → `gsdTiers` → `agents`:
per-agent `agents` overrides name final tiers and win last. `gsdProfile` and
`gsdTiers` affect only the GSD mapping; use `profile` (or
`opencodeProfile`) to select the OpenCode profile.

Under the default `standard` profile, OGMO `free` is **opt-in only** and is
never selected by the default rule: the optimizer's free tier is the
zero-cost bucket (unbenchmarked, with different retention terms), so it is
a reasonable explicit per-agent choice — `{ "agents": { "gsd-doc-classifier": "free" } }` —
but not a safe automatic default. Selecting `profile`, `opencodeProfile`,
or `gsdProfile` as `"budget"` or `"free"` (or a `gsdTiers`/`agents` entry) is
an explicit opt-in to `free` for the affected roles. Unknown `gsd-*` agents
(for example from a future open-gsd release) default via the effective GSD
profile's GSD `standard` role — `balanced` under `"standard"`, `light` under
`"budget"`, `free` under `"free"` — with one log line naming the agent.

Detection uses the agents OpenCode actually loaded in the current process:
with `gsd: "auto"` the mapping applies when at least one `gsd-*` agent id
is present. The plugin keys on agent id, so primary and `.compact.md`
variants of the same agent are handled identically.

Some setups bake optimizer models into GSD configuration and the generated
`gsd-*.md` files at install time. The recommended setup is plugin-only for
models: point GSD's OpenCode tier overrides at `inherit` (so GSD omits the
model and the spawned agent inherits OGMO's configuration) and let this
plugin be the single model authority. See `docs/DESIGN.md` for details.

## Development

```bash
npm test            # node:test unit + fake-ctx behaviour tests
npm run typecheck   # tsc --noEmit with checkJs + strict
bash scripts/probe-ogmo-plugin.sh   # verified API probe (isolated)
bash scripts/smoke-ogmo.sh          # isolated end-to-end test of this package
```

Both scripts are fully isolated (temporary `HOME` and XDG dirs, proven with
`opencode debug paths`) and never touch your real OpenCode config. The
smoke test fetches the real public payload over the network.

## License

MIT. See [LICENSE](LICENSE).
