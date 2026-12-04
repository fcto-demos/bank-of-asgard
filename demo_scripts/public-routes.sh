#!/usr/bin/env bash
# public-routes.sh — switch the cluster services' public routes on or off
# Usage: ./demo_scripts/public-routes.sh on|off|status [mcp|savings|all]   (default: all)
#   mcp     = Agencies MCP server
#   savings = Savings Goals agent
#
# Each route's gateway and hostname come from the boa-agents Helm release (set them under
# <component>.httpRoute in helm/boa-agents/values.local.yaml, with enabled: false). This
# script only flips <component>.httpRoute.enabled with `helm upgrade --reuse-values`, so
# every other value (including the llm_config.yaml loaded at install) stays as it is, no
# pod restarts, and the in-cluster addresses keep working either way.
#
# Only routes not already in the requested state are changed; with nothing to change, no
# helm upgrade runs. start-demo.sh switches the routes on and stop-demo.sh switches them
# off. Exit codes: 0 done, 1 release missing, 2 usage, 3 kubectl/helm missing or cluster
# unreachable (checked with a 5 s timeout).
#
# Overrides: RELEASE (default boa-agents), NAMESPACE (default boa).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CHART="$ROOT/helm/boa-agents"
RELEASE="${RELEASE:-boa-agents}"
NAMESPACE="${NAMESPACE:-boa}"

# target -> values key | route (and service) name | port | path worth showing
component() {
  case "$1" in
    mcp)     echo "agenciesMcp agencies-mcp-server 8012 /mcp" ;;
    savings) echo "savingsAgent savings-goals-agent 8013 /.well-known/agent-card.json" ;;
  esac
}

usage() {
  echo "Usage: $0 on|off|status [mcp|savings|all]" >&2
  exit 2
}

# Hostname(s) the release would route for a values key; empty if none are set.
route_hosts() {
  helm get values "$RELEASE" -n "$NAMESPACE" -o json \
    | python3 -c 'import sys, json
r = ((json.load(sys.stdin).get(sys.argv[1]) or {}).get("httpRoute") or {})
print(" ".join(r.get("hostnames") or []))' "$1"
}

accepted() {
  kubectl -n "$NAMESPACE" get httproute "$1" \
    -o jsonpath='{.status.parents[0].conditions[?(@.type=="Accepted")].status}' 2>/dev/null || true
}

status_one() {
  local key route port path
  read -r key route port path <<<"$(component "$1")"
  if kubectl -n "$NAMESPACE" get httproute "$route" >/dev/null 2>&1; then
    echo "$1: public route ON (accepted by the gateway: $(accepted "$route" | sed 's/^$/unknown/'))"
    for h in $(kubectl -n "$NAMESPACE" get httproute "$route" -o jsonpath='{.spec.hostnames[*]}'); do
      echo "  https://$h$path"
    done
  else
    echo "$1: public route OFF"
  fi
  echo "  in-cluster: http://$route.$NAMESPACE.svc.cluster.local:$port$path"
}

# Fail fast (5 s) when the tools are missing or the cluster can't be reached, instead of
# letting helm hang: start-demo.sh / stop-demo.sh call this and must not stall on it.
require_cluster() {
  local tool
  for tool in kubectl helm python3; do
    command -v "$tool" >/dev/null 2>&1 || { echo "$tool not found." >&2; exit 3; }
  done
  if ! kubectl --request-timeout=5s -n "$NAMESPACE" get httproute -o name >/dev/null 2>&1; then
    echo "Can't reach namespace '$NAMESPACE' on kube context '$(kubectl config current-context 2>/dev/null || echo none)'." >&2
    exit 3
  fi
  if ! helm status "$RELEASE" -n "$NAMESPACE" >/dev/null 2>&1; then
    echo "Helm release '$RELEASE' not found in namespace '$NAMESPACE'." >&2
    exit 1
  fi
}

is_on() {
  local key route port path
  read -r key route port path <<<"$(component "$1")"
  kubectl --request-timeout=5s -n "$NAMESPACE" get httproute "$route" >/dev/null 2>&1
}

set_routes() {
  local enabled="$1"; shift
  local t key route port path sets=() todo=()
  require_cluster
  # Only touch the routes that aren't already in the requested state: no helm upgrade (and
  # no new release revision) when there is nothing to change.
  for t in "$@"; do
    if is_on "$t"; then [[ "$enabled" == false ]] && todo+=("$t")
    else [[ "$enabled" == true ]] && todo+=("$t")
    fi
  done
  if [[ ${#todo[@]} -eq 0 ]]; then
    echo "Already $([[ "$enabled" == true ]] && echo on || echo off) — nothing to change."
    for t in "$@"; do status_one "$t"; done
    return 0
  fi
  for t in "${todo[@]}"; do
    read -r key route port path <<<"$(component "$t")"
    if [[ "$enabled" == true && -z "$(route_hosts "$key")" ]]; then
      echo "The release has no $key.httpRoute hostnames. Set parentRefs and hostnames" >&2
      echo "in helm/boa-agents/values.local.yaml and run a normal helm upgrade first." >&2
      exit 1
    fi
    sets+=(--set "$key.httpRoute.enabled=$enabled")
  done
  helm upgrade "$RELEASE" "$CHART" -n "$NAMESPACE" --reuse-values "${sets[@]}" \
    --wait --timeout 2m >/dev/null
  if [[ "$enabled" == true ]]; then
    # Give the gateway a moment to program the routes before reporting.
    for t in "${todo[@]}"; do
      read -r key route port path <<<"$(component "$t")"
      for _ in $(seq 1 15); do
        [[ -n "$(accepted "$route")" ]] && break
        sleep 1
      done
    done
  fi
  for t in "$@"; do status_one "$t"; done
}

action="${1:-}"
case "${2:-all}" in
  all)         targets=(mcp savings) ;;
  mcp|savings) targets=("$2") ;;
  *)           usage ;;
esac

case "$action" in
  on)     set_routes true "${targets[@]}" ;;
  off)    set_routes false "${targets[@]}" ;;
  status) require_cluster; for t in "${targets[@]}"; do status_one "$t"; done ;;
  *)      usage ;;
esac
