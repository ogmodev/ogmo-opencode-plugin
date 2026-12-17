#!/usr/bin/env bash
#
# probe-ogmo-plugin.sh - prove, against the installed OpenCode 2.x, that
#
#   1. a v2 plugin's `setup(ctx)` entrypoint is loaded (not the v1 `server()`
#      hooks object), and plugin options arrive through `ctx.options` from an
#      `opencode.json` `plugins` entry;
#   2. `ctx.agent.transform` callbacks run in registration order: a transform
#      registered at setup time runs BEFORE the agent.md loader, while a
#      follow-up transform registered from inside the first runs AFTER it in
#      the same pass;
#   3. `ctx.model.transform(editor => editor.default.set(providerID, modelID))`
#      sets OpenCode's default model;
#   4. `editor.update(id, ...)` sets the model of the built-in primary
#      agents `build` and `plan` (mode and description untouched);
#   5. a gsd-* agent is visible in the editor at phase-2 time (the `gsd: auto`
#      detection signal);
#   6. `ctx.agent.reload()` / `ctx.model.reload()` re-run transforms, so a
#      refreshed payload applies without restarting the process;
#   7. the plugin default outranks a static `opencode.json` `model` key in a
#      real `opencode run`, and an explicit `-m` flag outranks the plugin.
#
# It is fully isolated: HOME, OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME,
# XDG_DATA_HOME, XDG_CACHE_HOME and XDG_STATE_HOME all point inside one
# mktemp directory, and `opencode debug paths` is checked before anything runs.
# It never reads or writes the user's OpenCode config dir, GSD configuration
# or the real OpenCode DB, and it never talks to the running background
# service (`--standalone`).
#
# Usage: scripts/probe-ogmo-plugin.sh [path-to-opencode]
# Exit: 0 when every assertion passes, 1 otherwise.

set -euo pipefail

OC="${1:-${OPENCODE_BIN:-$(command -v opencode)}}"
if [ -z "$OC" ] || [ ! -x "$OC" ]; then
  echo "FAIL: opencode binary not found (pass it as \$1 or set OPENCODE_BIN)" >&2
  exit 1
fi

T="$(mktemp -d "${TMPDIR:-/tmp}/ogmo-opencode-probe.XXXXXX")"
trap 'rm -rf "$T"' EXIT

mkdir -p "$T/home" "$T/config/agents" "$T/config/ext/ogmo-probe" "$T/data" "$T/cache" "$T/state"

# Plugin options come from this entry, not from the plugins directory.
cat >"$T/config/opencode.json" <<'JSON'
{
  "$schema": "https://opencode.ai/v2/config.json",
  "plugins": [
    {
      "package": "./ext/ogmo-probe",
      "options": {
        "plan": "go",
        "workload": "general",
        "defaultTier": "heavy",
        "intervalHours": 4,
        "gsd": "auto"
      }
    }
  ]
}
JSON

# The agent.md loader pins these models. The plugin must replace them.
cat >"$T/config/agents/probe-agent.md" <<'MD'
---
name: probe-agent
description: Probe agent for plugin transform ordering.
mode: subagent
model: provider-a/model-a
---

You are a probe agent.
MD
cat >"$T/config/agents/gsd-probe.md" <<'MD'
---
name: gsd-probe
description: Probe stand-in for an open-gsd agent.
mode: subagent
model: provider-d/model-d
---

You are a GSD probe agent.
MD

cat >"$T/config/ext/ogmo-probe/package.json" <<'JSON'
{"name":"ogmo-probe","type":"module","main":"index.js"}
JSON

cat >"$T/config/ext/ogmo-probe/index.js" <<'JS'
import fs from "node:fs";
const log = process.env.PROBE_LOG;
const note = (m) => fs.appendFileSync(log, m + "\n");
const show = (m, v) => note(m + "=" + JSON.stringify(v));
const TIERS = {
  heavy: "opencode/subq-savant-1.4-free",
  balanced: "opencode/deepseek-v4.1-flash-free",
  light: "opencode/seaglass-alpha-free",
  free: "opencode/big-pickle",
};
const ref = (model) => {
  const [providerID, id] = model.split("/");
  return { providerID, id };
};
let desiredTier = "balanced";
let desiredProbe = "provider-b/model-b";

export default {
  id: "ogmo-probe",
  async setup(ctx) {
    show("options", ctx.options);
    desiredTier = ctx.options.defaultTier ?? "balanced";

    // --- model domain: two-phase, like the agent domain -------------------
    let modelPhase2 = false;
    await ctx.model.transform((editor) => {
      note("model-phase1");
      if (modelPhase2) return;
      modelPhase2 = true;
      void ctx.model.transform((editor2) => {
        const { providerID, id } = ref(TIERS[desiredTier]);
        editor2.default.set(providerID, id);
        note("model-phase2 set " + providerID + "/" + id);
      });
    });

    // --- agent domain: two-phase -----------------------------------------
    let agentPhase2 = false;
    await ctx.agent.transform((editor) => {
      note("agent-phase1 ids=" + JSON.stringify(editor.list().map((a) => a.id)));
      if (agentPhase2) return;
      agentPhase2 = true;
      void ctx.agent.transform((editor2) => {
        const ids = editor2.list().map((a) => a.id);
        note("agent-phase2 ids=" + JSON.stringify(ids));
        note("gsd-detected=" + ids.some((id) => id.startsWith("gsd-")));
        // The built-in primary agents carry the selected tier's model,
        // model only: their mode and description are OpenCode's own.
        const selected = ref(TIERS[desiredTier]);
        for (const agentId of ["build", "plan"]) {
          editor2.update(agentId, (a) => {
            a.model = { id: selected.id, providerID: selected.providerID };
          });
        }
        // Unknown gsd-* agents default to the balanced tier.
        const { providerID, id } = ref(TIERS.balanced);
        editor2.update("gsd-probe", (a) => { a.model = { id, providerID }; });
        const probe = ref(desiredProbe);
        editor2.update("probe-agent", (a) => { a.model = { id: probe.id, providerID: probe.providerID }; });
      });
    });

    await new Promise((r) => setTimeout(r, 150));
    const m = await ctx.model.default();
    show("default-model", m?.data ? m.data.providerID + "/" + m.data.modelID : m);

    if (process.env.PROBE_REFRESH === "1") {
      // A later refresh changes the desired state and reloads; the same
      // phase-2 transforms must re-apply it without a restart.
      desiredTier = "light";
      desiredProbe = "provider-c/model-c";
      await ctx.model.reload();
      await ctx.agent.reload();
      const m2 = await ctx.model.default();
      show("reload-check-default", m2?.data ? m2.data.providerID + "/" + m2.data.modelID : m2);
      const got = await ctx.agent.get({ agentID: "probe-agent" });
      note("reload-check-agent=" + JSON.stringify(got?.data?.model));
      const built = await ctx.agent.get({ agentID: "build" });
      note("reload-check-build=" + JSON.stringify(built?.data?.model));
    }
  },
};
JS

export HOME="$T/home"
export OPENCODE_CONFIG_DIR="$T/config"
export XDG_CONFIG_HOME="$T/xdg-config"
export XDG_DATA_HOME="$T/data"
export XDG_CACHE_HOME="$T/cache"
export XDG_STATE_HOME="$T/state"
export OPENCODE_DISABLE_MODELS_FETCH=1
export PROBE_LOG="$T/probe.log"

fail() {
  echo "FAIL: $*" >&2
  echo "--- probe log ---" >&2
  cat "$T/probe.log" >&2 || true
  exit 1
}

# --- prove isolation before writing or running anything ---------------------
"$OC" debug paths >"$T/paths.txt"
grep -qx "config     $T/config" "$T/paths.txt" || fail "config path is not isolated: $(grep '^config' "$T/paths.txt")"
grep -qx "data       $T/data/opencode" "$T/paths.txt" || fail "data path is not isolated: $(grep '^data' "$T/paths.txt")"
grep -qx "home       $T/home" "$T/paths.txt" || fail "home is not isolated: $(grep '^home' "$T/paths.txt")"
echo "PASS isolation: $(grep -E '^(home|config|data|state) ' "$T/paths.txt" | tr '\n' ' ')"

# --- run 1: startup application ---------------------------------------------
: >"$T/probe.log"
"$OC" debug agents --standalone >"$T/agents.json"

grep -q '"defaultTier":"heavy"' "$T/probe.log" || fail "plugin options did not reach ctx.options"
echo "PASS options: ctx.options came from the opencode.json plugins entry"

grep -q '^agent-phase1 ids=.*"probe-agent"' "$T/probe.log" && fail "phase1 unexpectedly saw probe-agent (ordering assumption changed)"
grep -q '^agent-phase2 ids=.*"probe-agent"' "$T/probe.log" || fail "phase2 did not see probe-agent"
grep -q '^agent-phase2 ids=.*"gsd-probe"' "$T/probe.log" || fail "phase2 did not see gsd-probe"
grep -q '^gsd-detected=true$' "$T/probe.log" || fail "gsd auto-detection did not fire"
echo "PASS ordering: phase1 ran before the agent.md loader, phase2 after it"
echo "PASS gsd detection: gsd-probe visible in phase2"

jq -e '.[] | select(.id == "probe-agent") | .model == {"id":"model-b","providerID":"provider-b"}' \
  "$T/agents.json" >/dev/null || fail "probe-agent did not end on provider-b/model-b"
echo "PASS transform: probe-agent ended on provider-b/model-b"

# defaultTier is "heavy" in this probe's options, so build and plan carry
# the heavy tier model; their built-in primary mode is preserved.
for agent_id in build plan; do
  jq -e --arg id "$agent_id" '.[] | select(.id == $id) | .mode == "primary" and .model == {"id":"subq-savant-1.4-free","providerID":"opencode"}' \
    "$T/agents.json" >/dev/null || fail "$agent_id did not end on the heavy tier model as a primary agent"
done
jq -e '[.[] | select(.id | startswith("ogmo-"))] | length == 0' \
  "$T/agents.json" >/dev/null || fail "ogmo-* tier agents were created"
echo "PASS build/plan: build and plan ended on the selected tier model, no ogmo-* agents created"

jq -e '.[] | select(.id == "gsd-probe") | .model == {"id":"deepseek-v4.1-flash-free","providerID":"opencode"}' \
  "$T/agents.json" >/dev/null || fail "gsd-probe did not get the balanced tier model"
echo "PASS gsd mapping: unknown gsd-* agent defaulted to balanced"

grep -q '^default-model="opencode/subq-savant-1.4-free"$' "$T/probe.log" \
  || fail "default model was not set to the heavy tier: $(grep '^default-model=' "$T/probe.log" || echo none)"
echo "PASS default model: ctx.model.transform set it to the configured tier"

# --- run 2: refresh via reload ----------------------------------------------
: >"$T/probe.log"
PROBE_REFRESH=1 "$OC" debug agents --standalone >/dev/null
grep -q '^reload-check-agent={"id":"model-c","providerID":"provider-c"}$' "$T/probe.log" \
  || fail "agent reload did not apply the refreshed model"
grep -q '^reload-check-build={"id":"seaglass-alpha-free","providerID":"opencode"}$' "$T/probe.log" \
  || fail "agent reload did not apply the refreshed build model"
grep -q '^reload-check-default="opencode/seaglass-alpha-free"$' "$T/probe.log" \
  || fail "model reload did not apply the refreshed default"
echo "PASS reload: refreshed agent and default models applied without a restart"

# --- run 3: plugin directory discovery --------------------------------------
mkdir -p "$T/config2/plugin" "$T/config2/plugins"
cat >"$T/config2/opencode.json" <<'JSON'
{"$schema":"https://opencode.ai/v2/config.json","plugins":[]}
JSON
cat >"$T/config2/plugin/singular.js" <<'JS'
import fs from "node:fs";
export default { id: "singular-probe", async setup() { fs.appendFileSync(process.env.PROBE_LOG, "loaded:<config>/plugin\n"); } };
JS
cat >"$T/config2/plugins/plural.js" <<'JS'
import fs from "node:fs";
export default { id: "plural-probe", async setup() { fs.appendFileSync(process.env.PROBE_LOG, "loaded:<config>/plugins\n"); } };
JS
: >"$T/probe.log"
OPENCODE_CONFIG_DIR="$T/config2" "$OC" debug agents --standalone >/dev/null
grep -q '^loaded:<config>/plugin$' "$T/probe.log" || fail "<config>/plugin was not discovered"
grep -q '^loaded:<config>/plugins$' "$T/probe.log" || fail "<config>/plugins was not discovered"
echo "PASS discovery: both <config>/plugin and <config>/plugins are scanned"

# --- run 4: default-model precedence in a real `opencode run` ---------------
# Two fake OpenAI-compatible providers on 127.0.0.1 record which model each
# request targets. The fake returns HTTP 500, so no request leaves the machine.
command -v python3 >/dev/null || fail "python3 is required for the precedence probe"
PORT="$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
cat >"$T/fakeprov.py" <<'PYEOF'
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        with open(sys.argv[2], "a") as f:
            f.write(self.path + " model=" + str(json.loads(body).get("model")) + "\n")
        self.send_response(500)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"error":{"message":"probe"}}')
    def log_message(self, *args):
        pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PYEOF
: >"$T/req.log"
python3 -I "$T/fakeprov.py" "$PORT" "$T/req.log" &
FAKE_PID=$!
trap 'kill "$FAKE_PID" 2>/dev/null; rm -rf "$T"' EXIT

mkdir -p "$T/config3/ext/default-probe"
cat >"$T/config3/opencode.json" <<JSON
{
  "model": "fakea/model-static",
  "plugins": [{ "package": "./ext/default-probe" }],
  "provider": {
    "fakea": { "npm": "@ai-sdk/openai-compatible", "name": "fakea",
      "options": { "baseURL": "http://127.0.0.1:$PORT/a/v1", "apiKey": "probe" },
      "models": { "model-static": { "name": "static" } } },
    "fakeb": { "npm": "@ai-sdk/openai-compatible", "name": "fakeb",
      "options": { "baseURL": "http://127.0.0.1:$PORT/b/v1", "apiKey": "probe" },
      "models": { "model-plugin": { "name": "plugin" } } }
  }
}
JSON
echo '{"name":"default-probe","type":"module","main":"index.js"}' >"$T/config3/ext/default-probe/package.json"
cat >"$T/config3/ext/default-probe/index.js" <<'JS'
export default { id: "default-probe", async setup(ctx) {
  let phase2 = false;
  await ctx.model.transform(() => {
    if (phase2) return;
    phase2 = true;
    void ctx.model.transform((editor) => editor.default.set("fakeb", "model-plugin"));
  });
}};
JS

# The run itself fails against the fake provider; only the request log matters.
OPENCODE_CONFIG_DIR="$T/config3" timeout 120 "$OC" run --standalone "probe" >/dev/null 2>&1 || true
grep -q '^/b/v1/chat/completions model=model-plugin$' "$T/req.log" \
  || fail "plugin default did not outrank the static model key: $(sort -u "$T/req.log" | tr '\n' ' ')"
if grep -q '^/a/' "$T/req.log"; then fail "static model key was used despite the plugin default"; fi
echo "PASS precedence: plugin default outranks the static opencode.json model key"

: >"$T/req.log"
OPENCODE_CONFIG_DIR="$T/config3" timeout 120 "$OC" run --standalone -m fakea/model-static "probe" >/dev/null 2>&1 || true
grep -q '^/a/v1/chat/completions model=model-static$' "$T/req.log" \
  || fail "-m flag did not outrank the plugin default: $(sort -u "$T/req.log" | tr '\n' ' ')"
if grep -q '^/b/' "$T/req.log"; then fail "plugin default was used despite -m"; fi
echo "PASS precedence: an explicit -m flag outranks the plugin default"

echo "ALL PROBES PASSED"
