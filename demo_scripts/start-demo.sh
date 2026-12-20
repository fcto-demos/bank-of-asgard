#!/usr/bin/env bash
# start-demo.sh — Bank of Asgard full-stack demo launcher
# Starts: transactions-api → selected agent → agencies-mcp-server → server → frontend
#         → presentation server (Token Flow + Inside our agents pages)
# Logs go to .demo-logs/  PIDs tracked in .demo.pids

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LOG_DIR="$ROOT/.demo-logs"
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

# Native launches bind the standalone Python services (API, MCP, savings, tax) to localhost
# only — on a public VM their ports would otherwise be reachable directly. Override with
# BIND_HOST=0.0.0.0 if something off-host (e.g. a container) must reach them.
export BIND_HOST="${BIND_HOST:-127.0.0.1}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; BOLD='\033[1m'; NC='\033[0m'

info()    { echo -e "  ${BLUE}→${NC}  $1"; }
ok()      { echo -e "  ${GREEN}✔${NC}  $1"; }
warn()    { echo -e "  ${YELLOW}⚠${NC}  $1"; }
fail()    { echo -e "  ${RED}✗${NC}  $1"; }
section() { echo -e "\n${BOLD}${BLUE}▸ $1${NC}"; }
die()     { echo -e "\n${RED}${BOLD}Error: $1${NC}" >&2; exit 1; }

show_help() {
    echo ""
    echo -e "${BOLD}Usage:${NC} ./demo_scripts/start-demo.sh [agent] [options]"
    echo ""
    echo -e "  ${BOLD}agent${NC}     langchain | autogen | strands  (prompted if omitted)"
    echo ""
    echo -e "${BOLD}Options:${NC}"
    echo "  --env=is|asgardeo  Back up existing .env files then switch to this profile"
    echo "                     (omit to keep your existing .env files unchanged)"
    echo "  --amp              Enable WSO2 Agent Manager (AMP) instrumentation"
    echo "                     Supported by: langchain, strands (autogen lacks the required packages)"
    echo "                     Also instruments savings-goals-agent and the durable tax and digest"
    echo "                     agents, which have their own entries in Agent Manager — each agent"
    echo "                     needs its own API key (the durable agents' in [ballerinax.amp] in"
    echo "                     their Config.toml)."
    echo "                     Requires: amp-instrumentation installed in both agent venvs"
    echo "                               AMP_OTEL_ENDPOINT and AMP_AGENT_API_KEY in transactions-agent/.env"
    echo "                               AMP_OTEL_ENDPOINT and AMP_AGENT_API_KEY in savings-goals-agent/.env"
    echo "  --http-tracing     With --amp, langchain only: also emit OTel HTTP client spans for"
    echo "                     httpx calls (stable HTTP semconv) and propagate traceparent."
    echo "                     Off by default — Agent Manager doesn't consume these spans yet."
    echo "  --v1 | --v2       Demo-only regression toggle for tracing/eval demos (default: v1)"
    echo "                     v2 deliberately degrades token usage and latency (bloated system"
    echo "                     prompt + over-fetching GetMyTransactions) to show up in traces,"
    echo "                     and turns the Savings Goals agent rogue: it never proposes a goal"
    echo "                     and keeps asking for more information, and the Coordinator keeps"
    echo "                     re-calling it. Capped by DEMO_MAX_ITERATIONS (default 5)."
    echo "  --no-public-routes Don't switch on the cluster's public routes (Agencies MCP and"
    echo "                     Savings agent, boa-agents Helm release). By default they're"
    echo "                     switched on once the demo is up, and stop-demo.sh switches them"
    echo "                     off. Skipped with a warning if the cluster can't be reached."
    echo "  --help             Show this help and exit"
    echo ""
    echo -e "${BOLD}Examples:${NC}"
    echo "  ./demo_scripts/start-demo.sh langchain              # uses existing .env files"
    echo "  ./demo_scripts/start-demo.sh langchain --env=asgardeo  # backs up then switches profile"
    echo "  ./demo_scripts/start-demo.sh strands --env=is --amp"
    echo "  ./demo_scripts/start-demo.sh langchain --amp --v2   # demo the regression with AMP tracing"
    echo ""
}

# ── Argument parsing ──────────────────────────────────────────────────────────
USE_AMP=false
HTTP_TRACING=false
AGENT_ARG=""
ENV_PROFILE=""
DEMO_VERSION="v1"
PUBLIC_ROUTES=true
for arg in "$@"; do
    case "$arg" in
        --amp)          USE_AMP=true ;;
        --no-public-routes) PUBLIC_ROUTES=false ;;
        --http-tracing) HTTP_TRACING=true ;;
        --env=is)       ENV_PROFILE="is" ;;
        --env=asgardeo) ENV_PROFILE="asgardeo" ;;
        --v1)           DEMO_VERSION="v1" ;;
        --v2)           DEMO_VERSION="v2" ;;
        --help)         show_help; exit 0 ;;
        -*)             die "Unknown option: $arg. Run --help for usage." ;;
        *)              [[ -z "$AGENT_ARG" ]] && AGENT_ARG="$arg" || die "Unexpected argument: $arg. Run --help for usage." ;;
    esac
done

# ── Existing instance guard ───────────────────────────────────────────────────
if [[ -f "$PID_FILE" ]]; then
    echo -e "${YELLOW}A demo instance is already running (found .demo.pids).${NC}"
    echo    "Run ./scripts/stop-demo.sh first, or delete .demo.pids to force-start."
    exit 1
fi

echo -e "\n${BOLD}Bank of Asgard — demo launcher${NC}"
echo    "────────────────────────────────────────"

# ── Agent selection (first, so the pre-flight checks only the chosen agent) ────
section "Agent selection"

if [[ -z "$AGENT_ARG" ]]; then
    echo ""
    echo "  Which agent implementation would you like to start?"
    echo "  1) langchain"
    echo "  2) autogen"
    echo "  3) strands"
    echo ""
    read -rp "  Enter choice [1-3]: " choice
    case "$choice" in
        1) AGENT_ARG="langchain" ;;
        2) AGENT_ARG="autogen"   ;;
        3) AGENT_ARG="strands"   ;;
        *) die "Invalid choice." ;;
    esac
fi

# Map profile/short name → folder name
case "$AGENT_ARG" in
    langchain|langchain-agent) AGENT="langchain-agent" ;;
    autogen|autogen-agent)     AGENT="autogen-agent"   ;;
    strands|strands-agent)     AGENT="strands-agent"   ;;
    *) die "Unknown agent '$AGENT_ARG'. Choose: langchain, autogen, or strands." ;;
esac

# ── Pre-flight (includes port checks — exits immediately on any failure) ───────
# Only the chosen agent's import is checked: another framework may not support this
# configuration (e.g. GATEWAY_AUTH_MODE=identity is langchain-only).
section "Running pre-flight checks"
"$SCRIPT_DIR/validate.sh" "$AGENT" || die "Pre-flight failed — fix the issues above first."

# ── AMP instrumentation selection ────────────────────────────────────────────
AMP_SUPPORTED=false
[[ "$AGENT" == "langchain-agent" || "$AGENT" == "strands-agent" ]] && AMP_SUPPORTED=true

if $USE_AMP && ! $AMP_SUPPORTED; then
    warn "AMP instrumentation is not supported by $AGENT_ARG (only langchain and strands). Skipping."
    USE_AMP=false
elif $AMP_SUPPORTED && ! $USE_AMP; then
    echo ""
    read -rp "  Enable AMP (Agent Manager) instrumentation? [y/N]: " amp_choice
    [[ "$amp_choice" =~ ^[Yy]$ ]] && USE_AMP=true || true
fi

if $HTTP_TRACING && { ! $USE_AMP || [[ "$AGENT" != "langchain-agent" ]]; }; then
    warn "--http-tracing needs --amp with the langchain agent. Skipping."
    HTTP_TRACING=false
fi

# ── MCP server paths ──────────────────────────────────────────────────────────
MCP_PY="$ROOT/agencies-mcp-server/venv/bin/python"
MCP_ENV="$ROOT/agencies-mcp-server/.env"
[[ -f "$MCP_PY" ]]  || die "agencies-mcp-server venv not found. Run: cd agencies-mcp-server && python3.13 -m venv venv && venv/bin/pip install -r requirements.txt"
[[ -f "$MCP_ENV" ]] || die "agencies-mcp-server/.env not found — copy from agencies-mcp-server/.env.example"

# ── Savings Goals agent paths ─────────────────────────────────────────────────
SAVINGS_PY="$ROOT/savings-goals-agent/venv/bin/python"
SAVINGS_ENV="$ROOT/savings-goals-agent/.env"
[[ -f "$SAVINGS_PY" ]]  || die "savings-goals-agent venv not found. Run: cd savings-goals-agent && python3.13 -m venv venv && venv/bin/pip install -r requirements.txt"
[[ -f "$SAVINGS_ENV" ]] || die "savings-goals-agent/.env not found — copy from savings-goals-agent/.env.example"

# ── Tax agent (durable-tax-agent: Ballerina on Temporal) ──────────────────────
# Optional, unlike the savings agent: without Ballerina, its Config.toml or a way to run
# Temporal, the rest of the demo still starts, minus the tax tools. Only the langchain
# coordinator has those tools, so it is skipped for the other agents. The Python tax-agent/
# is deprecated and no longer started.
TAX_DIR="$ROOT/durable-tax-agent"
PORT_TEMPORAL=7233
TAX_ENABLED=true
if [[ "$AGENT" != "langchain-agent" ]]; then
    TAX_ENABLED=false
    info "Tax agent skipped — only the langchain coordinator has the tax tools"
elif ! command -v bal &>/dev/null; then
    TAX_ENABLED=false
    warn "bal (Ballerina) not found — skipping the tax agent. Install Ballerina: https://ballerina.io/downloads/"
elif [[ ! -f "$TAX_DIR/Config.toml" ]]; then
    TAX_ENABLED=false
    warn "durable-tax-agent/Config.toml not found — skipping the tax agent. See \"Run locally\" in durable-tax-agent/README.md"
elif ! (echo >/dev/tcp/localhost/$PORT_TEMPORAL) 2>/dev/null && ! command -v temporal &>/dev/null; then
    TAX_ENABLED=false
    warn "Temporal isn't running on port $PORT_TEMPORAL and the temporal CLI isn't installed — skipping the tax agent. See \"Run Temporal\" in durable-tax-agent/README.md"
fi

# ── Daily Spending Digest agent (durable-digest-agent: Ballerina on Temporal) ─
# Optional, like the tax agent, but not tied to the coordinator: customers set it up from
# the web app's Daily digest page whichever agent runs the chat.
DIGEST_DIR="$ROOT/durable-digest-agent"
DIGEST_ENABLED=true
if ! command -v bal &>/dev/null; then
    DIGEST_ENABLED=false
    warn "bal (Ballerina) not found — skipping the Daily Digest agent"
elif [[ ! -f "$DIGEST_DIR/Config.toml" ]]; then
    DIGEST_ENABLED=false
    warn "durable-digest-agent/Config.toml not found — skipping the Daily Digest agent. See \"Configuration\" in durable-digest-agent/README.md"
elif ! (echo >/dev/tcp/localhost/$PORT_TEMPORAL) 2>/dev/null && ! command -v temporal &>/dev/null; then
    DIGEST_ENABLED=false
    warn "Temporal isn't running on port $PORT_TEMPORAL and the temporal CLI isn't installed — skipping the Daily Digest agent"
fi

# ── Read LLM config ───────────────────────────────────────────────────────────
LLM_CONFIG="$ROOT/llm_config.yaml"
LLM_PROVIDER=$(grep -E '^provider:' "$LLM_CONFIG" 2>/dev/null | sed 's/provider:[[:space:]]*//' | tr -d '[:space:]' || true)
LLM_MODEL=$(grep -E '^model:' "$LLM_CONFIG" 2>/dev/null | sed 's/model:[[:space:]]*//' | tr -d '[:space:]' || true)
LLM_GATEWAY=$(grep -E '^\s*enabled:\s*true' "$LLM_CONFIG" 2>/dev/null | head -1 || true)

LLM_PROVIDER="${LLM_PROVIDER:-openai}"
if [[ -z "$LLM_MODEL" ]]; then
    case "$LLM_PROVIDER" in
        openai)    LLM_MODEL="gpt-4o-mini" ;;
        gemini)    LLM_MODEL="gemini-2.5-flash-lite" ;;
        anthropic) LLM_MODEL="claude-sonnet-4-6" ;;
        bedrock)   LLM_MODEL="eu.anthropic.claude-sonnet-4-6-20250514-v1:0" ;;
        mistral)   LLM_MODEL="mistral-small-latest" ;;
        *)         LLM_MODEL="unknown" ;;
    esac
fi
if [[ -n "$LLM_GATEWAY" ]]; then LLM_VIA=" via gateway"; else LLM_VIA=""; fi

AGENT_DIR="$ROOT/transactions-agent"
AGENT_PY="$AGENT_DIR/$AGENT/venv/bin/python"
AMP_INSTRUMENT="$AGENT_DIR/$AGENT/venv/bin/amp-instrument"
[[ -f "$AGENT_PY" ]] || die "venv not found for $AGENT — run: python3.13 -m venv transactions-agent/$AGENT/venv && transactions-agent/$AGENT/venv/bin/pip install -r transactions-agent/$AGENT/requirements.txt"

SAVINGS_AMP_INSTRUMENT="$ROOT/savings-goals-agent/venv/bin/amp-instrument"

if $USE_AMP; then
    [[ -f "$AMP_INSTRUMENT" ]] || die "amp-instrument not found in $AGENT venv. Install via: $AGENT_DIR/$AGENT/venv/bin/pip install amp-instrumentation"
    AGENT_ENV="$ROOT/transactions-agent/.env"
    grep -q "AMP_OTEL_ENDPOINT" "$AGENT_ENV" 2>/dev/null || warn "AMP_OTEL_ENDPOINT not found in transactions-agent/.env"
    grep -q "AMP_AGENT_API_KEY" "$AGENT_ENV" 2>/dev/null || warn "AMP_AGENT_API_KEY not found in transactions-agent/.env"

    # Each agent has its own entry in Agent Manager — savings-goals-agent needs its own
    # AMP_OTEL_ENDPOINT/AMP_AGENT_API_KEY, read from its own .env, not transactions-agent's.
    [[ -f "$SAVINGS_AMP_INSTRUMENT" ]] || die "amp-instrument not found in savings-goals-agent venv. Install via: savings-goals-agent/venv/bin/pip install amp-instrumentation"
    grep -q "AMP_OTEL_ENDPOINT" "$SAVINGS_ENV" 2>/dev/null || warn "AMP_OTEL_ENDPOINT not found in savings-goals-agent/.env"
    grep -q "AMP_AGENT_API_KEY" "$SAVINGS_ENV" 2>/dev/null || warn "AMP_AGENT_API_KEY not found in savings-goals-agent/.env"
    ok "AMP instrumentation enabled (transactions-agent + savings-goals-agent, separate keys)"

    # The durable tax agent traces through ballerinax/amp: its endpoint and its own API key
    # are read from the [ballerinax.amp] section of its Config.toml.
    if $TAX_ENABLED && ! grep -q '^\[ballerinax\.amp\]' "$TAX_DIR/Config.toml"; then
        warn "No [ballerinax.amp] section in durable-tax-agent/Config.toml — its traces use the default endpoint, without an API key"
    fi
    if $DIGEST_ENABLED && ! grep -q '^\[ballerinax\.amp\]' "$DIGEST_DIR/Config.toml"; then
        warn "No [ballerinax.amp] section in durable-digest-agent/Config.toml — its traces use the default endpoint, without an API key"
    fi
fi

# The identity registry names agents and apps for the token audit, the server's Moesif profiles
# and the agent dashboard: identities.json (tracked) plus identities.local.json (this
# deployment's IDs). Problems are reported here, before anything starts; none stops the demo.
while IFS= read -r line; do
    [[ -n "$line" ]] && warn "$line"
done < <(DIGEST_ON="$DIGEST_ENABLED" TAX_ON="$TAX_ENABLED" python3 - "$ROOT" <<'PY'
import json, os, re, sys
root = sys.argv[1]
components = {}
for name in ("identities.json", "identities.local.json"):
    path = os.path.join(root, name)
    if not os.path.exists(path):
        if name == "identities.local.json":
            print("No identities.local.json: agents known only by their IDs show as IDs. Copy identities.local.example.json (see 'Naming your agents and apps' in README.md)")
        else:
            print("identities.json is missing: agents and apps show as raw IDs")
        continue
    try:
        for key, fields in (json.load(open(path)).get("components") or {}).items():
            into = components.setdefault(key, {})
            for field, value in (fields or {}).items():
                into[field] = into.get(field, []) + value if isinstance(value, list) else value
    except Exception as err:
        print(f"{name} is not valid JSON or not shaped like identities.json ({err}): the agents skip what they can't use")
def tax_uses_identity():
    path = os.path.join(root, "durable-tax-agent", "Config.toml")
    return os.path.exists(path) and re.search(r'^gatewayAuth\s*=\s*"identity"', open(path).read(), re.M)
if os.environ.get("DIGEST_ON") == "true" and not components.get("digest-agent", {}).get("agentId"):
    print("identities.local.json has no agentId for digest-agent: the digest agent's calls for customers show its IS agent ID, not its name")
if os.environ.get("TAX_ON") == "true" and tax_uses_identity() and not components.get("tax-agent", {}).get("clientIds"):
    print("identities.local.json has no clientIds for tax-agent: the tax agent's LLM calls (gatewayAuth = \"identity\") show the BOA-Agent-Tax client ID, not its name")
PY
)

ok "Using agent: ${AGENT_ARG}"

# ── IDP environment selection ─────────────────────────────────────────────────
section "IDP environment"

ENV_DIRS=(
    "$ROOT/agencies-mcp-server"
    "$ROOT/server"
    "$ROOT/transactions-agent"
    "$ROOT/transactions-api"
)

if [[ -z "$ENV_PROFILE" ]]; then
    ok "Using existing .env files"
else
    for dir in "${ENV_DIRS[@]}"; do
        [[ -f "$dir/.env" ]] && cp "$dir/.env" "$dir/.env.bak"
        src="$dir/.env.$ENV_PROFILE"
        if [[ -f "$src" ]]; then
            cp "$src" "$dir/.env"
            ok "$(basename "$dir")/.env  ← .env.$ENV_PROFILE"
        else
            warn "$(basename "$dir")/.env.$ENV_PROFILE not found — existing .env unchanged"
        fi
    done

    CONFIG_SRC="$ROOT/app/public/config.$ENV_PROFILE.js"
    CONFIG_DST="$ROOT/app/public/config.js"
    [[ -f "$CONFIG_DST" ]] && cp "$CONFIG_DST" "$ROOT/app/public/config.js.bak"
    if [[ -f "$CONFIG_SRC" ]]; then
        cp "$CONFIG_SRC" "$CONFIG_DST"
        ok "app/public/config.js  ← config.$ENV_PROFILE.js"
    else
        warn "app/public/config.$ENV_PROFILE.js not found — existing config.js unchanged"
    fi
fi

# ── Setup ─────────────────────────────────────────────────────────────────────
mkdir -p "$LOG_DIR"
: > "$PID_FILE"

# Start each demo with a clean token audit trail. The agents append (never truncate)
# to this file, so without this the Token Flow page's transaction_id list keeps growing
# with stale entries from previous demo runs. Unlike the .log files (overwritten with >
# on each start), this JSONL log would otherwise persist across demos.
: > "$LOG_DIR/token-audit.jsonl"

# Persist startup context so restart.sh can relaunch services identically
cat > "$ROOT/.demo.context" <<EOF
AGENT=$AGENT
AGENT_ARG=$AGENT_ARG
USE_AMP=$USE_AMP
HTTP_TRACING=$HTTP_TRACING
ENV_PROFILE=$ENV_PROFILE
DEMO_VERSION=$DEMO_VERSION
EOF

# Cleanup on unexpected exit during startup
cleanup_on_error() {
    echo -e "\n${RED}Startup interrupted — cleaning up...${NC}"
    "$SCRIPT_DIR/stop-demo.sh" --quiet 2>/dev/null || true
}
trap cleanup_on_error ERR INT TERM

# ── Crash detection: verify a background process is still alive after 2s ─────
check_launched() {
    local pid="$1" service="$2" log="$3"
    sleep 2
    if ! kill -0 "$pid" 2>/dev/null; then
        fail "$service exited immediately — last lines of log:"
        echo ""
        tail -20 "$log" 2>/dev/null | sed 's/^/    /'
        echo ""
        "$SCRIPT_DIR/stop-demo.sh" --quiet 2>/dev/null || true
        exit 1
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
        sleep 2
        elapsed=$((elapsed + 2))
    done
    fail "$service did not start within ${timeout}s — check $LOG_DIR/mcp.log"
    "$SCRIPT_DIR/stop-demo.sh" --quiet 2>/dev/null || true
    exit 1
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
        sleep 2
        elapsed=$((elapsed + 2))
    done
    fail "$service did not start within ${timeout}s — check .demo-logs/$service.log"
    "$SCRIPT_DIR/stop-demo.sh" --quiet 2>/dev/null || true
    exit 1
}

# ── Start transactions-api ────────────────────────────────────────────────────
section "Starting transactions-api (port $PORT_API)"

TXAPI_PY="$ROOT/transactions-api/venv/bin/python"
[[ -f "$TXAPI_PY" ]] || die "transactions-api venv not found — run: cd transactions-api && python3.13 -m venv venv && venv/bin/pip install -r requirements.txt"
(cd "$ROOT/transactions-api" && "$TXAPI_PY" -m uvicorn app.main:app --host "$BIND_HOST" --port "$PORT_API" \
    > "$LOG_DIR/transactions-api.log" 2>&1) &
echo "transactions-api:$!" >> "$PID_FILE"

wait_for_http "http://localhost:$PORT_API/health" "transactions-api"

# ── Start transactions-agent ──────────────────────────────────────────────────
section "Starting $AGENT (port $PORT_AGENT)"

UVICORN="$AGENT_DIR/$AGENT/venv/bin/uvicorn"
if $USE_AMP; then
    # Export only the two AMP vars amp-instrument needs at startup.
    # Do NOT source the whole .env — bash variable expansion would corrupt any
    # value containing $ (silently truncating secrets). Everything else is loaded
    # safely by Python's load_dotenv() after the process starts.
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
    # Exported INSIDE the subshell: each service reads its own .env, and a cert exported
    # in the parent shell would leak into every service launched after it — pointing a
    # service at a CA bundle chosen for a different service's endpoint.
    (export AMP_OTEL_ENDPOINT AMP_AGENT_API_KEY DEMO_VERSION
     if [[ -n "$AGENT_OTEL_CERT" ]]; then export OTEL_EXPORTER_OTLP_CERTIFICATE="$AGENT_OTEL_CERT"; fi
     # --http-tracing: httpx client spans (service.py) with stable HTTP semconv names. The
     # opt-in must be set before amp-instrument starts — OTel reads it once, when the first
     # instrumentor initialises — and it renames Traceloop's requests/urllib3 spans too.
     if $HTTP_TRACING; then export HTTP_CLIENT_TRACING=true OTEL_SEMCONV_STABILITY_OPT_IN=http; fi
     cd "$AGENT_DIR" && PYTHONPATH="$AGENT_DIR" "$AMP_INSTRUMENT" "$UVICORN" service:app \
        --app-dir "$AGENT" --port "$PORT_AGENT" \
        > "$LOG_DIR/agent.log" 2>&1) &
else
    info "Agent command: cd $AGENT_DIR && PYTHONPATH=$AGENT_DIR DEMO_VERSION=$DEMO_VERSION $UVICORN service:app --app-dir $AGENT --port $PORT_AGENT"
    (export DEMO_VERSION; cd "$AGENT_DIR" && PYTHONPATH="$AGENT_DIR" "$UVICORN" service:app \
        --app-dir "$AGENT" --port "$PORT_AGENT" \
        > "$LOG_DIR/agent.log" 2>&1) &
fi
echo "agent:$!" >> "$PID_FILE"
check_launched "$!" "$AGENT" "$LOG_DIR/agent.log"

wait_for_http "http://localhost:$PORT_AGENT/openapi.json" "$AGENT"

# ── Start agencies-mcp-server ─────────────────────────────────────────────────
section "Starting agencies-mcp-server (port $PORT_MCP)"

(set +u; set -a; source "$MCP_ENV"; set +a; set -u; cd "$ROOT/agencies-mcp-server" && "$MCP_PY" server.py \
    > "$LOG_DIR/mcp.log" 2>&1) &
echo "mcp:$!" >> "$PID_FILE"

wait_for_port $PORT_MCP "agencies-mcp-server"

# ── Start savings-goals-agent ──────────────────────────────────────────────────
section "Starting savings-goals-agent (port $PORT_SAVINGS)"

if $USE_AMP; then
    # Own AMP_OTEL_ENDPOINT/AMP_AGENT_API_KEY — this agent has its own entry in Agent
    # Manager, separate from transactions-agent's. Export only these two (not the whole
    # .env) — same $-expansion-corrupts-secrets reasoning as the transactions-agent branch.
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
echo "savings:$!" >> "$PID_FILE"

wait_for_port $PORT_SAVINGS "savings-goals-agent"

# ── Durable agents (Ballerina on Temporal): shared helpers ────────────────────
# bal run compiles before it starts, so allow a few minutes, and stop waiting as soon as
# the process ends (a compile or configuration error).
wait_for_bal_agent() {
    local pid="$1" port="$2" name="$3" log="$4" waited=0
    info "Waiting for the $name (bal run compiles first)..."
    until (echo >/dev/tcp/localhost/$port) 2>/dev/null; do
        if ! kill -0 "$pid" 2>/dev/null; then
            fail "The $name exited — last lines of $log:"
            tail -20 "$log" 2>/dev/null | sed 's/^/    /'
            "$SCRIPT_DIR/stop-demo.sh" --quiet 2>/dev/null || true
            exit 1
        fi
        if [[ $waited -ge 300 ]]; then
            fail "The $name did not start within 300s — check $log"
            "$SCRIPT_DIR/stop-demo.sh" --quiet 2>/dev/null || true
            exit 1
        fi
        sleep 2; waited=$((waited + 2))
    done
    ok "The $name is up"
}

# Temporal holds the tax returns and the digest runs. A Temporal already listening (e.g.
# one you started yourself) is reused and left running by stop-demo.sh; otherwise the dev
# server is started here, keeping its runs in durable-tax-agent/temporal.db across restarts.
if $TAX_ENABLED || $DIGEST_ENABLED; then
    section "Temporal (port $PORT_TEMPORAL)"
    if (echo >/dev/tcp/localhost/$PORT_TEMPORAL) 2>/dev/null; then
        ok "Temporal already running on port $PORT_TEMPORAL — reusing it"
    else
        (cd "$TAX_DIR" && exec temporal server start-dev --db-filename ./temporal.db \
            > "$LOG_DIR/temporal.log" 2>&1) &
        echo "temporal:$!" >> "$PID_FILE"
        check_launched "$!" "Temporal" "$LOG_DIR/temporal.log"
        wait_for_port $PORT_TEMPORAL "Temporal"
    fi
fi

# ── Start the durable tax agent ───────────────────────────────────────────────
if $TAX_ENABLED; then
    section "Starting the durable tax agent (port $PORT_TAX)"

    # With --amp, turn on the agent's ballerinax/amp tracing; the endpoint and API key
    # come from Config.toml's [ballerinax.amp] section. Tracing also needs observability
    # compiled in: without --observability-included every outgoing HTTP call fails
    # ("the tracer store is not initialized"), including the agent's model calls.
    (OBSERVABILITY_FLAG=""
     if $USE_AMP; then
         export BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGENABLED=true BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGPROVIDER=amp
         OBSERVABILITY_FLAG="--observability-included"
     fi
     # --sticky: use the versions in Dependencies.toml, not the newest patch on Central —
     # ballerina/ai 1.17.1 broke loading ballerina/workflow 1.0.4 ("failed to load the
     # module ... from its BIR due to: unexpected type: other"). The same error follows a
     # Ballerina upgrade (2201.14.2 can't load workflow 1.0.4): then re-resolve once with
     # `bal build --observability-included` (no --sticky) in each durable agent and keep
     # the new Dependencies.toml.
     cd "$TAX_DIR" && exec bal run --sticky $OBSERVABILITY_FLAG > "$LOG_DIR/tax.log" 2>&1) &
    TAX_PID=$!
    echo "tax:$TAX_PID" >> "$PID_FILE"
    wait_for_bal_agent "$TAX_PID" "$PORT_TAX" "durable tax agent" "$LOG_DIR/tax.log"
fi

# ── Start the Daily Spending Digest agent ─────────────────────────────────────
# Its subscription registry (H2) lives in durable-digest-agent/data/, so subscriptions and
# digests survive restarts; the daily runs themselves are Temporal workflows.
if $DIGEST_ENABLED; then
    section "Starting the Daily Digest agent (port $PORT_DIGEST)"
    (OBSERVABILITY_FLAG=""
     if $USE_AMP; then
         export BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGENABLED=true BAL_CONFIG_VAR_BALLERINA_OBSERVE_TRACINGPROVIDER=amp
         OBSERVABILITY_FLAG="--observability-included"
     fi
     # --sticky: keep the dependency versions in Dependencies.toml (see the tax agent above).
     # The registry (data/) holds subscriptions and encrypted tokens: owner-only.
     cd "$DIGEST_DIR" && umask 077 && mkdir -p data && chmod 700 data && { chmod 600 data/* 2>/dev/null || true; } \
       && exec bal run --sticky $OBSERVABILITY_FLAG > "$LOG_DIR/digest.log" 2>&1) &
    DIGEST_PID=$!
    echo "digest:$DIGEST_PID" >> "$PID_FILE"
    wait_for_bal_agent "$DIGEST_PID" "$PORT_DIGEST" "Daily Digest agent" "$LOG_DIR/digest.log"
fi

# ── Start server (Express) ────────────────────────────────────────────────────
section "Starting server (port $PORT_SERVER)"

(cd "$ROOT/server" && node server.js \
    > "$LOG_DIR/server.log" 2>&1) &
echo "server:$!" >> "$PID_FILE"

wait_for_http "http://localhost:$PORT_SERVER/health" "server"

# ── Start frontend (Vite) ─────────────────────────────────────────────────────
section "Starting frontend (port $PORT_FRONTEND)"

# Toggle AWS branding based on agent — strands uses Bedrock (AWS), others do not
CONFIG_JS="$ROOT/app/public/config.js"
if [[ "$AGENT" == "strands-agent" ]]; then
    tmp=$(mktemp) && sed 's/AWS_BRANDING: false/AWS_BRANDING: true/' "$CONFIG_JS" > "$tmp" && mv "$tmp" "$CONFIG_JS"
    ok "AWS branding enabled (strands/Bedrock)"
else
    tmp=$(mktemp) && sed 's/AWS_BRANDING: true/AWS_BRANDING: false/' "$CONFIG_JS" > "$tmp" && mv "$tmp" "$CONFIG_JS"
    ok "AWS branding disabled ($AGENT_ARG)"
fi

info "Building frontend (vite preview serves dist/ — must be built first)..."
(cd "$ROOT/app" && npm run build > "$LOG_DIR/frontend-build.log" 2>&1) \
    || die "Frontend build failed — check $LOG_DIR/frontend-build.log"
ok "Frontend built"

(cd "$ROOT/app" && npm run preview \
    > "$LOG_DIR/frontend.log" 2>&1) &
echo "frontend:$!" >> "$PID_FILE"

wait_for_http "http://localhost:$PORT_FRONTEND" "frontend" 90

# ── Start presentation server (animations) ────────────────────────────────────
# Serves the Token Flow page (reads .demo-logs/token-audit.jsonl), the Architecture
# Flow page (static) and the "Inside our agents" slide (reads Agent Manager through
# amctl). Standard library only, bound to 127.0.0.1 by serve.py itself.
section "Starting presentation server (port $PORT_SLIDES)"

(cd "$ROOT/animations" && python3 serve.py "$PORT_SLIDES" \
    > "$LOG_DIR/presentation.log" 2>&1) &
echo "presentation:$!" >> "$PID_FILE"
check_launched "$!" "presentation server" "$LOG_DIR/presentation.log"

wait_for_http "http://localhost:$PORT_SLIDES/token-flow.html" "presentation"

# ── Remove error trap now that everything is up ───────────────────────────────
trap - ERR INT TERM

# ── Cluster public routes (last, so a failed start never opens them) ──────────
# The Agencies MCP server and Savings agent deployed with helm/boa-agents are public only
# while a demo runs: on here, off in stop-demo.sh. public-routes.sh checks the current
# state first and changes nothing when the routes are already on. Never fatal: the local
# demo doesn't depend on the cluster.
section "Cluster public routes (Agencies MCP + Savings agent)"
PUBLIC_ROUTES_STATE="skipped (--no-public-routes)"
if $PUBLIC_ROUTES; then
    if routes_out=$("$SCRIPT_DIR/public-routes.sh" on 2>&1); then
        echo "$routes_out" | sed 's/^/     /'
        ok "Public routes on — stop-demo.sh switches them off"
        PUBLIC_ROUTES_STATE="on"
    else
        warn "Public routes not switched on (the local demo runs anyway):"
        echo "$routes_out" | sed 's/^/     /'
        PUBLIC_ROUTES_STATE="not switched on — see above"
    fi
else
    info "Skipped (--no-public-routes)"
fi

# ── Summary ───────────────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────────────────"
echo -e "${GREEN}${BOLD}Demo is running!${NC}"
echo ""
echo -e "  ${BOLD}Frontend${NC}             http://localhost:$PORT_FRONTEND"
echo -e "  ${BOLD}Server API${NC}           http://localhost:$PORT_SERVER"
echo -e "  ${BOLD}Transactions API${NC}     http://localhost:$PORT_API"
echo -e "  ${BOLD}Agent ($AGENT_ARG)${NC}           ws://localhost:$PORT_AGENT"
echo -e "  ${BOLD}Agencies MCP${NC}         sse://localhost:$PORT_MCP"
echo -e "  ${BOLD}Savings Goals agent${NC} http://localhost:$PORT_SAVINGS"
$TAX_ENABLED && echo -e "  ${BOLD}Tax agent (durable)${NC}  http://localhost:$PORT_TAX/tax-agent" || true
$TAX_ENABLED && echo -e "  ${BOLD}Ministry of Finance${NC}  http://localhost:$PORT_TAX/tax-agent/inbox" || true
$DIGEST_ENABLED && echo -e "  ${BOLD}Daily Digest agent${NC}   http://localhost:$PORT_DIGEST/digest-agent" || true
($TAX_ENABLED || $DIGEST_ENABLED) && echo -e "  ${BOLD}Temporal UI${NC}          http://localhost:8233" || true
echo -e "  ${BOLD}Token Flow${NC}           http://localhost:$PORT_SLIDES/token-flow.html"
echo -e "  ${BOLD}Inside our agents${NC}    http://localhost:$PORT_SLIDES/inside-our-agents.html  (needs an amctl session)"
echo -e "  ${BOLD}LLM${NC}                  $LLM_PROVIDER / $LLM_MODEL${LLM_VIA}"
echo -e "  ${BOLD}IDP environment${NC}      ${ENV_PROFILE:-existing}"
[[ "$AGENT" == "strands-agent" ]] && echo -e "  ${BOLD}AWS branding${NC}         enabled" || echo -e "  ${BOLD}AWS branding${NC}         disabled"
$USE_AMP && echo -e "  ${BOLD}AMP instrumentation${NC}  enabled" || true
echo -e "  ${BOLD}Demo version${NC}         $DEMO_VERSION"
echo -e "  ${BOLD}Cluster public routes${NC} $PUBLIC_ROUTES_STATE"
echo ""
echo -e "  Logs:"
echo -e "    ${BLUE}$LOG_DIR/transactions-api.log${NC}"
echo -e "    ${BLUE}$LOG_DIR/agent.log${NC}          ($AGENT_ARG)"
echo -e "    ${BLUE}$LOG_DIR/mcp.log${NC}"
echo -e "    ${BLUE}$LOG_DIR/savings.log${NC}"
$TAX_ENABLED && echo -e "    ${BLUE}$LOG_DIR/tax.log${NC}            (durable tax agent)" || true
$DIGEST_ENABLED && echo -e "    ${BLUE}$LOG_DIR/digest.log${NC}         (Daily Digest agent)" || true
grep -q '^temporal:' "$PID_FILE" && echo -e "    ${BLUE}$LOG_DIR/temporal.log${NC}" || true
echo -e "    ${BLUE}$LOG_DIR/server.log${NC}"
echo -e "    ${BLUE}$LOG_DIR/frontend.log${NC}"
echo -e "    ${BLUE}$LOG_DIR/presentation.log${NC}"
echo -e "  To stop: ${BLUE}./demo_scripts/stop-demo.sh${NC}"
echo ""
