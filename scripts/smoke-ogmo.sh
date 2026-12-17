#!/usr/bin/env bash
#
# smoke-ogmo.sh - isolated end-to-end test of the REAL ogmo plugin package
# in this repository against the installed OpenCode 2.x.
#
# It proves, with the live public optimizer payload:
#
#   1. the plugin loads from an opencode.json `plugins` object entry pointing
#      at this repo, with options { defaultTier: "balanced", gsd: "auto" };
#   2. the built-in build and plan agents carry the live go/general
#      balanced model (the default tier under the standard profile), and
#      no ogmo-* tier agents are created;
#   3. a gsd-planner stand-in gets the heavy model and a
#      gsd-codebase-mapper stand-in gets the light model;
#   4. a second run is idempotent: same models, and the log says the payload
#      is unchanged / served from cache;
#   5. no run logs "refresh failed" or a "did not end on the desired model"
#      warning, and the first run logs the refreshed line.
#
# The first refresh is asynchronous: on the very first `debug agents` run
# the listing may be produced before the fetch lands and the reload applies.
# The cache is written to plugin storage before the reload, so a later run
# reads it at startup. This script therefore runs `debug agents` repeatedly
# until the end state is visible, then asserts it. That convergence across
# runs IS the behavior being proven; see docs/DESIGN.md "Startup".
#
# Isolation mirrors scripts/probe-ogmo-plugin.sh exactly: HOME,
# OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME and
# XDG_STATE_HOME all point inside one mktemp directory, `opencode debug
# paths` is asserted before anything runs, and every agent listing uses
# --standalone. It never touches the real config, GSD configuration, or the
# running background service. Fetching the real public payload over the network is
# intentional.
#
# Usage: scripts/smoke-ogmo.sh [path-to-opencode]
# Exit: 0 when every assertion passes, 1 otherwise.

set -euo pipefail

OC="${1:-${OPENCODE_BIN:-$(command -v opencode)}}"
if [ -z "$OC" ] || [ ! -x "$OC" ]; then
  echo "FAIL: opencode binary not found (pass it as \$1 or set OPENCODE_BIN)" >&2
  exit 1
fi

REPO="$(cd "$(dirname "$0")/.." && pwd)"
PAYLOAD_URL="https://ogmo.dev/ogmo/select.json"

T="$(mktemp -d "${TMPDIR:-/tmp}/ogmo-opencode-smoke.XXXXXX")"
trap 'rm -rf "$T"' EXIT

mkdir -p "$T/home" "$T/config/agents" "$T/data" "$T/cache" "$T/state"

# The real plugin package in this repo, via the object form (the tuple form
# is rejected by 2.4.5). Package paths resolve relative to the config file,
# so the entry must point at the repo directory.
cat >"$T/config/opencode.json" <<JSON
{
  "\$schema": "https://opencode.ai/v2/config.json",
  "plugins": [
    {
      "package": "$REPO",
      "options": { "defaultTier": "balanced", "gsd": "auto" }
    }
  ]
}
JSON

# GSD stand-ins with stale pinned models the plugin must replace.
cat >"$T/config/agents/gsd-planner.md" <<'MD'
---
name: gsd-planner
description: Stand-in for the open-gsd planner agent.
mode: subagent
model: stale-provider/planner-old
---

You are a GSD planner stand-in.
MD
cat >"$T/config/agents/gsd-codebase-mapper.md" <<'MD'
---
name: gsd-codebase-mapper
description: Stand-in for the open-gsd codebase mapper agent.
mode: subagent
model: stale-provider/mapper-old
---

You are a GSD codebase mapper stand-in.
MD

export HOME="$T/home"
export OPENCODE_CONFIG_DIR="$T/config"
export XDG_CONFIG_HOME="$T/xdg-config"
export XDG_DATA_HOME="$T/data"
export XDG_CACHE_HOME="$T/cache"
export XDG_STATE_HOME="$T/state"
export OPENCODE_DISABLE_MODELS_FETCH=1

fail() {
  echo "FAIL: $*" >&2
  echo "--- last stderr ---" >&2
  cat "$T/stderr.log" >&2 2>/dev/null || true
  echo "--- last agents (relevant) ---" >&2
  jq -c '.[] | select(.id == "build" or .id == "plan" or .id == "gsd-planner" or .id == "gsd-codebase-mapper") | {id, mode, model}' \
    "$T/agents.json" >&2 2>/dev/null || cat "$T/agents.json" >&2 2>/dev/null || true
  echo "--- isolated dir kept logs under $T ---" >&2
  exit 1
}

# --- prove isolation before running anything (mirrors the probe) ------------
# Note: `debug paths` is a local printer and rejects --standalone on 2.4.5;
# the probe runs it without the flag too. Every other invocation below uses
# --standalone.
"$OC" debug paths >"$T/paths.txt"
grep -qx "config     $T/config" "$T/paths.txt" || fail "config path is not isolated: $(grep '^config' "$T/paths.txt")"
grep -qx "data       $T/data/opencode" "$T/paths.txt" || fail "data path is not isolated: $(grep '^data' "$T/paths.txt")"
grep -qx "home       $T/home" "$T/paths.txt" || fail "home is not isolated: $(grep '^home' "$T/paths.txt")"
echo "PASS isolation: $(grep -E '^(home|config|data|state) ' "$T/paths.txt" | tr '\n' ' ')"

# --- live payload expectations ----------------------------------------------
curl -fsS "$PAYLOAD_URL" -o "$T/live-select.json" || fail "could not fetch the live payload from $PAYLOAD_URL"
for tier in heavy balanced light free; do
  model="$(jq -r --arg t "$tier" '.plans.go.profiles.general.tiers[$t]' "$T/live-select.json")"
  [ -n "$model" ] && [ "$model" != "null" ] || fail "live payload has no go/general tier $tier"
  eval "EXPECTED_${tier}=\"\$model\""
done

# Expected agent model object for a payload id like opencode-go/<slug>.
expected_ref() {
  jq -nc --arg m "$1" '{id: ($m | split("/") | .[1:][0]), providerID: ($m | split("/")[0])}'
}

check_build_plan() {
  local file="$1"
  # build and plan both carry the balanced model (defaultTier under the
  # standard profile), model only.
  jq -e --argjson want "$(expected_ref "$EXPECTED_balanced")" '
    [.[] | select(.id == "build" or .id == "plan")] as $bp
    | ($bp | length == 2)
      and ($bp | map(.model == $want) | all)
  ' "$file" >/dev/null || return 1
  # No ogmo-* tier agents are created.
  jq -e '[.[] | select(.id | startswith("ogmo-"))] | length == 0' \
    "$file" >/dev/null || return 1
  jq -e --argjson want "$(expected_ref "$EXPECTED_heavy")" '
    .[] | select(.id == "gsd-planner") | .model == $want
  ' "$file" >/dev/null || return 1
  jq -e --argjson want "$(expected_ref "$EXPECTED_light")" '
    .[] | select(.id == "gsd-codebase-mapper") | .model == $want
  ' "$file" >/dev/null || return 1
  return 0
}

# --- first convergence: run until the refresh has landed ---------------------
# Run 1 may list agents before the async first refresh completes; the
# payload is cached before the reload, so a subsequent run applies it at
# startup. Loop until the end state is visible (bounded).
#
# The "default model reads back as ..." notice is expected and allowed in
# every run below: this isolated env has no opencode-go credentials, so
# the host falls back to its built-in default. It is not the agent
# end-state warning asserted absent in the loops below.
converged=0
firstRefreshed=0
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  # --print-logs routes plugin console.error lines to stderr (server logs
  # require --standalone); without it the log assertions below cannot see them.
  timeout 120 "$OC" debug agents --standalone --print-logs >"$T/agents.json" 2>"$T/stderr.log" \
    || fail "opencode debug agents failed on attempt $attempt"
  grep -q "refresh failed" "$T/stderr.log" \
    && fail "run $attempt stderr contains a refresh failure"
  grep -q "did not end on the desired model" "$T/stderr.log" \
    && fail "run $attempt stderr contains an end-state verification warning"
  if [ "$attempt" -eq 1 ] && grep -q "refreshed plan=go workload=general" "$T/stderr.log"; then
    firstRefreshed=1
  fi
  if check_build_plan "$T/agents.json"; then
    converged=$attempt
    break
  fi
  echo "attempt $attempt: end state not visible yet (first refresh may land on a later run); retrying"
  sleep 2
done
[ "$converged" -gt 0 ] || fail "build/plan models / gsd mapping never converged to the live payload after 10 runs"
[ "$firstRefreshed" -eq 1 ] || fail "first run did not log 'refreshed plan=go workload=general'"
echo "PASS first refresh log: first run logged 'refreshed plan=go workload=general'"
echo "PASS build/plan: build and plan carry the live balanced model and no ogmo-* tier agents were created"
echo "PASS gsd mapping: gsd-planner got the heavy model, gsd-codebase-mapper got the light model"
echo "PASS first refresh: end state visible on run $converged (later runs read the cached payload)"

# --- idempotence: a second run with a fresh cache changes nothing ------------
jq -c '[.[] | select(.id == "build" or .id == "plan" or .id == "gsd-planner" or .id == "gsd-codebase-mapper")
        | {id, mode, model}] | sort_by(.id)' "$T/agents.json" >"$T/models-run1.json"

cp "$T/stderr.log" "$T/stderr-run1.log" 2>/dev/null || true
: >"$T/stderr.log"
timeout 120 "$OC" debug agents --standalone --print-logs >"$T/agents2.json" 2>"$T/stderr.log" \
  || fail "second opencode debug agents run failed"

jq -c '[.[] | select(.id == "build" or .id == "plan" or .id == "gsd-planner" or .id == "gsd-codebase-mapper")
        | {id, mode, model}] | sort_by(.id)' "$T/agents2.json" >"$T/models-run2.json"
cmp -s "$T/models-run1.json" "$T/models-run2.json" \
  || fail "second run changed models (not idempotent): $(diff "$T/models-run1.json" "$T/models-run2.json" | tr '\n' ' ')"
check_build_plan "$T/agents2.json" || fail "second run no longer matches the live payload"

# Scope this to run 2's own stderr only: the data dir also holds earlier
# runs' server logs, which must not satisfy run 2's idempotence assertion.
grep -q "refresh failed" "$T/stderr.log" \
  && fail "second run stderr contains a refresh failure"
grep -q "did not end on the desired model" "$T/stderr.log" \
  && fail "second run stderr contains an end-state verification warning"
grep -Eq 'payload unchanged|serving from cache' "$T/stderr.log" \
  || fail "second run log does not say the payload is unchanged / served from cache: $(cat "$T/stderr.log" | tr '\n' ' ' | head -c 400)"
echo "PASS idempotence: second run kept the same models and served the payload from cache"

echo "ALL SMOKE CHECKS PASSED"
