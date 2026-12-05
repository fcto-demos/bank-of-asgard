#!/usr/bin/env bash
# stop-demo.sh — Stop all Bank of Asgard demo processes
# Usage: ./scripts/stop-demo.sh [--quiet]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PID_FILE="$ROOT/.demo.pids"

# ── Ports (edit here if you change a service port) ────────────────────────────
PORT_FRONTEND=5173
PORT_SERVER=3002
PORT_API=8010
PORT_AGENT=8011
PORT_MCP=8012
PORT_SAVINGS=8013
PORT_TAX=8014
PORT_DIGEST=8015
PORT_SLIDES=8027

QUIET=false
[[ "${1:-}" == "--quiet" ]] && QUIET=true

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; BOLD='\033[1m'; NC='\033[0m'

ok()   { $QUIET || echo -e "  ${GREEN}✔${NC}  $1"; }
warn() { $QUIET || echo -e "  ${YELLOW}⚠${NC}  $1"; }

$QUIET || echo -e "\n${BOLD}Bank of Asgard — stopping demo${NC}"
$QUIET || echo    "────────────────────────────────────────"

# ── Cluster public routes off (before the PID check: they may have been switched on by
# hand, with nothing running locally). public-routes.sh checks the current state first
# and changes nothing when they're already off. Never fatal.
if routes_out=$("$SCRIPT_DIR/public-routes.sh" off 2>&1); then
    $QUIET || echo "$routes_out" | sed 's/^/     /'
    ok "Cluster public routes off"
else
    warn "Cluster public routes not switched off — run ./demo_scripts/public-routes.sh off:"
    $QUIET || echo "$routes_out" | sed 's/^/     /'
fi

if [[ ! -f "$PID_FILE" ]]; then
    warn "No .demo.pids file found — nothing to stop."
    exit 0
fi

stop_process() {
    local name="$1" pid="$2"
    if kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
        # Give it 5s to exit gracefully, then force-kill
        local waited=0
        while kill -0 "$pid" 2>/dev/null && [[ $waited -lt 5 ]]; do
            sleep 1
            ((waited++)) || true
        done
        if kill -0 "$pid" 2>/dev/null; then
            kill -KILL "$pid" 2>/dev/null || true
        fi
        ok "Stopped $name (pid $pid)"
    else
        warn "$name (pid $pid) was not running"
    fi
}

while IFS=: read -r name pid; do
    [[ -z "$pid" ]] && continue
    stop_process "$name" "$pid"
done < "$PID_FILE"

rm -f "$PID_FILE" "$ROOT/.demo.context"

# ── Port sweep — catch any orphaned children the PID kill missed ──────────────
for port in $PORT_API $PORT_AGENT $PORT_MCP $PORT_SAVINGS $PORT_TAX $PORT_DIGEST $PORT_SERVER $PORT_FRONTEND $PORT_SLIDES; do
    # Listeners only: a bare ":$port" also matches clients, such as the browser showing the app.
    pid=$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)
    if [[ -n "$pid" ]]; then
        kill -KILL $pid 2>/dev/null || true
        $QUIET || warn "Force-killed orphaned process on port $port (pid $pid)"
    fi
done

$QUIET || echo ""
$QUIET || echo -e "${GREEN}${BOLD}All services stopped.${NC}"
$QUIET || echo -e "Logs preserved in ${BOLD}.demo-logs/${NC} — delete manually if no longer needed."
$QUIET || echo ""
