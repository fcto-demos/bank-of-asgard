#!/usr/bin/env bash
# restart.sh — stop and restart a single Bank of Asgard service
# Usage: ./demo_scripts/restart.sh <service>
# Services: transactions-api | agent | mcp | mcp-poisoned | mcp-poisoned-result | savings | tax | digest | server | frontend | presentation
#           (tax = the durable tax agent, durable-tax-agent/; digest = durable-digest-agent/)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PID_FILE="$ROOT/.demo.pids"
CONTEXT_FILE="$ROOT/.demo.context"
LOG_DIR="$ROOT/.demo-logs"

PORT_API=8010
PORT_AGENT=8011
PORT_MCP=8012
PORT_SAVINGS=8013
PORT_TAX=8014
PORT_DIGEST=8015
PORT_SERVER=3002
PORT_FRONTEND=5173
PORT_SLIDES=8027

# Native launches bind the standalone Python services (API, MCP, savings, tax) to localhost
# only — on a public VM their ports would otherwise be reachable directly. Override with
# BIND_HOST=0.0.0.0 if something off-host (e.g. a container) must reach them.
export BIND_HOST="${BIND_HOST:-127.0.0.1}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; BOLD='\033[1m'; NC='\033[0m'

info()    { echo -e "  ${BLUE}→${NC}  $1"; }
ok()      { echo -e "  ${GREEN}✔${NC}  $1"; }
warn()    { echo -e "  ${YELLOW}⚠${NC}  $1"; }
section() { echo -e "\n${BOLD}${BLUE}▸ $1${NC}"; }
die()     { echo -e "\n${RED}${BOLD}Error: $1${NC}" >&2; exit 1; }

SERVICE="${1:-}"

show_help() {
    echo ""
    echo -e "${BOLD}Usage:${NC} ./demo_scripts/restart.sh <service>"
    echo ""
    echo -e "  ${BOLD}service${NC}   transactions-api | agent | mcp | mcp-poisoned | mcp-poisoned-result | savings | tax | digest | server | frontend | presentation"
    echo -e "            (mcp-poisoned = agencies server with a poisoned tool description, for the rug-pull demo;"
    echo -e "             mcp-poisoned-result = same tools, poisoned results, for the gateway screening demo)"
    echo ""
    echo -e "${BOLD}Examples:${NC}"
    echo "  ./demo_scripts/restart.sh agent"
    echo "  ./demo_scripts/restart.sh mcp"
    echo "  ./demo_scripts/restart.sh mcp-poisoned"
    echo "  ./demo_scripts/restart.sh savings"
    echo "  ./demo_scripts/restart.sh transactions-api"
    echo ""
}

[[ -z "$SERVICE" || "$SERVICE" == "--help" ]] && { show_help; exit 0; }
[[ -f "$PID_FILE" ]]    || die "No demo instance running (.demo.pids not found). Start with ./demo_scripts/start-demo.sh"
[[ -f "$CONTEXT_FILE" ]] || die ".demo.context not found — was the demo started with start-demo.sh?"

# Load startup context (AGENT, AGENT_ARG, USE_AMP)
# shellcheck source=/dev/null
source "$CONTEXT_FILE"

ENV_PROFILE="${ENV_PROFILE:-unknown}"
echo -e "\n${BOLD}Bank of Asgard — restart $SERVICE${NC}  ${YELLOW}[env: $ENV_PROFILE]${NC}"
echo    "────────────────────────────────────────"

# ── Stop a named service by its PID file entry ────────────────────────────────
stop_service() {
    local name="$1"
    local pid
    pid=$(grep "^$name:" "$PID_FILE" 2>/dev/null | cut -d: -f2 || true)

    if [[ -z "$pid" ]]; then
        warn "$name not found in .demo.pids — skipping stop"
        return 0
    fi

    if kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
        local waited=0
        while kill -0 "$pid" 2>/dev/null && [[ $waited -lt 5 ]]; do
            sleep 1; ((waited++)) || true
        done
        kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
        ok "Stopped $name (pid $pid)"
    else
        warn "$name (pid $pid) was not running"
    fi

    local tmp
    tmp=$(mktemp)
    { grep -v "^$name:" "$PID_FILE" || true; } > "$tmp"
    mv "$tmp" "$PID_FILE"
}

# ── Register the new PID back into the PID file ───────────────────────────────
register_pid() {
    echo "$1:$2" >> "$PID_FILE"
}

# ── Kill any process on a port and wait until it is actually free ─────────────
free_port() {
    local port="$1" timeout="${2:-15}"
    local pid elapsed=0

    # Kill whatever still listens on the port. Only listeners: a bare ":$port" also matches
    # clients connected to it, such as the browser showing the page.
    pid=$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)
    if [[ -n "$pid" ]]; then
        warn "Port $port still held by pid $pid — force-killing"
        kill -KILL $pid 2>/dev/null || true
    fi

    # Wait until the port is confirmed free
    info "Waiting for port $port to be released..."
    while [[ $elapsed -lt $timeout ]]; do
        if ! lsof -tiTCP:"$port" -sTCP:LISTEN &>/dev/null; then
            ok "Port $port is free"
            return 0
        fi
        sleep 1; ((elapsed++)) || true
    done
    die "Port $port still in use after ${timeout}s — cannot restart"
}

# ── Verify the background process is still alive a moment after launch ────────
check_launched() {
    local pid="$1" service="$2"
    sleep 2
    if ! kill -0 "$pid" 2>/dev/null; then
        die "$service process (pid $pid) exited immediately — check the log above"
    fi
}

# ── Health check helpers ──────────────────────────────────────────────────────
wait_for_port() {
    local port="$1" service="$2" timeout="${3:-60}"
    local elapsed=0
    info "Waiting for $service..."
    while [[ $elapsed -lt $timeout ]]; do
        if (echo >/dev/tcp/localhost/$port) 2>/dev/null; then
            ok "$service is up"
            return 0
        fi
        sleep 2; elapsed=$((elapsed + 2))
    done
    die "$service did not start within ${timeout}s — check $LOG_DIR/mcp.log"
}

wait_for_http() {
    local url="$1" service="$2" timeout="${3:-60}"
    local elapsed=0
    info "Waiting for $service..."
    while [[ $elapsed -lt $timeout ]]; do
        if curl -sf --max-time 2 "$url" >/dev/null 2>&1; then
            ok "$service is up"
            return 0
        fi
        sleep 2; elapsed=$((elapsed + 2))
    done
    die "$service did not start within ${timeout}s — check $LOG_DIR/$service.log"
}

# ── Per-service restart ───────────────────────────────────────────────────────
case "$SERVICE" in

    transactions-api)
        section "Restarting transactions-api (port $PORT_API)"
        stop_service "transactions-api"
        free_port $PORT_API
        TXAPI_PY="$ROOT/transactions-api/venv/bin/python"
        [[ -f "$TXAPI_PY" ]] || die "transactions-api venv not found"
        (cd "$ROOT/transactions-api" && "$TXAPI_PY" -m uvicorn app.main:app --host "$BIND_HOST" --port "$PORT_API" \
            > "$LOG_DIR/transactions-api.log" 2>&1) &
        register_pid "transactions-api" "$!"
        check_launched "$!" "transactions-api"
        wait_for_http "http://localhost:$PORT_API/health" "transactions-api"
        LOG_FILE="$LOG_DIR/transactions-api.log"
        ;;

    agent)
        # Read startup context so we restart with the exact same framework + AMP setting
        [[ -n "$AGENT" ]]    || die "AGENT not set in .demo.context — re-run start-demo.sh"
        [[ -n "$USE_AMP" ]]  || die "USE_AMP not set in .demo.context — re-run start-demo.sh"
        AMP_LABEL=$( [[ "$USE_AMP" == "true" ]] && echo "AMP enabled" || echo "AMP disabled" )
        HTTP_TRACING="${HTTP_TRACING:-false}"
        [[ "$HTTP_TRACING" == "true" ]] && AMP_LABEL="$AMP_LABEL + HTTP tracing"
        DEMO_VERSION="${DEMO_VERSION:-v1}"
        section "Restarting $AGENT_ARG (port $PORT_AGENT)"
        ok "Framework: $AGENT_ARG  |  $AMP_LABEL  |  Demo version: $DEMO_VERSION"
        stop_service "agent"
        free_port $PORT_AGENT
        AGENT_DIR="$ROOT/transactions-agent"
        AGENT_ENV="$ROOT/transactions-agent/.env"
        UVICORN="$AGENT_DIR/$AGENT/venv/bin/uvicorn"
        AMP_INSTRUMENT="$AGENT_DIR/$AGENT/venv/bin/amp-instrument"
        [[ -f "$UVICORN" ]]   || die "venv not found for $AGENT — check $AGENT_DIR/$AGENT/venv/"
        [[ -f "$AGENT_ENV" ]] || die "transactions-agent/.env not found"
        if [[ "$USE_AMP" == "true" ]]; then
            [[ -f "$AMP_INSTRUMENT" ]] || die "amp-instrument not found in $AGENT venv"
            _amp_var() { grep -E "^$1=" "$AGENT_ENV" | head -1 | cut -d'=' -f2- | tr -d '"' | tr -d "'"; }
            AMP_OTEL_ENDPOINT=$(_amp_var AMP_OTEL_ENDPOINT)
            AMP_AGENT_API_KEY=$(_amp_var AMP_AGENT_API_KEY)
            # CA bundle for a self-signed OTLP endpoint (e.g. an OpenChoreo cluster). Python
            # ignores the macOS Keychain, so the exporter needs an explicit PEM file.
            AGENT_OTEL_CERT=$(_amp_var OTEL_EXPORTER_OTLP_CERTIFICATE || true)
            AGENT_OTEL_CERT="${AGENT_OTEL_CERT/#\~/$HOME}"
            if [[ -n "$AGENT_OTEL_CERT" ]]; then
                [[ -f "$AGENT_OTEL_CERT" ]] || die "OTEL_EXPORTER_OTLP_CERTIFICATE points to a missing file: $AGENT_OTEL_CERT"
            fi
            (export AMP_OTEL_ENDPOINT AMP_AGENT_API_KEY DEMO_VERSION
             if [[ -n "$AGENT_OTEL_CERT" ]]; then export OTEL_EXPORTER_OTLP_CERTIFICATE="$AGENT_OTEL_CERT"; fi
             # --http-tracing (from .demo.context): see start-demo.sh for why both are exported here.
             if [[ "$HTTP_TRACING" == "true" ]]; then export HTTP_CLIENT_TRACING=true OTEL_SEMCONV_STABILITY_OPT_IN=http; fi
             cd "$AGENT_DIR" && PYTHONPATH="$AGENT_DIR" \
                "$AMP_INSTRUMENT" "$UVICORN" service:app \
                --app-dir "$AGENT" --port "$PORT_AGENT" \
                > "$LOG_DIR/agent.log" 2>&1) &
        else
            (set +u; set -a; source "$AGENT_ENV"; set +a; set -u; export DEMO_VERSION; cd "$AGENT_DIR" && PYTHONPATH="$AGENT_DIR" \
                "$UVICORN" service:app \
                --app-dir "$AGENT" --port "$PORT_AGENT" \
                > "$LOG_DIR/agent.log" 2>&1) &
        fi
        register_pid "agent" "$!"
        check_launched "$!" "agent"
        wait_for_http "http://localhost:$PORT_AGENT/openapi.json" "$AGENT"
        LOG_FILE="$LOG_DIR/agent.log"
        ;;

    mcp|mcp-poisoned|mcp-poisoned-result)
        # mcp-poisoned / mcp-poisoned-result swap in server_poisoned.py: the rug-pull demo
        # (injected tool description) / the gateway demo (injected tool result). "mcp" swaps back.
        MCP_SCRIPT="server.py"
        POISON_MODE=""
        case "$SERVICE" in
            mcp-poisoned)        MCP_SCRIPT="server_poisoned.py"; POISON_MODE="description" ;;
            mcp-poisoned-result) MCP_SCRIPT="server_poisoned.py"; POISON_MODE="result" ;;
        esac
        export POISON_MODE
        section "Restarting agencies-mcp-server (port $PORT_MCP) — $MCP_SCRIPT${POISON_MODE:+ (POISON_MODE=$POISON_MODE)}"
        stop_service "mcp"
        free_port $PORT_MCP
        MCP_PY="$ROOT/agencies-mcp-server/venv/bin/python"
        MCP_ENV="$ROOT/agencies-mcp-server/.env"
        [[ -f "$MCP_PY" ]]  || die "agencies-mcp-server venv not found"
        [[ -f "$MCP_ENV" ]] || die "agencies-mcp-server/.env not found"
        [[ -f "$ROOT/agencies-mcp-server/$MCP_SCRIPT" ]] || die "agencies-mcp-server/$MCP_SCRIPT not found"
        (set +u; set -a; source "$MCP_ENV"; set +a; set -u; cd "$ROOT/agencies-mcp-server" && "$MCP_PY" "$MCP_SCRIPT" \
            > "$LOG_DIR/mcp.log" 2>&1) &
        register_pid "mcp" "$!"
        check_launched "$!" "agencies-mcp-server"
        wait_for_port $PORT_MCP "agencies-mcp-server"
        LOG_FILE="$LOG_DIR/mcp.log"
        ;;

    savings)
        # Read startup context — savings-goals-agent has its own entry in Agent Manager,
        # so it needs its own AMP_OTEL_ENDPOINT/AMP_AGENT_API_KEY (from its own .env),
        # not transactions-agent's.
        USE_AMP="${USE_AMP:-false}"
        # DEMO_VERSION=v2 turns the savings agent rogue (see savings-goals-agent/server.py).
        DEMO_VERSION="${DEMO_VERSION:-v1}"
        section "Restarting savings-goals-agent (port $PORT_SAVINGS)"
        stop_service "savings"
        free_port $PORT_SAVINGS
        SAVINGS_PY="$ROOT/savings-goals-agent/venv/bin/python"
        SAVINGS_ENV="$ROOT/savings-goals-agent/.env"
        SAVINGS_AMP_INSTRUMENT="$ROOT/savings-goals-agent/venv/bin/amp-instrument"
        [[ -f "$SAVINGS_PY" ]]  || die "savings-goals-agent venv not found"
        [[ -f "$SAVINGS_ENV" ]] || die "savings-goals-agent/.env not found"
        if [[ "$USE_AMP" == "true" ]]; then
            [[ -f "$SAVINGS_AMP_INSTRUMENT" ]] || die "amp-instrument not found in savings-goals-agent venv"
            _savings_amp_var() { grep -E "^$1=" "$SAVINGS_ENV" | head -1 | cut -d'=' -f2- | tr -d '"' | tr -d "'"; }
            SAVINGS_AMP_OTEL_ENDPOINT=$(_savings_amp_var AMP_OTEL_ENDPOINT)
            SAVINGS_AMP_AGENT_API_KEY=$(_savings_amp_var AMP_AGENT_API_KEY)
            SAVINGS_OTEL_CERT=$(_savings_amp_var OTEL_EXPORTER_OTLP_CERTIFICATE || true)
            SAVINGS_OTEL_CERT="${SAVINGS_OTEL_CERT/#\~/$HOME}"
            if [[ -n "$SAVINGS_OTEL_CERT" ]]; then
                [[ -f "$SAVINGS_OTEL_CERT" ]] || die "OTEL_EXPORTER_OTLP_CERTIFICATE points to a missing file: $SAVINGS_OTEL_CERT"
            fi
            (export AMP_OTEL_ENDPOINT="$SAVINGS_AMP_OTEL_ENDPOINT" AMP_AGENT_API_KEY="$SAVINGS_AMP_AGENT_API_KEY" DEMO_VERSION
             if [[ -n "$SAVINGS_OTEL_CERT" ]]; then export OTEL_EXPORTER_OTLP_CERTIFICATE="$SAVINGS_OTEL_CERT"; fi
             cd "$ROOT/savings-goals-agent" && "$SAVINGS_AMP_INSTRUMENT" "$SAVINGS_PY" server.py \
                > "$LOG_DIR/savings.log" 2>&1) &
        else
            (set +u; set -a; source "$SAVINGS_ENV"; set +a; set -u; export DEMO_VERSION; cd "$ROOT/savings-goals-agent" && "$SAVINGS_PY" server.py \
                > "$LOG_DIR/savings.log" 2>&1) &
        fi
        register_pid "savings" "$!"
        check_launched "$!" "savings-goals-agent"
        wait_for_port $PORT_SAVINGS "savings-goals-agent"
        LOG_FILE="$LOG_DIR/savings.log"
        ;;

    tax)
        # The durable tax agent (durable-tax-agent/, Ballerina on Temporal). Its returns
        # live in Temporal, so a restart picks up every waiting return where it stopped:
        # restarting it mid-review is part of the durability demo. The Python tax-agent/
        # is deprecated and no longer started.
        USE_AMP="${USE_AMP:-false}"
        TAX_DIR="$ROOT/durable-tax-agent"
        PORT_TEMPORAL=7233
        section "Restarting the durable tax agent (port $PORT_TAX)"
        command -v bal &>/dev/null || die "bal (Ballerina) not found — install it from https://ballerina.io/downloads/"
        [[ -f "$TAX_DIR/Config.toml" ]] || die "durable-tax-agent/Config.toml not found — see \"Run locally\" in durable-tax-agent/README.md"
        stop_service "tax"
        free_port $PORT_TAX
        if (echo >/dev/tcp/localhost/$PORT_TEMPORAL) 2>/dev/null; then
            ok "Temporal running on port $PORT_TEMPORAL"
        else
            command -v temporal &>/dev/null || die "Temporal isn't running on port $PORT_TEMPORAL and the temporal CLI isn't installed — see \"Run Temporal\" in durable-tax-agent/README.md"
            stop_service "temporal"
            (cd "$TAX_DIR" && exec temporal server start-dev --db-filename ./temporal.db \
                > "$LOG_DIR/temporal.log" 2>&1) &
            register_pid "temporal" "$!"
            check_launched "$!" "Temporal"
            wait_for_port $PORT_TEMPORAL "Temporal"
        fi
        # With --amp, turn on the agent's ballerinax/amp tracing; the endpoint and API key
        # come from Config.toml's [ballerinax.amp] section. Tracing also needs observability
        # compiled in: without --observability-included every outgoing HTTP call fails
        # ("the tracer store is not initialized"), including the agent's model calls.
        (OBSERVABILITY_FLAG=""
         if [[ "$USE_AMP" == "true" ]]; then
             export BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGENABLED=true BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGPROVIDER=amp
             OBSERVABILITY_FLAG="--observability-included"
         fi
         # --sticky: pinned Dependencies.toml versions, as in start-demo.sh.
         cd "$TAX_DIR" && exec bal run --sticky $OBSERVABILITY_FLAG > "$LOG_DIR/tax.log" 2>&1) &
        TAX_PID=$!
        register_pid "tax" "$TAX_PID"
        # bal run compiles first: wait up to 5 minutes, but stop as soon as it exits.
        info "Waiting for the durable tax agent (bal run compiles first)..."
        tax_waited=0
        until (echo >/dev/tcp/localhost/$PORT_TAX) 2>/dev/null; do
            kill -0 "$TAX_PID" 2>/dev/null || { tail -20 "$LOG_DIR/tax.log" 2>/dev/null | sed 's/^/    /'; die "The durable tax agent exited — see $LOG_DIR/tax.log"; }
            [[ $tax_waited -lt 300 ]] || die "The durable tax agent did not start within 300s — check $LOG_DIR/tax.log"
            sleep 2; tax_waited=$((tax_waited + 2))
        done
        ok "Durable tax agent is up"
        LOG_FILE="$LOG_DIR/tax.log"
        ;;

    digest)
        # The Daily Spending Digest agent (durable-digest-agent/, Ballerina on Temporal).
        # Subscriptions live in its H2 registry (data/), runs in Temporal: a restart loses
        # nothing, and the ticker catches up on any run that fell due while it was down.
        USE_AMP="${USE_AMP:-false}"
        DIGEST_DIR="$ROOT/durable-digest-agent"
        PORT_TEMPORAL=7233
        section "Restarting the Daily Digest agent (port $PORT_DIGEST)"
        command -v bal &>/dev/null || die "bal (Ballerina) not found — install it from https://ballerina.io/downloads/"
        [[ -f "$DIGEST_DIR/Config.toml" ]] || die "durable-digest-agent/Config.toml not found — see \"Configuration\" in durable-digest-agent/README.md"
        (echo >/dev/tcp/localhost/$PORT_TEMPORAL) 2>/dev/null \
            || die "Temporal isn't running on port $PORT_TEMPORAL — start it (./demo_scripts/restart.sh tax starts it) or run start-demo.sh"
        stop_service "digest"
        free_port $PORT_DIGEST
        (OBSERVABILITY_FLAG=""
         if [[ "$USE_AMP" == "true" ]]; then
             export BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGENABLED=true BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGPROVIDER=amp
             OBSERVABILITY_FLAG="--observability-included"
         fi
         # The registry (data/) holds subscriptions and encrypted tokens: owner-only.
         cd "$DIGEST_DIR" && umask 077 && mkdir -p data && chmod 700 data && { chmod 600 data/* 2>/dev/null || true; } \
           && exec bal run --sticky $OBSERVABILITY_FLAG > "$LOG_DIR/digest.log" 2>&1) &
        DIGEST_PID=$!
        register_pid "digest" "$DIGEST_PID"
        info "Waiting for the Daily Digest agent (bal run compiles first)..."
        digest_waited=0
        until (echo >/dev/tcp/localhost/$PORT_DIGEST) 2>/dev/null; do
            kill -0 "$DIGEST_PID" 2>/dev/null || { tail -20 "$LOG_DIR/digest.log" 2>/dev/null | sed 's/^/    /'; die "The Daily Digest agent exited — see $LOG_DIR/digest.log"; }
            [[ $digest_waited -lt 300 ]] || die "The Daily Digest agent did not start within 300s — check $LOG_DIR/digest.log"
            sleep 2; digest_waited=$((digest_waited + 2))
        done
        ok "Daily Digest agent is up"
        LOG_FILE="$LOG_DIR/digest.log"
        ;;

    server)
        section "Restarting server (port $PORT_SERVER)"
        stop_service "server"
        free_port $PORT_SERVER
        (cd "$ROOT/server" && node server.js \
            > "$LOG_DIR/server.log" 2>&1) &
        register_pid "server" "$!"
        check_launched "$!" "server"
        wait_for_http "http://localhost:$PORT_SERVER/health" "server"
        LOG_FILE="$LOG_DIR/server.log"
        ;;

    frontend)
        section "Restarting frontend (port $PORT_FRONTEND)"
        stop_service "frontend"
        free_port $PORT_FRONTEND
        info "Building frontend (vite preview serves dist/ — must be built first)..."
        (cd "$ROOT/app" && npm run build > "$LOG_DIR/frontend-build.log" 2>&1) \
            || die "Frontend build failed — check $LOG_DIR/frontend-build.log"
        (cd "$ROOT/app" && npm run preview \
            > "$LOG_DIR/frontend.log" 2>&1) &
        register_pid "frontend" "$!"
        check_launched "$!" "frontend"
        wait_for_http "http://localhost:$PORT_FRONTEND" "frontend" 90
        LOG_FILE="$LOG_DIR/frontend.log"
        ;;

    presentation)
        section "Restarting presentation server (port $PORT_SLIDES)"
        stop_service "presentation"
        free_port $PORT_SLIDES
        (cd "$ROOT/animations" && python3 serve.py "$PORT_SLIDES" \
            > "$LOG_DIR/presentation.log" 2>&1) &
        register_pid "presentation" "$!"
        check_launched "$!" "presentation"
        wait_for_http "http://localhost:$PORT_SLIDES/token-flow.html" "presentation"
        LOG_FILE="$LOG_DIR/presentation.log"
        ;;

    *)
        die "Unknown service '$SERVICE'. Choose: transactions-api, agent, mcp, savings, tax, digest, server, frontend, presentation"
        ;;
esac

echo ""
echo "────────────────────────────────────────"
echo -e "${GREEN}${BOLD}$SERVICE restarted.${NC}"
echo -e "  Log: ${BLUE}$LOG_FILE${NC}"
echo ""
