#!/usr/bin/env bash
# Start agent (playground API), scheduler and panel together; Ctrl-C stops all of them.
# Reload: panel has Vite HMR; mem/agent are rebuilt by `tsup --watch`; the agent server and
# the scheduler are restarted by scripts/watch-run.mjs when their build output / sources change.
set -u
set -m # each job gets its own process group so the whole tree can be killed

cd "$(dirname "$0")/.."

# Without an explicit dir the agent uses $SO_MIND_DIR or ~/.so-mind, the same store
# the hooks and proxy write to. Set SO_MIND_STORE_DIR to point at a separate one.
# Existing deployments may still name the original environment variables/store.
default_store="$HOME/.so-mind"
if [ ! -e "$default_store" ] && [ -e "$HOME/.so-memory" ]; then
  default_store="$HOME/.so-memory"
fi
SO_MIND_STORE_DIR="${SO_MIND_STORE_DIR-${SO_MEMORY_STORE_DIR:-}}"
SO_MIND_DIR="${SO_MIND_DIR-${SO_MEMORY_DIR:-$default_store}}"
export SO_MIND_DIR
store_args=()
if [ -n "${SO_MIND_STORE_DIR:-}" ]; then
  store_args=(--store-dir "$SO_MIND_STORE_DIR")
fi

# The scheduler needs an acting user. Default to the store's owner (the same identity the
# agent's ACL knows) so the panel's Todo page works without setup; SO_SCHED_USER wins.
if [ -z "${SO_SCHED_USER:-}" ]; then
  identity="${SO_MIND_STORE_DIR:-${SO_MIND_DIR:-$default_store}}/identity.json"
  if [ -f "$identity" ]; then
    SO_SCHED_USER=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("userId",""))' "$identity" 2>/dev/null || true)
    export SO_SCHED_USER
  fi
fi

# Quick requirement analysis and splitting use the same LLM relay as the agent. They only call it
# when a person presses a button, so it is on by default here; set SO_SCHED_LLM= (empty) to turn it off.
export SO_SCHED_LLM="${SO_SCHED_LLM-gateway}"

run() {
  local name=$1
  shift
  "$@" 2>&1 | awk -v p="[$name]" '{ print p " " $0; fflush() }'
}

pids=()

stop() {
  trap - INT TERM EXIT
  for pid in "${pids[@]}"; do
    kill -TERM -- "-$pid" 2>/dev/null
  done
  wait 2>/dev/null
}
trap 'stop; exit 0' INT TERM
trap stop EXIT

# The agent server runs from dist, so build once up front; the watchers then keep it fresh.
pnpm build:mem && pnpm build:agent || exit 1

run mem pnpm dev:mem &
pids+=($!)
run agent-build pnpm dev:agent &
pids+=($!)
run agent node scripts/watch-run.mjs --ext js packages/mem/dist packages/agent/dist -- \
  node packages/agent/dist/playground-cli.js ${store_args[@]+"${store_args[@]}"} &
pids+=($!)
run sched node scripts/watch-run.mjs --ext py packages/scheduler/src -- pnpm dev:sched &
pids+=($!)
run panel pnpm dev:panel &
pids+=($!)

echo "[dev] agent :8787, scheduler :8790, panel :5173; mem/agent/scheduler restart on change (Ctrl-C to stop)"

# macOS ships bash 3.2 (no `wait -n`): exit as soon as any service dies.
while true; do
  for pid in "${pids[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "[dev] a service exited, stopping the rest" >&2
      exit 1
    fi
  done
  sleep 1
done
