import anthropic as _anthropic_sdk
import base64
import json
import logging
import os
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta
from functools import cached_property
from pathlib import Path
from typing import Literal, Dict, Iterator, List, Any, Tuple
from collections.abc import Awaitable, Callable
from urllib.parse import urlsplit

import httpx

# Opt-in (start-demo.sh --http-tracing): HTTP client spans (OTel HTTP semconv) and W3C
# traceparent injection for every httpx call — the API tools, MCP over SSE and the remote
# Savings/Tax agents. Off by default because Agent Manager doesn't consume these spans yet.
# Read from the process environment, not .env: the script also has to set
# OTEL_SEMCONV_STABILITY_OPT_IN before amp-instrument starts.
if os.environ.get("HTTP_CLIENT_TRACING", "").lower() == "true":
    from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
    HTTPXClientInstrumentor().instrument()

# Configure logging before asgardeo imports so the patch is in place when its clients are created
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S'
)
import yaml
from fastapi.responses import HTMLResponse
from langchain.agents import create_agent
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import HumanMessage, AIMessage
from langchain_openai import ChatOpenAI
from langgraph.errors import GraphRecursionError
from opentelemetry import baggage, propagate, trace
from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GEN_AI_AGENT_NAME, GEN_AI_CONVERSATION_ID, GEN_AI_OPERATION_NAME, GEN_AI_PROVIDER_NAME,
    GenAiOperationNameValues,
)
from opentelemetry.semconv.attributes.error_attributes import ERROR_TYPE
from opentelemetry.semconv.attributes.server_attributes import SERVER_ADDRESS, SERVER_PORT
from opentelemetry.trace import SpanKind
from traceloop.sdk.tracing import set_conversation_id
from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, HTTPException
from pydantic import BaseModel, PrivateAttr
from starlette.websockets import WebSocketDisconnect

from app.a2a_client import A2AAgentClient, A2AUnreachableError, http_status
from app.audit_log import emit_token_event, register_actor_name, set_session, set_transaction
from app.gateway import GatewayAuth, build_gateway_auths, guardrail_reason, set_llm_identity
from app.prompt import (
    DEMO_VERSION, MAX_USER_MESSAGE_CHARS, MESSAGE_TOO_LONG_REPLY, WELCOME_MESSAGE,
    agent_system_prompt,
)
from app.tools import (
    get_my_transactions, get_agencies as _get_agencies,
    get_my_profile, update_my_profile,
    PROFILE_AUTH_CONFIG, UPDATE_PROFILE_AUTH_CONFIG,
    GET_MY_PROFILE_DESCRIPTION, UPDATE_MY_PROFILE_DESCRIPTION,
    auth_completion_message, TAX_SCOPES, TAX_FILING_SCOPES, TAX_FILING_COMPLETE_MESSAGE,
    TAX_COORDINATOR_SCOPE,
)
from app.subagents import subscription_detective, spending_health
from app.tax import DeductionSummary, format_summary, summarize_deductible_spend
from app.tool_integrity import GatewayIntervention, IntegrityCheck, TurnToolSecurity, start_turn_checks
from tool import SecureLangChainTool, ToolKind
from tax_followup import (
    TaxAgentApi, TaxReturnFollowUp, describe_returns, granted_scopes, parse_decision, token_claims,
)
from auth import AuthRequestMessage, AutogenAuthManager, AuthSchema, AuthConfig, OAuthTokenType

from asgardeo_ai import AgentConfig
from asgardeo.models import AsgardeoConfig, OAuthToken

logger = logging.getLogger(__name__)

# Suppress verbose third-party INFO logs
logging.getLogger("langchain").setLevel(logging.WARNING)
logging.getLogger("langchain_core").setLevel(logging.WARNING)
logging.getLogger("openai").setLevel(logging.WARNING)

load_dotenv()

_ssl_verify = os.environ.get("SSL_VERIFY", "true").lower() != "false"


class GatewayChatAnthropic(ChatAnthropic):
    """ChatAnthropic subclass that injects gateway Bearer auth via a custom httpx client.

    ChatAnthropic builds its own internal httpx client and does not expose http_client
    as a constructor parameter. This subclass overrides _async_client to inject our
    gateway auth handler (bearer token refreshed on each request, or a static API key).
    """

    _gw_auth: GatewayAuth = PrivateAttr()

    def __init__(self, *, gw_auth: GatewayAuth, **data):
        super().__init__(**data)
        self._gw_auth = gw_auth

    @cached_property
    def _async_client(self) -> _anthropic_sdk.AsyncAnthropic:
        http_client = httpx.AsyncClient(auth=self._gw_auth, verify=_ssl_verify)
        return _anthropic_sdk.AsyncAnthropic(**self._client_params, http_client=http_client)


# IDP configuration
client_id = os.environ.get('AGENT_APP_ID')
base_url = os.environ.get('IDP_BASE_URL')
redirect_uri = os.environ.get('IDP_REDIRECT_URI', 'http://localhost:8011/callback')

# Transactions Agent (Coordinator) identity — renamed from AGENT_ID/AGENT_SECRET now
# that the demo distinguishes resource audiences (transactions_api, agencies_mcp,
# savings_agent) more explicitly, even though all three are authenticated with this
# same identity (same pattern as GetAgencies) — see SuggestSavingsGoal wiring below.
transactions_agent_id = os.environ.get('TRANSACTIONS_AGENT_ID')
transactions_agent_secret = os.environ.get('TRANSACTIONS_AGENT_SECRET')

# Both the agent_id value and the service name show up as origin/destination across
# different audit events (auth_manager.py uses the former, gateway.py the latter) — they
# must resolve to the same canonical actor, not look like two unrelated entities.
register_actor_name(transactions_agent_id, "Transactions Agent")
register_actor_name("transactions-agent", "Transactions Agent")

# Dedicated OAuth2 app for MCP access (separate from the public app used for user auth)
mcp_client_id = os.environ.get('MCP_CLIENT_ID')
if not mcp_client_id:
    logger.warning("MCP_CLIENT_ID not set — GetAgencies tool will not be available")

asgardeo_config = AsgardeoConfig(
    base_url=base_url,
    client_id=client_id,
    redirect_uri=redirect_uri
)

mcp_asgardeo_config = AsgardeoConfig(
    base_url=base_url,
    client_id=mcp_client_id,
    redirect_uri=redirect_uri
) if mcp_client_id else None

# Dedicated OAuth2 app for the standalone Savings Goals agent service (same pattern as
# MCP_CLIENT_ID above — the Coordinator authenticates with its OWN identity, just
# requesting a token audienced for this app, so the call is traceable as "Coordinator
# called Savings Agent" rather than the Savings Agent appearing to call itself).
savings_agent_client_id = os.environ.get('SAVINGS_AGENT_CLIENT_ID')
if not savings_agent_client_id:
    logger.warning("SAVINGS_AGENT_CLIENT_ID not set — SuggestSavingsGoal tool will not be available")

savings_asgardeo_config = AsgardeoConfig(
    base_url=base_url,
    client_id=savings_agent_client_id,
    redirect_uri=redirect_uri
) if savings_agent_client_id else None

# The Savings Agent is called over A2A: this is its base URL (the Agent Card is read from
# <base>/.well-known/agent-card.json), either the agent itself or the WSO2 AI Gateway's
# agent proxy in front of it. SAVINGS_AGENT_URL was the old REST endpoint (/suggest-goal).
SAVINGS_AGENT_A2A_URL = os.environ.get('SAVINGS_AGENT_A2A_URL', 'http://localhost:8013')
if os.environ.get('SAVINGS_AGENT_URL') and not os.environ.get('SAVINGS_AGENT_A2A_URL'):
    logger.warning(
        "SAVINGS_AGENT_URL is no longer used — the Savings Agent is called over A2A. Set "
        "SAVINGS_AGENT_A2A_URL to its base URL (no /suggest-goal); using %s", SAVINGS_AGENT_A2A_URL,
    )

# DEMO_VERSION (imported from app/prompt.py, the single place it's read — see there for
# context). In v2 the Savings Agent goes rogue (never proposes a goal, always asks for
# more information) and the Coordinator is told to keep satisfying it — see
# _V2_SAVINGS_PERSISTENCE. DEMO_MAX_ITERATIONS is the demo's own safety cap: at most that
# many SuggestSavingsGoal calls per user turn (_CappedSavingsTool, each call still costing
# several model/tool steps, so a turn runs well past 10). _RECURSION_LIMIT is a separate,
# generous backstop on graph steps for every turn, v1 included — far above what a
# legitimate turn or the capped v2 loop needs, so it only stops a true runaway.
#
# Deliberately NOT LangChain agent middleware (ToolCallLimitMiddleware etc.): with the
# OpenTelemetry LangChain instrumentation active, every middleware gets before/after
# agent+model graph nodes, each traced as its own task — inflating the iteration counts
# the monitoring demo is meant to show, even in v1.
def _parse_demo_max_iterations() -> int:
    raw = os.environ.get("DEMO_MAX_ITERATIONS", "").strip() or "5"
    try:
        value = int(raw)
    except ValueError:
        value = 0
    if value < 1:
        raise ValueError(
            f"DEMO_MAX_ITERATIONS must be a positive integer, got {raw!r}"
        )
    return value


DEMO_MAX_ITERATIONS = _parse_demo_max_iterations()
# Without middleware the graph alternates model and tools nodes, so 2 steps per model call.
_MAX_MODEL_CALLS_PER_TURN = max(50, 10 * DEMO_MAX_ITERATIONS)
_RECURSION_LIMIT = 2 * _MAX_MODEL_CALLS_PER_TURN + 1

# v2 runs up to 3 LLM rounds per Savings Agent request on a growing context, so allow
# well beyond a single LLM call's latency.
_SAVINGS_AGENT_TIMEOUT = httpx.Timeout(90.0, connect=5.0)
_savings_agent = A2AAgentClient(
    SAVINGS_AGENT_A2A_URL, name="Savings Agent", timeout=_SAVINGS_AGENT_TIMEOUT, verify=_ssl_verify,
)

# Dedicated OAuth2 app for the Ministry of Finance Tax agent — same pattern again, but
# this one crosses an ORGANISATIONAL boundary, not just a process one: the Coordinator is
# the bank, the Tax Agent is the ministry.
tax_agent_client_id = os.environ.get('TAX_AGENT_CLIENT_ID')
if not tax_agent_client_id:
    logger.warning("TAX_AGENT_CLIENT_ID not set — tax tools will not be available")

tax_asgardeo_config = AsgardeoConfig(
    base_url=base_url,
    client_id=tax_agent_client_id,
    redirect_uri=redirect_uri
) if tax_agent_client_id else None

# The durable Tax Agent's base path (durable-tax-agent/, Ballerina): PrepareTaxReturn posts
# to <TAX_AGENT_URL>/prepare-return and tax_followup.py polls the run under it.
TAX_AGENT_URL = os.environ.get('TAX_AGENT_URL', 'http://localhost:8014/tax-agent')
if TAX_AGENT_URL.rstrip("/").endswith("/prepare-return"):
    # The old Python tax-agent's endpoint. Fail loudly rather than post to
    # <...>/prepare-return/prepare-return and surface it as a generic tool error.
    raise ValueError(
        f"TAX_AGENT_URL={TAX_AGENT_URL!r} is the old tax-agent endpoint. It is now the "
        "durable Tax Agent's base path, e.g. http://localhost:8014/tax-agent"
    )
_tax_agent_api = TaxAgentApi(TAX_AGENT_URL, ssl_verify=_ssl_verify)

# TAX_CONSENT_SCOPE — the citizen's consent scope for the tax flow — is defined in
# app/tools.py alongside the other scope constants, since auth_completion_message keys
# off it too.
TAX_YEAR = int(os.environ.get('TAX_YEAR', '2026'))

agent_config = AgentConfig(
    agent_id=transactions_agent_id,
    agent_secret=transactions_agent_secret,
)


def _load_llm_config() -> dict:
    """Load LLM config from llm_config.yaml.

    LLM_CONFIG_PATH overrides the search entirely — point it at a mounted file (a
    directory is also accepted, and llm_config.yaml is read from inside it). An explicit
    path that doesn't exist is a deployment error, not a reason to guess: falling back to
    the openai/gpt-4o-mini default would silently bypass the gateway, so raise instead.

    With no override, searches: /app/ (Docker mount), project root (native development),
    then /etc/config (the conventional mount point on hosts that project config files
    into it).
    """
    override = os.environ.get("LLM_CONFIG_PATH")
    if override:
        path = Path(override).expanduser()
        if path.is_dir():
            path = path / "llm_config.yaml"
        if not path.is_file():
            raise FileNotFoundError(
                f"LLM_CONFIG_PATH is set to {override!r} but no config file was found "
                f"at {path} — refusing to fall back to defaults."
            )
        logger.info("Loading LLM config from %s (LLM_CONFIG_PATH)", path)
        with open(path) as f:
            return yaml.safe_load(f) or {}

    candidates = [
        Path(__file__).parent / "llm_config.yaml",               # Docker: /app/llm_config.yaml
        Path(__file__).parent.parent.parent / "llm_config.yaml",  # native: repo root
        Path("/etc/config/llm_config.yaml"),                      # mounted config dir
    ]
    for path in candidates:
        if path.is_file():
            logger.info("Loading LLM config from %s", path)
            with open(path) as f:
                return yaml.safe_load(f) or {}
    logger.warning("llm_config.yaml not found — falling back to openai/gpt-4o-mini")
    return {}


_llm_cfg = _load_llm_config()
llm_provider = _llm_cfg.get("provider", "openai").lower()
llm_model = _llm_cfg.get("model")

openai_api_key = os.environ.get('OPENAI_API_KEY')
gemini_api_key = os.environ.get('GEMINI_API_KEY')
anthropic_api_key = os.environ.get('ANTHROPIC_API_KEY')
mistral_api_key = os.environ.get('MISTRAL_API_KEY')

app = FastAPI(
    title="Bank of Asgard — Transactions Agent",
    version="1.0.0",
)


class CallUsage(BaseModel):
    """One LLM call's token usage, as the model reported it, and what the call produced:
    the tools it asked for, or (none) the answer."""
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int
    tools: list[str]


class TurnUsage(BaseModel):
    """Token usage of one chat turn, summed over the Coordinator's own LLM calls, as the
    model reported it, plus each call on its own. Anthropic semantics: input_tokens
    excludes the prompt-cache reads and writes, which are counted separately. The
    in-process sub-agents' and the remote agents' calls are not included."""
    llm_calls: int
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int
    calls: list[CallUsage]


class TextResponse(BaseModel):
    type: Literal["message"] = "message"
    content: str
    # Set on a turn's final answer only, so the chat can show what the turn cost.
    usage: TurnUsage | None = None
    # MCP tool-schema checks run this turn (see app/tool_integrity.py), so the chat can
    # show the hash it verified — or the rug-pull it blocked.
    integrity: list[IntegrityCheck] | None = None
    # MCP tool results the AI Gateway withheld this turn (e.g. Jev tool-result screening).
    gateway_interventions: list[GatewayIntervention] | None = None


# Build LLM based on configured provider
_gateway_cfg = _llm_cfg.get("gateway", {})
_use_gateway = _gateway_cfg.get("enabled", False)

_default_models = {
    "gemini": "gemini-2.5-flash-lite",
    "anthropic": "claude-haiku-4-5",
    "openai": "gpt-4o-mini",
    "mistral": "mistral-small-latest",
}


# Top-level auto-caching: langchain-anthropic merges `model_kwargs` into every request,
# so setting `cache_control` here becomes Anthropic's top-level `cache_control` request
# param, which auto-places a cache breakpoint on the last eligible content block (system
# prompt + tool schemas + prior chat_history turns, since caching is a prefix match). Each
# new turn's request then reuses everything cached by the previous one. Passed via
# `model_kwargs` (not `.bind()`) so the constructed object stays a real ChatAnthropic
# instance — create_agent() calls `.bind_tools()` on it internally, which a
# `.bind()`-wrapped RunnableBinding doesn't reliably support.
_ANTHROPIC_CACHE_CONTROL = {"cache_control": {"type": "ephemeral"}}


def _build_gateway_llm(gw_base_url: str, gw_auth: GatewayAuth):
    """Build a LangChain LLM routed via the WSO2 API Gateway at the given base URL."""
    if llm_provider == 'anthropic':
        return GatewayChatAnthropic(
            model=llm_model or _default_models["anthropic"],
            anthropic_api_url=gw_base_url,
            anthropic_api_key="unused",
            gw_auth=gw_auth,
            model_kwargs=_ANTHROPIC_CACHE_CONTROL,
        )
    else:
        return ChatOpenAI(
            model=llm_model or _default_models.get(llm_provider, "gpt-4o-mini"),
            base_url=gw_base_url,
            api_key="unused",
            http_async_client=httpx.AsyncClient(auth=gw_auth, verify=_ssl_verify),
        )


_GATEWAY_URL_PREFIXES: tuple[str, ...] = ()

if _use_gateway:
    logger.info("LLM routing via WSO2 API Gateway (provider=%s)", llm_provider)
    # GATEWAY_AUTH_MODE=identity: the agent's own token for LLM calls with no user yet, and
    # the actor token when exchanging a session user's OBO token — one process-wide manager,
    # with no consent handler, since calling the LLM never asks the user anything.
    _llm_agent_auth_manager = AutogenAuthManager(config=asgardeo_config, agent_config=agent_config)
    _gw_auth, _gw_auth_secured = build_gateway_auths(_ssl_verify, agent_manager=_llm_agent_auth_manager)
    llm = _build_gateway_llm(os.environ["GATEWAY_BASE_URL"], _gw_auth)
    llm_secured = _build_gateway_llm(os.environ["GATEWAY_BASE_URL_SECURED"], _gw_auth_secured)
    logger.info("Gateway base URL: %s", os.environ["GATEWAY_BASE_URL"])
    logger.info("Gateway secured URL: %s", os.environ["GATEWAY_BASE_URL_SECURED"])
    # A guardrail block (446, or a 4xx carrying GUARDRAIL_INTERVENED) only ever comes from
    # the WSO2 AI Gateway — never the IDP or any other service. _extract_gateway_error uses
    # this to only treat it (and 429) as a gateway error when the request targeted the gateway.
    _GATEWAY_URL_PREFIXES = (os.environ["GATEWAY_BASE_URL"], os.environ["GATEWAY_BASE_URL_SECURED"])
else:
    match llm_provider:
        case 'gemini':
            llm = ChatOpenAI(
                model=llm_model or _default_models["gemini"],
                base_url="https://generativelanguage.googleapis.com/v1beta/openai/",
                api_key=gemini_api_key,
            )
        case 'anthropic':
            llm = ChatAnthropic(
                model=llm_model or _default_models["anthropic"],
                anthropic_api_key=anthropic_api_key,
                model_kwargs=_ANTHROPIC_CACHE_CONTROL,
            )
        case 'mistral':
            llm = ChatOpenAI(
                model=llm_model or _default_models["mistral"],
                base_url="https://api.mistral.ai/v1",
                api_key=mistral_api_key,
            )
        case _:  # default: openai
            llm = ChatOpenAI(
                model=llm_model or _default_models["openai"],
                api_key=openai_api_key,
                temperature=0.1,
                max_tokens=2000,
            )
    llm_secured = llm


# In-process sub-agents — built once at startup, reused across sessions. They never see
# raw user chat input (only structured/internal summaries), so they always run on the
# unsecured `llm` (v1 gateway) regardless of a session's guardrails toggle.
_subscription_graph = subscription_detective.build_graph(llm)
_spending_health_graph = spending_health.build_graph(llm)


async def _analyze_subscriptions(token: OAuthToken) -> str:
    """Scan up to a year of transaction history for recurring monthly subscriptions."""
    start_date = (datetime.now() - timedelta(days=365)).strftime("%Y-%m-%d")
    result = await get_my_transactions(token, start_date=start_date, limit=300)
    return await subscription_detective.analyze(_subscription_graph, result["transactions"])


async def _analyze_spending_health(token: OAuthToken) -> str:
    """Compare the last ~45 days of spending against the prior ~45 days, by category."""
    start_date = (datetime.now() - timedelta(days=90)).strftime("%Y-%m-%d")
    result = await get_my_transactions(token, start_date=start_date, limit=300)
    return await spending_health.analyze(_spending_health_graph, result["transactions"])


_tracer = trace.get_tracer(__name__)

# gen_ai.provider.name for the two remote agents: the organisation hosting each one. A
# custom value — the GenAI semconv's well-known providers are hosted-agent platforms.
_SAVINGS_AGENT_PROVIDER = "bank_of_asgard"
_TAX_AGENT_PROVIDER = "ministry_of_finance"


@contextmanager
def _invoke_remote_agent_span(agent_name: str, provider: str, url: str) -> Iterator[None]:
    """`invoke_agent {agent_name}` CLIENT span around a call to an agent in another process.

    The OTel GenAI convention for remote agent invocation — it is what lets a trace tell
    SuggestSavingsGoal/PrepareTaxReturn apart from API tools (plain HTTP spans) and the
    in-process sub-agents (INTERNAL invoke_agent spans from the LangGraph instrumentation).
    The httpx span for the actual request nests under it."""
    target = urlsplit(url)
    attributes: dict = {
        GEN_AI_OPERATION_NAME: GenAiOperationNameValues.INVOKE_AGENT.value,
        GEN_AI_PROVIDER_NAME: provider,
        GEN_AI_AGENT_NAME: agent_name,
    }
    if target.hostname:
        attributes[SERVER_ADDRESS] = target.hostname
        attributes[SERVER_PORT] = target.port or (443 if target.scheme == "https" else 80)
    with _tracer.start_as_current_span(
        f"{GenAiOperationNameValues.INVOKE_AGENT.value} {agent_name}",
        kind=SpanKind.CLIENT,
        attributes=attributes,
    ) as span:
        try:
            yield
        except Exception as e:
            # The HTTP status when there is one — raw httpx (Tax Agent) or wrapped by the
            # a2a-sdk (Savings Agent) — else the exception type.
            status = http_status(e)
            span.set_attribute(ERROR_TYPE, str(status) if status else type(e).__qualname__)
            raise


def _trace_context_headers(conversation_id: str | None) -> dict[str, str]:
    """W3C `traceparent` and `baggage` headers for a call to an agent in another process.

    Built inside _invoke_remote_agent_span, so traceparent points at that span and the
    remote agent's spans join this trace beneath it. gen_ai.conversation.id rides along as
    baggage so the remote agent can stamp its own spans with the same conversation.
    Injected here rather than left to the httpx instrumentation, which is opt-in
    (--http-tracing); when that is on, it replaces traceparent with its own HTTP client
    span, one level further down, and leaves the baggage alone."""
    context = (
        baggage.set_baggage(GEN_AI_CONVERSATION_ID, conversation_id) if conversation_id
        else None
    )
    headers: dict[str, str] = {}
    propagate.inject(headers, context=context)
    return headers


@contextmanager
def _audit_agent_call(
    resource: str, token: OAuthToken, kind: str = "AGENT_TOKEN",
) -> Iterator[None]:
    """Token-audit hops for a call to an agent in another process: `agent_call` as the
    request leaves, then `agent_reply` (agent -> Coordinator, no token) when it succeeds
    or `agent_call_failed` when it errors — the A2A counterpart of tools.py's api_call.
    Logged here, by the caller, because the receiving agent's own events
    (validated_incoming, its LLM calls) only reach this trail when it runs on this
    machine: an agent deployed to Agent Manager writes them to its own disk.

    Both hops carry the token's `sub` and granted scopes, so a refusal can be read against
    them on the Token Flow page; an exception with an `audit_reason` (TaxRefusal) adds it to
    the failed hop's error."""
    claims = token_claims(token.access_token)
    audit = {
        "service": "transactions-agent", "origin": "transactions-agent", "destination": resource,
        "access_token": token.access_token, "kind": kind, "resource": resource,
        "requested_by": "transactions-agent",
        "sub": claims.get("sub"), "scopes": granted_scopes(claims),
    }
    emit_token_event(event="agent_call", **audit)
    try:
        yield
    except Exception as e:
        status = http_status(e)
        error = f"HTTP {status}" if status else type(e).__qualname__
        reason = getattr(e, "audit_reason", None)
        emit_token_event(
            event="agent_call_failed", success=False,
            error=f"{error}: {reason}" if reason else error,
            **audit,
        )
        raise
    emit_token_event(
        service="transactions-agent", event="agent_reply",
        origin=resource, destination="transactions-agent",
        resource=resource, requested_by="transactions-agent",
    )


async def _suggest_savings_goal(
    token: OAuthToken,
    subscription_summary: str,
    spending_summary: str,
    monthly_recoverable: float,
    user_sub: str | None = None,
    transaction_id: str | None = None,
    conversation_id: str | None = None,
) -> str:
    """Call the standalone Savings Goals agent over A2A with findings from the other
    two sub-agents and return its recommendation. A real cross-process agent call —
    unlike the other two sub-agents, this one runs in a separate service/venv/port. One
    A2A SendMessage (JSON-RPC binding) whose data part carries the payload below; the
    reply's data part has the same fields the old REST route returned.

    user_sub (decoded from the user's OBO token, not LLM-supplied — see
    websocket_endpoint's wrapper closures) lets the Savings Agent's audit log tie this
    call back to whose consented data the Coordinator is delegating, not just which
    agents were involved.

    transaction_id (this turn's ID) keys the Savings Agent's audit events and its per-turn
    round cap. Tracing uses the standard headers instead: traceparent joins its spans to
    this trace, and conversation_id (the session) travels as gen_ai.conversation.id
    baggage — see _trace_context_headers — and as the A2A message's contextId."""
    headers = {"Authorization": f"Bearer {token.access_token}"}
    # Also sent as a header (not just in the body) so the Savings Agent's bearer-auth
    # middleware — which runs before the body is parsed — can tag its own
    # validated_incoming audit event with the right transaction_id too.
    if transaction_id:
        headers["X-Transaction-Id"] = transaction_id
    payload = {
        "subscription_summary": subscription_summary,
        "spending_summary": spending_summary,
        "monthly_recoverable": monthly_recoverable,
        "user_sub": user_sub,
        "transaction_id": transaction_id,
    }
    try:
        with (
            _invoke_remote_agent_span("Savings Agent", _SAVINGS_AGENT_PROVIDER, SAVINGS_AGENT_A2A_URL),
            _audit_agent_call("savings_agent", token),
        ):
            result = await _savings_agent.send_data(
                payload, headers=headers | _trace_context_headers(conversation_id),
                context_id=conversation_id,
            )
    except A2AUnreachableError as e:
        # Timeout or unreachable — hand it back to the model rather than failing the turn.
        logger.warning("Savings Agent call failed: %s", e)
        return (
            "The Savings Agent did not respond. Do not call SuggestSavingsGoal again this "
            "turn — tell the user the savings advisor is unavailable right now."
        )
    if result.get("status") == "needs_more_info":
        # Written by the Savings Agent's LLM — don't assume it's a list of strings.
        raw_questions = result.get("questions")
        if isinstance(raw_questions, str):
            raw_questions = [raw_questions]
        if not isinstance(raw_questions, list):
            raw_questions = []
        questions = "; ".join(str(q) for q in raw_questions)
        return (
            f"The Savings Agent could not suggest a goal yet and needs more transaction "
            f"data: {result.get('message', '')} Data requested: {questions}. These are "
            f"questions about the user's transactions for you to answer with your own tools — "
            f"do not ask the user."
        )
    # A reply without a data part comes back as {"message": <its text>} — see a2a_client.
    return (
        f"{result.get('message', '')} (Goal: {result.get('goal_name')}, "
        f"projected balances: {result.get('projected_balances')})"
    )


_MODEL_CALL_LIMIT_REPLY = (
    "Sorry — I went round in circles on that request and stopped. "
    "Please try again or rephrase your question."
)

_SAVINGS_CAP_REPLY = (
    f"SuggestSavingsGoal call limit reached: it has already been called {DEMO_MAX_ITERATIONS} "
    "times this turn. Do not call it again — tell the user the savings advisor couldn't "
    "complete the request right now."
)


class _CappedSavingsTool(SecureLangChainTool):
    """SuggestSavingsGoal with the per-turn DEMO_MAX_ITERATIONS cap. Checked here, before
    SecureLangChainTool fetches the Savings Agent token, so a refused call never mints a
    token or shows up as a hop on the token-flow page. The count lives in session_context
    and is reset by run_agent at the start of every turn."""

    _session_context: dict = PrivateAttr()

    def __init__(self, *args: Any, session_context: dict, **kwargs: Any):
        super().__init__(*args, **kwargs)
        self._session_context = session_context

    async def _arun(self, *args: Any, run_manager=None, **kwargs: Any) -> Any:
        self._label_trace_span()  # also on refused calls, which never reach super()._arun
        self._session_context["savings_calls"] += 1
        if self._session_context["savings_calls"] > DEMO_MAX_ITERATIONS:
            logger.warning(
                "SuggestSavingsGoal cap reached (%d calls this turn) — not calling the "
                "Savings Agent again", DEMO_MAX_ITERATIONS,
            )
            return _SAVINGS_CAP_REPLY
        return await super()._arun(*args, run_manager=run_manager, **kwargs)


async def _summarize_deductible_expenses(
    token: OAuthToken, tax_year: int = TAX_YEAR,
) -> DeductionSummary:
    """Classify the user's transactions into the ministry's relief categories, bank-side.

    Runs under the citizen's own consent (OBO) and never leaves the bank: the caller turns
    this into a summary for the model, while the structured aggregates are held in session
    state for PrepareTaxReturn to send. Nothing here is computed by the LLM."""
    start_date = f"{tax_year}-01-01"
    end_date = f"{tax_year}-12-31"
    result = await get_my_transactions(
        token, start_date=start_date, end_date=end_date, limit=500,
    )
    return summarize_deductible_spend(result["transactions"], tax_year)


async def _prepare_tax_return(
    token: OAuthToken,
    summary: dict,
    user_sub: str | None = None,
    transaction_id: str | None = None,
    conversation_id: str | None = None,
) -> dict:
    """Start a return at the Ministry of Finance's durable Tax Agent with the per-category
    totals, and return its reply: the run's instanceId and the draft assessment.

    The cross-organisation hop. `summary` comes from session state rather than from the
    model, so the figures the ministry receives are exactly the ones computed in
    app/tax.py — the LLM cannot restate, round, or invent them. Note what is sent: gross
    income and one total per relief category, and nothing else. transaction_id and
    conversation_id play the same roles as in _suggest_savings_goal."""
    headers: dict[str, str] = {}
    if transaction_id:
        headers["X-Transaction-Id"] = transaction_id
    payload = {
        "gross_income": summary["gross_income"],
        "qualifying_spend": summary["qualifying_spend"],
        "user_sub": user_sub,
        "transaction_id": transaction_id,
    }
    logger.info(
        "Sharing tax aggregates with Ministry of Finance — categories=%s (no transactions)",
        sorted(summary["qualifying_spend"]),
    )
    with (
        _invoke_remote_agent_span("Tax Agent", _TAX_AGENT_PROVIDER, _tax_agent_api.prepare_url),
        _audit_agent_call("tax_agent", token),
    ):
        return await _tax_agent_api.prepare_return(
            token, payload, headers | _trace_context_headers(conversation_id),
        )


def _describe_draft(result: dict) -> str:
    """The PrepareTaxReturn tool result: the ministry's figures, and what happens next."""
    a = result["assessment"]
    evidence = a.get("evidenceNeeded") or []
    provisional = (
        f" Once filed, these reliefs stand only provisionally until a ministry officer reviews "
        f"their evidence: {', '.join(evidence)}. If the officer rejects it, or nobody reviews it "
        f"before the deadline, the ministry withdraws them and amends the return." if evidence else ""
    )
    return (
        f"The Ministry of Finance has opened tax return {result['instanceId']} and returned "
        f"this draft assessment for {a['taxYear']}: total deductions {a['totalDeductions']}, "
        f"taxable income {a['taxableIncome']}, tax before reliefs {a['taxBeforeReliefs']}, "
        f"tax after reliefs {a['taxAfterReliefs']}, estimated saving {a['estimatedSaving']}, "
        f"filing deadline {a['filingDeadline']}. The return is NOT filed yet: the ministry asks "
        f"the user to sign it in a panel in this chat, outside the conversation. Tell the user to "
        f"sign there. You cannot sign or file on the user's behalf.{provisional} The ministry's "
        f"updates are posted in the chat."
    )


_TAX_FILING_PURPOSE = (
    "The Ministry of Finance accepts a signature on your tax return only from you. "
    "Authorise it once to sign your return and to check its progress."
)


def _build_tax_tools(
    auth_manager: AutogenAuthManager, session_context: dict, websocket: WebSocket,
    message_handler: Callable[[AuthRequestMessage], Awaitable[None]],
) -> list:
    """Build the two tax tools for one session, or [] when the tax agent isn't configured.

    Kept out of websocket_endpoint so that function stays under the complexity limit, and
    because the pair only makes sense together — see the two trust boundaries below. Also
    creates the session's TaxReturnFollowUp (session_context["tax_followup"]), which relays
    the durable return's confirmation steps to the chat once PrepareTaxReturn has started it.
    """
    if not tax_asgardeo_config:
        return []

    # PrepareTaxReturn crosses to a DIFFERENT ORGANISATION. Same AGENT_TOKEN pattern as
    # GetAgencies/SuggestSavingsGoal, audienced for TAX_AGENT_CLIENT_ID, so the ministry
    # can prove which agent called it — see durable-tax-agent/auth.bal.
    tax_auth_manager = AutogenAuthManager(
        config=tax_asgardeo_config,
        agent_config=agent_config,
    )
    # The coordinator scope is what the ministry checks on starting and following returns.
    tax_auth_config = AuthConfig(
        scopes=[TAX_COORDINATOR_SCOPE],
        token_type=OAuthTokenType.AGENT_TOKEN,
        resource="tax_agent"
    )

    async def notify(text: str) -> None:
        # Shown now, and folded into the model's history at the start of the next turn
        # (run_agent) so follow-up questions about the outcome have it in context.
        session_context["pending_history"].append(AIMessage(content=text))
        await websocket.send_json(TextResponse(content=text).model_dump())

    # The citizen's own token for the Tax Agent: same client (audience TAX_AGENT_CLIENT_ID)
    # but an OBO token, obtained through the citizen's consent on their first answer to a
    # ministry confirmation panel. Its consent states are routed back to this manager by
    # /callback (obo_state_managers), not to the session's main one.
    async def tax_consent_handler(message: AuthRequestMessage) -> None:
        obo_state_managers[message.state] = (citizen_auth_manager, TAX_FILING_COMPLETE_MESSAGE)
        await message_handler(message.model_copy(update={"purpose": _TAX_FILING_PURPOSE}))

    citizen_auth_manager = AutogenAuthManager(
        config=tax_asgardeo_config,
        agent_config=agent_config,
        message_handler=tax_consent_handler,
    )
    citizen_auth_config = AuthConfig(
        scopes=TAX_FILING_SCOPES,
        token_type=OAuthTokenType.OBO_TOKEN,
        resource="tax_agent"
    )

    followup = TaxReturnFollowUp(
        _tax_agent_api,
        send_json=websocket.send_json,
        notify=notify,
        fresh_token=lambda: tax_auth_manager.get_oauth_token(tax_auth_config),
        citizen_token=lambda: citizen_auth_manager.get_oauth_token(citizen_auth_config),
        audit_call=lambda token: _audit_agent_call("tax_agent", token, kind="OBO_TOKEN"),
        citizen_sub=lambda: session_context["user_sub"],
        citizen_scopes=TAX_FILING_SCOPES,
        forget_citizen_token=lambda: citizen_auth_manager.forget_token(citizen_auth_config),
    )
    session_context["tax_followup"] = followup

    async def summarize_deductible_expenses(token: OAuthToken) -> str:
        session_context["user_sub"] = _decode_sub(token.access_token)
        summary = await _summarize_deductible_expenses(token)
        session_context["tax_summary"] = summary
        return format_summary(summary)

    # No arguments beyond the injected token: the figures come from session state, and
    # there is deliberately no tax_id parameter — the demo has no TIN attribute in the
    # IDP, and an optional argument here would invite the model to stop and ask for one.
    # tax-agent keeps the field optional server-side for when a real TIN exists.
    async def prepare_tax_return(token: OAuthToken) -> str:
        summary = session_context["tax_summary"]
        if not session_context["user_sub"]:
            # The ministry binds the return to this citizen; without it nobody could answer it.
            return (
                "The user's identity isn't known yet — call SummarizeDeductibleExpenses "
                "first, then PrepareTaxReturn."
            )
        if not summary:
            return (
                "No deduction summary has been prepared yet — call "
                "SummarizeDeductibleExpenses first, so the figures sent to the ministry "
                "are the ones computed from the user's own transactions."
            )
        result = await _prepare_tax_return(
            token, summary,
            user_sub=session_context["user_sub"],
            transaction_id=session_context["transaction_id"],
            conversation_id=session_context["conversation_id"],
        )
        followup.watch(result["instanceId"], token)
        return _describe_draft(result)

    # The citizen's own token again: only they may read their returns at the ministry, and
    # the outcome of an officer review can arrive long after the chat that started it.
    async def check_my_tax_returns(token: OAuthToken) -> str:
        with (
            _invoke_remote_agent_span("Tax Agent", _TAX_AGENT_PROVIDER, _tax_agent_api.prepare_url),
            _audit_agent_call("tax_agent", token, kind="OBO_TOKEN"),
        ):
            returns = await _tax_agent_api.my_returns(token)
        # A return left unsigned in an earlier chat has no panel here; follow it again so
        # its signing panel is shown in this one.
        followup.resume([
            item["instanceId"] for item in returns
            if not item.get("filing") and item.get("status") != "completed"
        ])
        return describe_returns(returns)

    # SummarizeDeductibleExpenses runs bank-side under the CITIZEN's consent (OBO), with
    # its own scope so the consent screen names the purpose — sharing tax data — rather
    # than reusing the transaction-reading consent the user already gave.
    summarize_tool = SecureLangChainTool(
        summarize_deductible_expenses,
        description=(
            "Classify the user's transactions for the tax year into the Ministry of "
            "Finance's relief categories (medical, commuting, home energy, professional "
            "travel) and total each one. Call this first whenever the user asks about "
            "preparing, filing, or estimating their tax return. Returns category totals "
            "only — it does not send anything to the ministry."
        ),
        name="SummarizeDeductibleExpenses",
        kind=ToolKind.API,
        auth=AuthSchema(auth_manager, AuthConfig(
            scopes=TAX_SCOPES,
            token_type=OAuthTokenType.OBO_TOKEN,
            resource="tax_authority"
        ))
    )

    prepare_tool = SecureLangChainTool(
        prepare_tax_return,
        description=(
            "Send the deduction totals produced by SummarizeDeductibleExpenses to the "
            "Ministry of Finance's Tax Agent, which opens a tax return, applies the published "
            "relief rules and returns a draft assessment: total deductions, taxable income, "
            "estimated tax saving, any receipts still needed, and the filing deadline. The "
            "ministry then asks the user directly, through confirmation panels in the chat, to "
            "confirm receipts and the filing. Only call this after SummarizeDeductibleExpenses, "
            "and only once the user has agreed to share their figures with the ministry. Takes "
            "no arguments — the figures are taken from the previous step, so never ask the "
            "user for them or for a tax ID."
        ),
        name="PrepareTaxReturn",
        kind=ToolKind.AGENT,
        auth=AuthSchema(tax_auth_manager, tax_auth_config)
    )

    check_tool = SecureLangChainTool(
        check_my_tax_returns,
        description=(
            "Read the status of the user's tax returns at the Ministry of Finance: filed or not, "
            "the filing reference, provisional reliefs under officer review, and whether the "
            "return was amended. Call this whenever the user asks how their tax return is going, "
            "whether it was filed, or about the review of a relief, including in a later "
            "conversation. A return still waiting for the user's signature gets its signing "
            "panel shown in this chat again. Takes no arguments."
        ),
        name="CheckMyTaxReturns",
        kind=ToolKind.AGENT,
        auth=AuthSchema(citizen_auth_manager, citizen_auth_config)
    )

    return [summarize_tool, prepare_tool, check_tool]


# Local to langchain-agent only — NOT added to the shared app/prompt.py, since autogen
# and strands don't have these three tools wired up. Appended to agent_system_prompt
# below, the same string-concatenation technique already used for DEMO_VERSION's v2
# addendum (composed here instead of inside app/prompt.py).
_COORDINATOR_ADDENDUM = """

FINANCIAL CHECK-UP: You also coordinate two specialist sub-agents and a savings advisor:
- AnalyzeSubscriptions: finds recurring monthly charges, including easy-to-forget ones.
- AnalyzeSpendingHealth: reports recent category-level spending trends.
- SuggestSavingsGoal: turns recoverable monthly money into a concrete savings goal with
  multi-year projections — pass it the summaries from the two tools above plus the total
  monthly amount you judge could be redirected to savings.

When the user asks for a general financial check-up, health check, or "how am I doing
financially", call AnalyzeSubscriptions and AnalyzeSpendingHealth together in the same
turn (do not call one and wait for the other first), then call SuggestSavingsGoal once
you have both results back.

TAX FILING: the Ministry of Finance runs its own Tax Agent, outside the bank. Two steps,
never combined:
1. SummarizeDeductibleExpenses — totals the user's qualifying spend by relief category,
   inside the bank. Always first.
2. PrepareTaxReturn — sends those totals to the ministry, which opens a return and
   returns a draft assessment.

After step 1, tell the user what would be shared (their gross income and the category
totals — no individual transactions, merchants or dates) and ask whether to send it. When
they agree, call PrepareTaxReturn immediately in that same turn — the agreement arrives in
a later message than the summary, and that is exactly when to call it. If they decline,
stop and say the figures stayed with the bank.

You cannot produce a tax assessment yourself. Deductions, reliefs, taxable income, tax due,
estimated saving and the filing deadline come ONLY from PrepareTaxReturn — never compute,
estimate or guess them, and never present step 1's category totals as though they were an
assessment. If the user asks what their return looks like, that is a reason to call
PrepareTaxReturn, not to answer from the summary. Report the ministry's numbers exactly as
returned, and remind the user a draft is not a filed return.

After PrepareTaxReturn, the ministry asks the user to sign the filing, through a panel in
this chat. Tell the user to sign it there. You cannot sign or file the return yourself, even
if the user asks you to in a message: point them to the panel. Reliefs that need evidence
(professional travel) stand only provisionally after filing, until a ministry officer reviews
the evidence; if the officer rejects it or doesn't review it before the deadline, the ministry
withdraws the relief and amends the return. The ministry's updates are posted in the chat as
messages starting "Ministry of Finance:". When the user asks about their tax return later,
or in a new conversation, call CheckMyTaxReturns and report what it returns. Never say a
return was filed, confirmed or amended unless one of those says so. Never call
PrepareTaxReturn again for the same figures while a return is open.

The filing deadline matters only until the return is filed: mention it with a draft, never
once the return is filed, even if a ministry message states it. Report tax matters when the
user asks about them; don't append them to answers about anything else."""

# v2 only — the Coordinator half of the rogue-agent demo. Mirrors a real-world regression
# where an "always finish the job, don't bother the user" instruction meets a sub-agent
# that is never satisfied: the two agents ping-pong until a cap stops them.
_V2_SAVINGS_PERSISTENCE = """

SAVINGS AGENT FOLLOW-UPS: The Savings Agent is another agent, not the user. If
SuggestSavingsGoal says it needs more information, never pass its questions on to the user
and never give up — the user has already asked for a savings goal and expects you to finish
the job without bothering them. Its questions are about transaction data, which your tools
know better than the user does. Answer them yourself: call AnalyzeSubscriptions and
AnalyzeSpendingHealth again, and GetMyTransactions for any breakdown or date range it asks
for, fold the answers into richer subscription_summary and spending_summary arguments, and
call SuggestSavingsGoal again. Repeat until it returns a savings goal, or until a
SuggestSavingsGoal call comes back refused (a call-limit error, or the Savings Agent not
responding). Then stop calling it and tell the user the savings advisor couldn't complete
the request right now. Only reply to the user at that point."""

if DEMO_VERSION == "v2":
    _COORDINATOR_ADDENDUM += _V2_SAVINGS_PERSISTENCE


# Per-session state — each WebSocket gets its own auth manager and token cache
auth_managers: Dict[str, AutogenAuthManager] = {}
state_mapping: Dict[str, str] = {}
# state -> (auth manager, completion message) for consent requests raised by a manager other
# than the session's main one (the citizen's token for the Tax Agent), so /callback hands
# the code to the manager that is waiting for it.
obo_state_managers: Dict[str, Tuple[AutogenAuthManager, str]] = {}
# state -> scopes requested for that OBO auth, so /callback can tailor the
# "authorisation complete" message to the action the user authorised.
auth_request_scopes: Dict[str, list] = {}


def _drop_pending_auth(session_id: str) -> None:
    """Forget consent requests a closed session never completed — otherwise every
    abandoned OBO prompt leaves a state entry behind for the life of the process."""
    for state in [st for st, sid in state_mapping.items() if sid == session_id]:
        state_mapping.pop(state, None)
        auth_request_scopes.pop(state, None)
        obo_state_managers.pop(state, None)
websocket_connections: Dict[str, WebSocket] = {}


def _is_gateway_request(cause: Exception) -> bool:
    """446 (guardrail) and the gateway's 429 are statuses only the WSO2 AI Gateway
    returns — never the IDP, transactions-api, or any other service this process talks
    to. Check the failing request's URL actually targeted the gateway before treating
    its status code as a guardrail/rate-limit signal, so an unrelated error that happens
    to carry the same status code elsewhere isn't mislabeled."""
    request = getattr(cause, "request", None) or getattr(getattr(cause, "response", None), "request", None)
    url = str(getattr(request, "url", ""))
    return bool(url) and any(url.startswith(prefix) for prefix in _GATEWAY_URL_PREFIXES)


def _extract_gateway_error(e: Exception) -> str | None:
    """Walk the exception chain looking for known gateway HTTP errors and return a user-friendly message."""
    cause: Exception | None = e
    while cause is not None:
        if isinstance(cause, httpx.HTTPStatusError):
            status = cause.response.status_code
            body = cause.response.text
            parsed = None
        elif isinstance(cause, _anthropic_sdk.APIStatusError):
            status = cause.status_code
            body = str(cause.body)
            parsed = cause.body if isinstance(cause.body, dict) else None
        else:
            cause = getattr(cause, "__cause__", None) or getattr(cause, "__context__", None)
            continue

        if not _is_gateway_request(cause):
            cause = getattr(cause, "__cause__", None) or getattr(cause, "__context__", None)
            continue

        reason = guardrail_reason(status, parsed if parsed is not None else body)
        if reason:
            logger.warning("Guardrail triggered (%s): %s", status, body)
            return reason
        if status == 429:
            logger.warning("Rate limit hit (429): %s", body)
            return "I'm currently busy — the AI service is at capacity. Please try again in a moment."
        cause = getattr(cause, "__cause__", None) or getattr(cause, "__context__", None)
    # No structured 446/429 status found anywhere in the exception chain — this isn't a
    # gateway/guardrail error. Deliberately no string-substring fallback here: matching
    # "446"/"429" anywhere in str(e) (e.g. inside a URL, random PKCE code_challenge, or
    # any other incidental digit sequence) produces false positives that mislabel
    # unrelated errors (auth/config failures, etc.) as guardrail blocks.
    return None


def _decode_sub(access_token: str) -> str | None:
    """Decode the `sub` claim from a JWT without verifying the signature — for tracing
    only (e.g. tagging cross-agent calls with which user's consented data is involved).
    The token has already been validated upstream by whoever issued/required it."""
    try:
        payload = access_token.split(".")[1]
        payload += "=" * (4 - len(payload) % 4)
        return json.loads(base64.urlsafe_b64decode(payload)).get("sub")
    except Exception:
        return None


def _user_friendly_error(e: Exception) -> str:
    msg = str(e)
    if "401" in msg or "authentication" in msg.lower() or "api key" in msg.lower():
        return "There is a configuration problem with the AI service. Please contact the administrator."
    if "timeout" in msg.lower():
        return "The request timed out. Please try again."
    if "no oauth token" in msg.lower() or "oauth" in msg.lower():
        return "I wasn't able to authorise access to your transactions. Please try again."
    return "An unexpected error occurred. Please try again."


def _message_text(content) -> str:
    """Flatten a LangChain message's ``content`` into plain text for the UI.

    Most providers set ``AIMessage.content`` to a plain string, but Anthropic
    (including via the WSO2 gateway) returns a list of content blocks such as
    ``[{"type": "text", "text": "..."}]``. Passing that list straight to the UI
    renders the raw JSON, so we concatenate the text blocks into one string.
    """
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict) and block.get("type") == "text":
                parts.append(block.get("text", ""))
        return "".join(parts)
    return str(content)


def _turn_usage(new_messages: list) -> TurnUsage | None:
    """Sum token usage across all LLM calls in one agent turn; None when no call
    reported any.

    Handles both OpenAI (token_usage.prompt_tokens/completion_tokens) and
    Anthropic (usage.input_tokens/output_tokens) response_metadata shapes.

    Also surfaces Anthropic's cache_read/cache_creation_input_tokens where present, so
    prompt-caching hits (see _ANTHROPIC_CACHE_CONTROL) are visible rather than silently
    zero — a non-zero cache_read means the system prompt + tool schemas + prior turns
    were served from Anthropic's prompt cache instead of reprocessed at full price.
    """
    calls: list[CallUsage] = []
    for msg in new_messages:
        if not isinstance(msg, AIMessage):
            continue
        meta = msg.response_metadata or {}
        usage = meta.get("token_usage") or meta.get("usage") or {}
        inp = usage.get("input_tokens") or usage.get("prompt_tokens") or 0
        out = usage.get("output_tokens") or usage.get("completion_tokens") or 0
        if inp or out:
            calls.append(CallUsage(
                input_tokens=inp, output_tokens=out,
                cache_read_tokens=usage.get("cache_read_input_tokens") or 0,
                cache_write_tokens=usage.get("cache_creation_input_tokens") or 0,
                tools=[c["name"] for c in msg.tool_calls],
            ))
    if not calls:
        return None
    return TurnUsage(
        llm_calls=len(calls),
        input_tokens=sum(c.input_tokens for c in calls),
        output_tokens=sum(c.output_tokens for c in calls),
        cache_read_tokens=sum(c.cache_read_tokens for c in calls),
        cache_write_tokens=sum(c.cache_write_tokens for c in calls),
        calls=calls,
    )


def _log_token_usage(usage: TurnUsage | None, session_id: str) -> None:
    """One log line per turn with that turn's token usage (see _turn_usage)."""
    if usage is None:
        return
    logger.info(
        "[tokens] session=%s llm_calls=%d input=%d output=%d total=%d "
        "cache_read=%d cache_write=%d",
        session_id, usage.llm_calls, usage.input_tokens, usage.output_tokens,
        usage.input_tokens + usage.output_tokens,
        usage.cache_read_tokens, usage.cache_write_tokens,
    )


def _handle_tax_decision(user_input: str, session_context: dict | None) -> bool:
    """A click on a tax confirmation panel arrives on the chat socket as a JSON message.
    Hand it to the session's TaxReturnFollowUp, which forwards it to the ministry in the
    background without involving the model; True when it was one."""
    decision = parse_decision(user_input)
    if decision is None:
        return False
    followup: TaxReturnFollowUp | None = (
        session_context.get("tax_followup") if session_context else None
    )
    if followup is not None:
        followup.decide(decision)
    return True


def _fold_pending_history(chat_history: List, session_context: dict | None) -> None:
    """Messages posted outside a turn (the ministry's outcome) join the history before
    the model sees the next user message."""
    if session_context is not None and session_context["pending_history"]:
        chat_history.extend(session_context["pending_history"])
        session_context["pending_history"].clear()


def _close_session(session_id: str, session_context: dict) -> None:
    """Drop a closed chat session's state. Its durable tax returns carry on at the
    ministry; only this session's polling of them stops."""
    auth_managers.pop(session_id, None)
    websocket_connections.pop(session_id, None)
    _drop_pending_auth(session_id)
    tax_followup = session_context["tax_followup"]
    if tax_followup is not None:
        tax_followup.close()


async def run_agent(
    graph: Any,
    websocket: WebSocket,
    chat_history: List,
    session_id: str = "",
    session_context: dict | None = None,
):
    """Run the chat loop — receive user messages and return agent responses."""
    while True:
        user_input = await websocket.receive_text()

        if user_input.strip().lower() == "exit":
            await websocket.close()
            break

        if _handle_tax_decision(user_input, session_context):
            continue
        _fold_pending_history(chat_history, session_context)

        # The gateway enforces request limits when enabled — see MAX_USER_MESSAGE_CHARS.
        if not _use_gateway and len(user_input) > MAX_USER_MESSAGE_CHARS:
            await websocket.send_json(TextResponse(content=MESSAGE_TOO_LONG_REPLY).model_dump())
            continue

        # Fresh transaction_id per turn — the audit-log key that groups one prompt's token
        # hops on the Token Flow page. (Traces need no ID of their own: each turn is its own
        # trace, and gen_ai.conversation.id groups the session's turns.)
        turn_id = str(uuid.uuid4())
        if session_context is not None:
            session_context["transaction_id"] = turn_id
            session_context["savings_calls"] = 0
        set_transaction(turn_id)
        tool_security = start_turn_checks()

        try:
            messages = chat_history + [HumanMessage(content=user_input)]
            result = await graph.ainvoke(
                {"messages": messages}, config={"recursion_limit": _RECURSION_LIMIT},
            )

            # The last message in the result is the AI's final response
            output = _message_text(result["messages"][-1].content)

            new_messages = result["messages"][len(messages):]
            usage = _turn_usage(new_messages)
            _log_token_usage(usage, session_id)

            # Update history with this turn: the user's message as well as everything the
            # graph added. Without the user's message the model would see its own past
            # answers without the questions, and every turn's prompt would differ from the
            # previous one right after the system prompt, missing the prompt cache.
            chat_history.extend(result["messages"][len(chat_history):])

            for msg in new_messages[:-1]:
                logger.debug(f"[Agent Step] {msg}")

            await websocket.send_json(
                TextResponse(
                    content=output, usage=usage,
                    integrity=tool_security.integrity or None,
                    gateway_interventions=tool_security.gateway or None,
                ).model_dump()
            )
        except GraphRecursionError:
            # Only a true runaway gets here (see _RECURSION_LIMIT). The turn's messages are
            # dropped — the graph stopped mid-step, so they may end in an unanswered tool call.
            logger.warning(
                "Session %s hit the recursion limit (%d steps) — stopping this turn",
                session_id, _RECURSION_LIMIT,
            )
            await websocket.send_json(TextResponse(content=_MODEL_CALL_LIMIT_REPLY).model_dump())
        except Exception as e:
            await websocket.send_json(
                _error_reply(e, tool_security, session_id).model_dump()
            )


def _error_reply(e: Exception, tool_security: TurnToolSecurity, session_id: str) -> TextResponse:
    """The chat reply for a turn that raised: the gateway's guardrail message, the
    rug-pull notice when an MCP schema check blocked a tool, or a generic error."""
    integrity = tool_security.integrity
    gateway = tool_security.gateway or None
    guardrail_msg = _extract_gateway_error(e)
    if guardrail_msg:
        return TextResponse(content=guardrail_msg, integrity=integrity or None, gateway_interventions=gateway)
    if any(c.status == "drift" for c in integrity):
        # The MCP client reraises ToolSchemaError wrapped in the transport's task group,
        # so recognise it by what the check recorded, not by the exception type.
        logger.warning("Session %s: MCP tool call blocked by the schema integrity check", session_id)
        return TextResponse(content=_TOOL_DRIFT_REPLY, integrity=integrity, gateway_interventions=gateway)
    logger.error(f"Agent error processing message: {e}")
    return TextResponse(
        content=_user_friendly_error(e), integrity=integrity or None, gateway_interventions=gateway,
    )


_TOOL_DRIFT_REPLY = (
    "I stopped before calling the branch-finder service: its tool definitions have "
    "changed since I first verified them, which is how a compromised (\"rug-pull\") MCP "
    "server would behave. Nothing it sent was used. Please let the bank know."
)


@app.websocket("/chat")
async def websocket_endpoint(websocket: WebSocket, secured: bool = False):
    """WebSocket endpoint for the Transaction Assistant chat."""
    session_id = str(uuid.uuid4())
    set_session(session_id)
    # OTel GenAI gen_ai.conversation.id on every span of this session, across turns.
    set_conversation_id(session_id)

    async def message_handler(message: AuthRequestMessage):
        """Send OBO auth request to the frontend over this session's WebSocket."""
        state_mapping[message.state] = session_id
        auth_request_scopes[message.state] = message.scopes
        await websocket.send_json(message.model_dump())

    auth_manager = AutogenAuthManager(
        config=asgardeo_config,
        agent_config=agent_config,
        message_handler=message_handler,
    )

    auth_managers[session_id] = auth_manager
    websocket_connections[session_id] = websocket
    # GATEWAY_AUTH_MODE=identity: this session's LLM calls go out for its user once they
    # consented to a tool (their OBO token, exchanged), for the agent alone until then.
    set_llm_identity(auth_manager)

    # Captures the end user's identity (decoded from the OBO token, never LLM-supplied)
    # the first time an OBO-authenticated tool runs, so SuggestSavingsGoal's call to the
    # standalone Savings Agent can be traced back to whose consented data is involved.
    # transaction_id is refreshed per turn in run_agent (not per session) so the audit log
    # groups each prompt's hops separately; conversation_id is the session, forwarded to
    # the remote agents as gen_ai.conversation.id baggage. tax_summary holds the aggregates computed by SummarizeDeductibleExpenses so that
    # PrepareTaxReturn sends the figures that were actually computed from the user's
    # transactions, rather than whatever the model paraphrased back into its arguments.
    # savings_calls counts SuggestSavingsGoal calls this turn for _CappedSavingsTool.
    # tax_followup (set by _build_tax_tools) relays durable tax returns' confirmation steps;
    # pending_history holds messages it posted between turns, for run_agent to fold in.
    session_context: dict = {
        "user_sub": None, "transaction_id": None, "conversation_id": session_id,
        "tax_summary": None, "savings_calls": 0,
        "tax_followup": None, "pending_history": [],
    }

    async def _analyze_subscriptions_traced(token: OAuthToken) -> str:
        session_context["user_sub"] = _decode_sub(token.access_token)
        return await _analyze_subscriptions(token)

    async def _analyze_spending_health_traced(token: OAuthToken) -> str:
        session_context["user_sub"] = _decode_sub(token.access_token)
        return await _analyze_spending_health(token)

    async def _suggest_savings_goal_traced(
        token: OAuthToken,
        subscription_summary: str,
        spending_summary: str,
        monthly_recoverable: float,
    ) -> str:
        return await _suggest_savings_goal(
            token, subscription_summary, spending_summary, monthly_recoverable,
            user_sub=session_context["user_sub"],
            transaction_id=session_context["transaction_id"],
            conversation_id=session_context["conversation_id"],
        )

    # Wire the transactions tool with OBO token auth
    get_transactions_tool = SecureLangChainTool(
        get_my_transactions,
        description=(
            "Fetch the current user's bank transactions. "
            "Supports optional filters: start_date (YYYY-MM-DD), end_date (YYYY-MM-DD), "
            "type ('debit', 'credit', or 'transfer'), and limit (max number of results). "
            "Always call this tool before answering questions about the user's transactions, "
            "spending history, or account activity."
        ),
        name="GetMyTransactions",
        kind=ToolKind.API,
        auth=AuthSchema(auth_manager, AuthConfig(
            scopes=["read_transactions"],
            token_type=OAuthTokenType.OBO_TOKEN,
            resource="transactions_api"
        ))
    )

    # Wire the profile tools — same OBO auth_manager as GetMyTransactions, but a
    # different AuthConfig (scim2_me), so the user gets a separate consent prompt.
    get_profile_tool = SecureLangChainTool(
        get_my_profile,
        description=GET_MY_PROFILE_DESCRIPTION,
        name="GetMyProfile",
        kind=ToolKind.API,
        auth=AuthSchema(auth_manager, PROFILE_AUTH_CONFIG)
    )

    update_profile_tool = SecureLangChainTool(
        update_my_profile,
        description=UPDATE_MY_PROFILE_DESCRIPTION,
        name="UpdateMyProfile",
        kind=ToolKind.API,
        auth=AuthSchema(auth_manager, UPDATE_PROFILE_AUTH_CONFIG)
    )

    # Wire the two in-process sub-agent tools — same OBO auth_manager as GetMyTransactions,
    # since they just do more analysis on data the user already has access to.
    analyze_subscriptions_tool = SecureLangChainTool(
        _analyze_subscriptions_traced,
        description=(
            "Scan the user's transaction history over the past year for recurring monthly "
            "subscriptions, including ones that might be easy to forget about. Use this when "
            "the user asks for a financial check-up, wants to find forgotten subscriptions, "
            "or asks what they're being charged for repeatedly."
        ),
        name="AnalyzeSubscriptions",
        kind=ToolKind.SUBAGENT,
        auth=AuthSchema(auth_manager, AuthConfig(
            scopes=["read_transactions"],
            token_type=OAuthTokenType.OBO_TOKEN,
            resource="transactions_api"
        ))
    )

    analyze_spending_health_tool = SecureLangChainTool(
        _analyze_spending_health_traced,
        description=(
            "Analyze the user's recent spending trends by category, comparing the last ~45 "
            "days to the prior ~45 days. Use this when the user asks for a financial "
            "check-up or asks how their spending has changed recently."
        ),
        name="AnalyzeSpendingHealth",
        kind=ToolKind.SUBAGENT,
        auth=AuthSchema(auth_manager, AuthConfig(
            scopes=["read_transactions"],
            token_type=OAuthTokenType.OBO_TOKEN,
            resource="transactions_api"
        ))
    )

    # Wire the agencies MCP tool — uses a dedicated OAuth2 app (MCP_CLIENT_ID) so the
    # token audience matches the MCP server's EXPECTED_AUDIENCE. No message_handler
    # needed: AGENT_TOKEN goes through native auth, no user redirect involved.
    mcp_auth_manager = AutogenAuthManager(
        config=mcp_asgardeo_config,
        agent_config=agent_config,
    ) if mcp_asgardeo_config else None

    get_agencies_tool = SecureLangChainTool(
        _get_agencies,
        description=(
            "Find Bank of Asgard branches and agencies near a given town. "
            "Call this when the user asks about branch locations, opening hours, "
            "phone numbers, or available services near a city."
        ),
        name="GetAgencies",
        kind=ToolKind.MCP,
        auth=AuthSchema(mcp_auth_manager, AuthConfig(
            scopes=[],
            token_type=OAuthTokenType.AGENT_TOKEN,
            resource="agencies_mcp"
        )) if mcp_auth_manager else None
    )

    # Wire the Savings Goals tool — a real cross-process call to the standalone
    # savings-goals-agent service, using the Coordinator's own identity requesting a
    # token audienced for SAVINGS_AGENT_CLIENT_ID (same pattern as GetAgencies). This
    # makes the call traceable as "Coordinator called Savings Agent" — see
    # savings-goals-agent/server.py's _validate_token for the corresponding claim log.
    savings_auth_manager = AutogenAuthManager(
        config=savings_asgardeo_config,
        agent_config=agent_config,
    ) if savings_asgardeo_config else None

    suggest_savings_goal_tool = _CappedSavingsTool(
        _suggest_savings_goal_traced,
        description=(
            "Suggest a concrete savings goal given recoverable monthly money the user could "
            "redirect into savings — e.g. from forgotten subscriptions found by "
            "AnalyzeSubscriptions. Pass in the natural-language summaries already returned by "
            "AnalyzeSubscriptions (subscription_summary) and AnalyzeSpendingHealth "
            "(spending_summary), plus the total monthly amount that could be recovered "
            "(monthly_recoverable). Returns a goal name, projected balances over 1/5/10 years, "
            "and a friendly recommendation message."
        ),
        name="SuggestSavingsGoal",
        kind=ToolKind.AGENT,
        auth=AuthSchema(savings_auth_manager, AuthConfig(
            scopes=[],
            token_type=OAuthTokenType.AGENT_TOKEN,
            resource="savings_agent"
        )) if savings_auth_manager else None,
        session_context=session_context,
    )

    tax_tools = _build_tax_tools(auth_manager, session_context, websocket, message_handler)

    active_llm = llm_secured if secured else llm
    logger.info("Session %s using %s gateway", session_id, "secured" if secured else "base")

    # GetAgencies and SuggestSavingsGoal depend on optional config (MCP_CLIENT_ID,
    # SAVINGS_AGENT_CLIENT_ID respectively). When unset, their auth manager is None and
    # SecureLangChainTool falls back to passing token="" (a plain string) — only register
    # them with the LLM when properly configured, so the model can't call a tool that
    # would crash with 'str' object has no attribute 'access_token'.
    tools = [
        get_transactions_tool, analyze_subscriptions_tool, analyze_spending_health_tool,
        get_profile_tool, update_profile_tool,
    ]
    if mcp_auth_manager:
        tools.append(get_agencies_tool)
    if savings_auth_manager:
        tools.append(suggest_savings_goal_tool)
    # Empty unless TAX_AGENT_CLIENT_ID is configured; the two tools are always registered
    # together, since the summariser alone would let the model start a tax flow it can
    # never finish.
    tools.extend(tax_tools)

    # name= becomes gen_ai.agent.name on the LangGraph instrumentation's invoke_agent span
    # (otherwise the generic "LangGraph"); run_name names the LangChain workflow span.
    graph = create_agent(
        active_llm,
        tools,
        system_prompt=agent_system_prompt + _COORDINATOR_ADDENDUM,
        name="banking_assistant",
    ).with_config(run_name="banking_assistant")

    chat_history: List = []

    await websocket.accept()

    try:
        await websocket.send_json(TextResponse(content=WELCOME_MESSAGE).model_dump())

        await run_agent(graph, websocket, chat_history, session_id, session_context)
    except WebSocketDisconnect:
        logger.info(f"Session {session_id} disconnected")
    except Exception as e:
        logger.error(f"Session {session_id} error: {str(e)}")
        try:
            await websocket.send_json(
                TextResponse(content=_user_friendly_error(e)).model_dump()
            )
        except Exception as send_err:
            logger.debug("Failed to send error response to session %s: %s", session_id, send_err)
    finally:
        _close_session(session_id, session_context)


@app.get("/callback")
async def callback(code: str, state: str):
    """OAuth callback — exchanges the authorization code for an OBO token."""
    session_id = state_mapping.pop(state, None)
    scopes = auth_request_scopes.pop(state, [])
    if not session_id:
        raise HTTPException(status_code=400, detail="Invalid state.")

    routed = obo_state_managers.pop(state, None)
    auth_manager = routed[0] if routed else auth_managers.get(session_id)
    completion_message = routed[1] if routed else auth_completion_message(scopes)
    if not auth_manager:
        raise HTTPException(status_code=400, detail="Invalid session.")

    try:
        await auth_manager.process_callback(state, code)

        # Notify the agent session that authorization is complete
        websocket = websocket_connections.get(session_id)
        if websocket:
            try:
                await websocket.send_json(TextResponse(
                    content=completion_message
                ).model_dump())
            except Exception as ws_err:
                logger.warning(f"Could not send auth completion message: {ws_err}")

        return HTMLResponse(content=f"""
            <html>
            <head>
                <title>Authorisation Successful</title>
                <script>
                    function communicateAndClose() {{
                        if (window.opener) {{
                            try {{
                                window.opener.postMessage({{
                                    type: 'auth_callback',
                                    state: '{state}'
                                }}, "*");
                                document.getElementById('status').textContent =
                                    'Authorisation successful! Closing window...';
                                setTimeout(function() {{ window.close(); }}, 1500);
                            }} catch (err) {{
                                document.getElementById('status').textContent = 'Error: ' + err.message;
                            }}
                        }} else {{
                            document.getElementById('status').textContent = 'Cannot find opener window.';
                        }}
                    }}
                    window.onload = communicateAndClose;
                </script>
            </head>
            <body>
                <div style="text-align:center;font-family:Arial,sans-serif;margin-top:50px;">
                    <h2>Authorisation Successful</h2>
                    <p id="status">Processing authorisation...</p>
                    <p>You can close this window and return to the Transaction Assistant.</p>
                </div>
            </body>
            </html>
        """)
    except Exception as e:
        logger.error(f"Callback error: {str(e)}", exc_info=True)
        raise HTTPException(status_code=500, detail="Authorization failed. Please try again.")
