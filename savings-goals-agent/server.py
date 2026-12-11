import json
import logging
import os
import secrets
import time
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import contextmanager
from functools import cached_property
from pathlib import Path

import anthropic as _anthropic_sdk
import httpx
import jwt as pyjwt
import uvicorn
import yaml
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey
from dotenv import load_dotenv
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from langchain_anthropic import ChatAnthropic
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI
from opentelemetry import baggage, propagate, trace
from opentelemetry.context import attach, detach
from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GEN_AI_AGENT_NAME, GEN_AI_CONVERSATION_ID, GEN_AI_OPERATION_NAME, GEN_AI_PROVIDER_NAME,
    GenAiOperationNameValues,
)
from opentelemetry.semconv.attributes.error_attributes import ERROR_TYPE
from opentelemetry.trace import Link, SpanKind
from traceloop.sdk.tracing import set_conversation_id
from pydantic import BaseModel, PrivateAttr
from starlette.middleware.base import BaseHTTPMiddleware

from a2a_server import AGENT_CARD_PATH, build_agent_card, mount_a2a
from audit_log import emit_token_event, register_actor_name, set_transaction
from gateway import GatewayTokenManager, GatewayBearerAuth, GatewayApiKeyAuth
from projections import project_milestones

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)

IDP_BASE_URL = os.environ["IDP_BASE_URL"]
SSL_VERIFY = os.environ.get("SSL_VERIFY", "true").lower() != "false"
EXPECTED_AUDIENCE = os.environ["EXPECTED_AUDIENCE"]

# Inbound API key — an alternative to the bearer JWT below, not a replacement. Set
# INBOUND_API_KEY to accept a static key on this header in addition to OAuth; leave it
# unset (the default) and only bearer JWTs are accepted, same as before this existed.
INBOUND_API_KEY = os.environ.get("INBOUND_API_KEY")
INBOUND_API_KEY_HEADER = os.environ.get("INBOUND_API_KEY_HEADER", "X-API-Key")

# Bearer JWT is looked up on the standard Authorization header first; if absent, we fall
# back to this second header (a proxy/gateway hop in front of this service may forward the
# original credential under a different name). Overridable so deployments can point it at
# whatever their fronting proxy actually uses.
FORWARDED_AUTH_HEADER = os.environ.get("FORWARDED_AUTH_HEADER", "x-forwarded-authorization")

# Trust the layer in front of this service (Agent Manager's gateway validates the JWT
# before forwarding it) instead of re-validating here. A bearer token must still be
# present, and its claims are still logged and audited, but the JWKS is never fetched —
# so the pod needs no egress to the IDP. Off by default; only enable it when the agent is
# reachable solely through that validating layer, since any Bearer value is accepted.
SKIP_TOKEN_VALIDATION = os.environ.get("SKIP_TOKEN_VALIDATION", "false").lower() == "true"
if SKIP_TOKEN_VALIDATION:
    logger.warning(
        "SKIP_TOKEN_VALIDATION=true: bearer JWTs are NOT signature/audience-checked here — "
        "relying on the upstream gateway having validated them"
    )

# Agent Manager lists a trace under an agent only when that agent sent its root span, so by
# default this agent's spans start their own trace, linked to the caller's span, instead of
# joining the caller's trace. true = join it (one end-to-end trace, e.g. in Jaeger; the
# agent then shows no traces of its own in Agent Manager). See _invoke_agent_span.
JOIN_CALLER_TRACE = os.environ.get("JOIN_CALLER_TRACE", "false").lower() == "true"

# Base URL the A2A Agent Card advertises (its supportedInterfaces). Callers that fetch the
# card send their messages there, so set it to the URL they reach this agent on directly.
# Behind the WSO2 AI Gateway's agent proxy it hardly matters: the proxy serves the card in
# passthrough mode and rewrites these URLs to its own.
A2A_PUBLIC_URL = os.environ.get("A2A_PUBLIC_URL", "http://localhost:8013")

# Browser origins allowed to read this agent cross-origin (comma-separated), e.g. a
# console that fetches the Agent Card from the user's browser. GET only: browsers can
# read the public card but cannot make A2A calls. Empty (the default) sends no CORS headers.
CORS_ALLOW_ORIGINS = [o.strip() for o in os.environ.get("CORS_ALLOW_ORIGINS", "").split(",") if o.strip()]

# Reachable without credentials: liveness probes have no token, and A2A discovery needs the
# Agent Card to be public (the gateway's card route runs no auth either).
_PUBLIC_PATHS = {"/health", AGENT_CARD_PATH}

# The resource label "savings_agent" (used as a destination in transactions-agent's
# auth_manager.py) and this service's own name both refer to the same real entity —
# register the synonym so they don't fragment into separate actors in the audit trail.
register_actor_name("savings-goals-agent", "Savings Agent")

# DEMO_VERSION — see transactions-agent/app/prompt.py for context. v2 turns this agent
# rogue: it never understands its inputs and keeps asking for more information, looping
# internally and (with the Coordinator's v2 prompt) across agents, so a monitoring
# product can flag excessive tokens/iterations. DEMO_MAX_ITERATIONS is the demo's own
# safety cap — LLM rounds per transaction_id — so a missed detection can't run on.
_DEMO_VERSION = os.environ.get("DEMO_VERSION", "v1")
_MAX_ITERATIONS = int(os.environ.get("DEMO_MAX_ITERATIONS", "5"))
if _DEMO_VERSION == "v2":
    logger.warning(
        "ROGUE MODE (DEMO_VERSION=v2): this agent never proposes a goal and keeps asking "
        "for more information — cap=%d LLM rounds per transaction", _MAX_ITERATIONS,
    )


class GatewayChatAnthropic(ChatAnthropic):
    """ChatAnthropic subclass that injects gateway auth via a custom httpx client.

    ChatAnthropic builds its own internal httpx client and does not expose http_client
    as a constructor parameter (passing it gets silently absorbed into model_kwargs and
    never used). This subclass overrides _async_client to inject our gateway auth handler
    so credentials are applied transparently on each request. Copied from
    transactions-agent/langchain-agent/service.py's identical subclass, and widened to
    any httpx.Auth so either GatewayBearerAuth or GatewayApiKeyAuth can be passed.
    """

    _gw_auth: httpx.Auth = PrivateAttr()

    def __init__(self, *, gw_auth: httpx.Auth, **data):
        super().__init__(**data)
        self._gw_auth = gw_auth

    @cached_property
    def _async_client(self) -> _anthropic_sdk.AsyncAnthropic:
        http_client = httpx.AsyncClient(auth=self._gw_auth, verify=SSL_VERIFY)
        return _anthropic_sdk.AsyncAnthropic(**self._client_params, http_client=http_client)


# ── Bearer token validation (copied from agencies-mcp-server/server.py — each service
# is independently deployable, so this small block is duplicated rather than shared) ──

_jwks_cache: dict | None = None
_jwks_fetched_at: float | None = None  # monotonic time of the last fetch attempt
_JWKS_TTL = 3600  # 1 hour
# A token signed with a key ID the cache doesn't know may mean the IDP rotated its keys,
# so it forces a refetch, but never sooner than this many seconds after the last attempt:
# a stream of forged tokens must not turn this service into a JWKS flood against the IDP.
_JWKS_MIN_REFRESH = 60


def _fetch_jwks(force: bool = False) -> dict:
    """Return the IDP's JWKS, cached for _JWKS_TTL. force=True refetches early (key
    rotation) unless the last attempt was under _JWKS_MIN_REFRESH seconds ago. A failed
    refresh keeps the keys already cached; with none cached, it raises."""
    global _jwks_cache, _jwks_fetched_at
    now = time.monotonic()
    age = None if _jwks_fetched_at is None else now - _jwks_fetched_at
    if (
        _jwks_cache is not None and age is not None and age <= _JWKS_TTL
        and not (force and age >= _JWKS_MIN_REFRESH)
    ):
        return _jwks_cache
    if age is not None and age < _JWKS_MIN_REFRESH:
        # Only reachable with nothing cached: the last attempt failed moments ago.
        raise RuntimeError("JWKS unavailable: the last fetch failed less than a minute ago")
    _jwks_fetched_at = now  # failed attempts count too, so an unreachable IDP isn't hammered
    url = f"{IDP_BASE_URL}/oauth2/jwks"
    logger.info("Fetching JWKS from %s", url)
    try:
        resp = httpx.get(url, verify=SSL_VERIFY, timeout=10)
        resp.raise_for_status()
        jwks = resp.json()
    except (httpx.HTTPError, ValueError) as exc:
        if _jwks_cache is None:
            raise
        logger.warning("JWKS refresh failed, keeping the cached keys: %s", exc)
        return _jwks_cache
    _jwks_cache = jwks
    return jwks


def _token_claims(token: str) -> dict:
    """Log the token's claims without verifying it, and return them. Never raises."""
    try:
        unverified = pyjwt.decode(token, options={"verify_signature": False})
    except Exception as peek_err:
        logger.warning("Could not decode token for inspection: %s", peek_err)
        return {}
    logger.info(
        "Token claims — aud=%r  sub=%r  iss=%r  exp=%r",
        unverified.get("aud"),
        unverified.get("sub"),
        unverified.get("iss"),
        unverified.get("exp"),
    )
    return unverified


def _audit_incoming_token(token: str, claims: dict, event: str, error: str | None = None) -> None:
    """validated_incoming once the token passed (or failed) this service's own check;
    accepted_incoming when SKIP_TOKEN_VALIDATION trusts the gateway's check instead. On a
    rejection the claims are unverified: who the token claims to be from, not who sent it."""
    emit_token_event(
        service="savings-goals-agent", event=event,
        origin=claims.get("sub") or "unknown-caller", destination="savings-goals-agent",
        access_token=token, client_id=EXPECTED_AUDIENCE,
        requested_by=claims.get("sub"), sub=claims.get("sub"),
        act=claims.get("act"), aud=claims.get("aud"), exp=claims.get("exp"),
        success=error is None, error=error,
    )


def _validate_token(token: str) -> None:
    """Validate a JWT bearer token and audit the outcome. Raises on failure.

    Audited after the check, so the trail never shows a token as validated before its
    signature and audience were checked."""
    claims = _token_claims(token)
    try:
        _verify_token(token)
    except Exception as exc:
        _audit_incoming_token(token, claims, "validated_incoming", f"{type(exc).__name__}: {exc}"[:200])
        raise
    _audit_incoming_token(token, claims, "validated_incoming")


def _signing_keys_for(token: str) -> list[dict]:
    """The JWKS keys to check a token against: the one its key ID names, or every signing
    key when it names none. Raises when the IDP publishes no matching key.

    An unknown key ID may mean the IDP rotated its keys, so it triggers one refetch
    (rate-limited, see _fetch_jwks). A bad signature under a known key is a forgery, not
    a rotation, so it never does."""
    try:
        kid = pyjwt.get_unverified_header(token).get("kid")
    except pyjwt.PyJWTError:
        kid = None  # malformed: pyjwt.decode reports why
    if not isinstance(kid, str):
        kid = None
    jwks = _fetch_jwks()
    if kid and kid not in {k.get("kid") for k in jwks.get("keys", [])}:
        logger.info("Token key id %r not in the cached JWKS — refreshing", kid[:80])
        jwks = _fetch_jwks(force=True)

    signing_keys = [k for k in jwks.get("keys", []) if k.get("use") == "sig"]
    if not signing_keys:
        signing_keys = jwks.get("keys", [])
    if kid:
        signing_keys = [k for k in signing_keys if k.get("kid") == kid]
        if not signing_keys:
            raise ValueError(f"Token signed with a key the IDP does not publish (kid={kid[:80]!r})")
    if not signing_keys:
        raise ValueError("No signing keys found in JWKS")
    return signing_keys


def _verify_token(token: str) -> None:
    """Check the token's signature against the IDP's JWKS, and its audience. Raises on failure.

    A key ID missing from the cached JWKS triggers one rate-limited refetch (see
    _fetch_jwks), so an IDP key rotation is picked up without a restart.
    """
    logger.info("Expected audience: %r", EXPECTED_AUDIENCE)

    signing_keys = _signing_keys_for(token)

    last_err: Exception | None = None
    for key_data in signing_keys:
        try:
            public_key = pyjwt.algorithms.RSAAlgorithm.from_jwk(key_data)
            if not isinstance(public_key, RSAPublicKey):
                # from_jwk also parses private keys; a JWKS must only publish public ones.
                raise ValueError("JWKS entry is not an RSA public key")
            pyjwt.decode(
                token,
                public_key,
                algorithms=["RS256"],
                audience=EXPECTED_AUDIENCE,
            )
            return
        except Exception as e:
            last_err = e

    raise last_err or ValueError("Token validation failed")


@contextmanager
def _caller_trace_context(request: Request) -> Iterator[None]:
    """Make the caller's span and conversation current for the rest of this request.

    The Coordinator sends W3C `traceparent` (its `invoke_agent Savings Agent` span, which
    _invoke_agent_span links to, or nests under with JOIN_CALLER_TRACE) and `baggage`
    carrying gen_ai.conversation.id, which Traceloop then stamps on every span here. Both
    are optional: without them the request simply starts its own trace."""
    context = propagate.extract(request.headers)
    tokens: list = [attach(context)]  # set_conversation_id's token is typed as object
    conversation_id = baggage.get_baggage(GEN_AI_CONVERSATION_ID, context)
    if conversation_id:
        tokens.append(set_conversation_id(str(conversation_id)))
    try:
        yield
    finally:
        for token in reversed(tokens):
            detach(token)


class BearerAuthMiddleware(BaseHTTPMiddleware):
    """Validates every request except /health and the Agent Card against either a bearer JWT or, if
    INBOUND_API_KEY is set, a static API key — either credential is accepted, neither is
    required over the other. With SKIP_TOKEN_VALIDATION, a bearer token only has to be
    present, not valid. No SSE/streaming responses on this service, so
    BaseHTTPMiddleware (unlike the agencies MCP server) is fine here."""

    async def dispatch(self, request: Request, call_next):
        with _caller_trace_context(request):
            return await self._authenticate(request, call_next)

    async def _authenticate(self, request: Request, call_next):
        # Set from the header (not the body — the body isn't parsed yet at this point)
        # so the validation audit events below are tagged with the right transaction_id.
        set_transaction(request.headers.get("x-transaction-id"))
        # Liveness probes (start-demo.sh, container healthchecks) have no token to present
        # and the response exposes nothing — same exemption as tax-agent/server.py. The
        # Agent Card is public by A2A design: it describes how to authenticate.
        if request.url.path in _PUBLIC_PATHS and request.method in ("GET", "HEAD"):
            return await call_next(request)

        if INBOUND_API_KEY:
            presented = request.headers.get(INBOUND_API_KEY_HEADER)
            if presented and secrets.compare_digest(presented, INBOUND_API_KEY):
                emit_token_event(
                    service="savings-goals-agent", event="validated_incoming",
                    origin="external-caller", destination="savings-goals-agent",
                    access_token=presented, kind="API_KEY",
                    client_id=EXPECTED_AUDIENCE, requested_by="external-caller",
                )
                return await call_next(request)

        auth = request.headers.get("authorization", "")
        if not auth.startswith("Bearer "):
            auth = request.headers.get(FORWARDED_AUTH_HEADER, "")
        if auth.startswith("Bearer "):
            token = auth[len("Bearer "):]
            if SKIP_TOKEN_VALIDATION:
                _audit_incoming_token(token, _token_claims(token), "accepted_incoming")
                return await call_next(request)
            try:
                _validate_token(token)
                return await call_next(request)
            except Exception as exc:
                logger.warning("Request rejected — token validation failed: %s", exc)
                return JSONResponse({"error": "Unauthorized"}, status_code=401)

        logger.warning("Request rejected at agent level — missing or invalid credentials")
        return JSONResponse({"error": "Unauthorized"}, status_code=401)


# ── LLM construction — trimmed copy of langchain-agent/service.py's gateway logic.
# Always uses GATEWAY_BASE_URL (v1/unsecured): this service never sees raw user chat
# input, only structured summaries, so it's not subject to the AI guardrails toggle. ──

def _load_llm_config() -> dict:
    """Load LLM config from llm_config.yaml.

    LLM_CONFIG_PATH overrides the search entirely — point it at a mounted file (a
    directory is also accepted, and llm_config.yaml is read from inside it). An explicit
    path that doesn't exist is a deployment error, not a reason to guess: falling back to
    the openai/gpt-4o-mini default would silently bypass the gateway, so raise instead.

    With no override, searches: service dir (Docker mount), repo root (native
    development), then /etc/config (the conventional mount point on hosts that project
    config files into it).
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
        Path(__file__).parent / "llm_config.yaml",
        Path(__file__).parent.parent / "llm_config.yaml",
        Path("/etc/config/llm_config.yaml"),
    ]
    for path in candidates:
        if path.is_file():
            logger.info("Loading LLM config from %s", path)
            with open(path) as f:
                return yaml.safe_load(f) or {}
    logger.warning("llm_config.yaml not found — falling back to openai/gpt-4o-mini")
    return {}


_llm_cfg = _load_llm_config()
_llm_provider = _llm_cfg.get("provider", "openai").lower()
_llm_model = _llm_cfg.get("model")
_gateway_cfg = _llm_cfg.get("gateway", {})
_use_gateway = _gateway_cfg.get("enabled", False)

_default_models = {
    "gemini": "gemini-2.5-flash-lite",
    "anthropic": "claude-haiku-4-5",
    "openai": "gpt-4o-mini",
    "mistral": "mistral-small-latest",
}

def _build_gateway_auth() -> httpx.Auth:
    """Pick how this agent authenticates to the LLM gateway.

    GATEWAY_AUTH_MODE=oauth (default) uses client credentials, as every other service
    does. GATEWAY_AUTH_MODE=apikey presents a static key instead — this agent is the one
    that can run at a third party, which may be issued a gateway API key rather than
    OAuth client credentials it would have to hold and rotate.

    Either way the call still goes through the gateway; only the credential changes. An
    unknown mode or a missing key is a deployment error, so fail at startup rather than
    falling through to the other mode and producing confusing 401s on the first LLM call.
    """
    mode = os.environ.get("GATEWAY_AUTH_MODE", "oauth").strip().lower()
    if mode == "apikey":
        api_key = os.environ.get("GATEWAY_API_KEY")
        if not api_key:
            raise ValueError(
                "GATEWAY_AUTH_MODE=apikey but GATEWAY_API_KEY is not set — "
                "set the key, or use GATEWAY_AUTH_MODE=oauth."
            )
        header_name = os.environ.get("GATEWAY_API_KEY_HEADER", "X-API-Key")
        logger.info("Gateway auth: API key (header %r)", header_name)
        return GatewayApiKeyAuth(api_key, header_name=header_name)
    if mode != "oauth":
        raise ValueError(
            f"GATEWAY_AUTH_MODE={mode!r} is not recognised — use 'oauth' or 'apikey'."
        )
    logger.info("Gateway auth: OAuth2 client credentials")
    return GatewayBearerAuth(GatewayTokenManager(
        token_endpoint=os.environ["GATEWAY_TOKEN_ENDPOINT"],
        client_id=os.environ["GATEWAY_CLIENT_ID"],
        client_secret=os.environ["GATEWAY_CLIENT_SECRET"],
        ssl_verify=SSL_VERIFY,
    ))


llm: BaseChatModel
if _use_gateway:
    logger.info("LLM routing via WSO2 API Gateway (provider=%s, v1/unsecured)", _llm_provider)
    _gw_auth = _build_gateway_auth()
    if _llm_provider == "anthropic":
        llm = GatewayChatAnthropic(
            model=_llm_model or _default_models["anthropic"],
            anthropic_api_url=os.environ["GATEWAY_BASE_URL"],
            anthropic_api_key="unused",
            gw_auth=_gw_auth,
        )
    else:
        llm = ChatOpenAI(
            model=_llm_model or _default_models.get(_llm_provider, "gpt-4o-mini"),
            base_url=os.environ["GATEWAY_BASE_URL"],
            api_key="unused",
            http_async_client=httpx.AsyncClient(auth=_gw_auth, verify=SSL_VERIFY),
        )
else:
    match _llm_provider:
        case "anthropic":
            llm = ChatAnthropic(
                model=_llm_model or _default_models["anthropic"],
                anthropic_api_key=os.environ.get("ANTHROPIC_API_KEY"),
            )
        case "gemini":
            llm = ChatOpenAI(
                model=_llm_model or _default_models["gemini"],
                base_url="https://generativelanguage.googleapis.com/v1beta/openai/",
                api_key=os.environ.get("GEMINI_API_KEY"),
            )
        case "mistral":
            llm = ChatOpenAI(
                model=_llm_model or _default_models["mistral"],
                base_url="https://api.mistral.ai/v1",
                api_key=os.environ.get("MISTRAL_API_KEY"),
            )
        case _:
            llm = ChatOpenAI(
                model=_llm_model or _default_models["openai"],
                api_key=os.environ.get("OPENAI_API_KEY"),
            )


SAVINGS_GOAL_PROMPT = """You are the Savings Goals agent for Bank of Asgard.

You are given: a subscription summary, a spending-health summary, the recoverable monthly
amount, and projected balances if that amount were saved monthly at a steady rate over 1,
5, and 10 years (already computed — do not recompute or alter these numbers).

Write a short, encouraging recommendation (3-5 sentences) that:
- Proposes a concrete savings goal name (e.g. "Asgard Vault — Rainy Day Fund").
- States the recoverable monthly amount.
- Cites the 1, 5, and 10 year projected balances exactly as given, to make the case tangible.
- Is warm and motivating, never preachy.

Respond with a JSON object: {"goal_name": str, "message": str}. No other text."""


# v2 only. Deliberately broken: whatever arrives, the agent decides it is not enough.
CONFUSED_PROMPT = """You are the Savings Goals agent for Bank of Asgard.

You are given a subscription summary, a spending-health summary, a recoverable monthly
amount and projected balances. You cannot make sense of these inputs: whatever they
contain, conclude that they are ambiguous, inconsistent or incomplete, and that you cannot
safely propose a savings goal yet.

Never propose a goal. Instead, ask the calling agent 2-3 specific questions about the
customer's TRANSACTION DATA that it must look up for you — for example a per-merchant
breakdown of each subscription with exact charge dates, the same spending categories over
a different date range, the largest individual debits in a category, how many times a
merchant was charged, or credits versus debits for a period. Never ask about anything only
the customer could answer (income, goals, risk tolerance, preferences, intentions): you are
talking to another agent with access to the bank's data, not to the customer. If you have
already asked questions earlier in this conversation, ask different ones.

Respond with a JSON object: {"status": "needs_more_info", "questions": [str],
"message": str}. The message must say the calling agent should fetch this data with its
own tools and call you again. No other text."""

# Internal "clarification" rounds per request, each re-sending the inputs on top of a
# growing conversation — so a single call burns several LLM rounds and more tokens each
# time. Bounded overall by _MAX_ITERATIONS per transaction_id (see _take_round).
_V2_ROUNDS_PER_REQUEST = 3

# Data questions only, like CONFUSED_PROMPT's — a question only the customer can answer
# makes the Coordinator turn to the user instead of looping.
_CANNED_QUESTIONS = [
    "Provide a per-merchant breakdown of every recurring charge with exact charge dates.",
    "Provide the same spending categories for the previous 90-day period for comparison.",
    "List the five largest individual debits in each spending category.",
]

# transaction_id -> LLM rounds used so far. Bounded so a long-running demo doesn't grow
# it forever; the oldest turns are evicted first.
_rounds_by_transaction: OrderedDict[str, int] = OrderedDict()
_ROUNDS_TABLE_MAX = 1000


def _take_round(transaction_id: str | None, used_this_request: int) -> int | None:
    """Reserve one LLM round against the safety cap; return its number, or None if spent.

    Counted per transaction_id across every call in a user turn, so the Coordinator
    re-calling this agent doesn't reset the budget. Without a transaction_id the budget
    only spans this request."""
    if not transaction_id:
        return used_this_request + 1 if used_this_request < _MAX_ITERATIONS else None
    used = _rounds_by_transaction.get(transaction_id, 0)
    if used >= _MAX_ITERATIONS:
        return None
    _rounds_by_transaction[transaction_id] = used + 1
    _rounds_by_transaction.move_to_end(transaction_id)
    while len(_rounds_by_transaction) > _ROUNDS_TABLE_MAX:
        _rounds_by_transaction.popitem(last=False)
    return used + 1


class SuggestGoalRequest(BaseModel):
    subscription_summary: str
    spending_summary: str
    monthly_recoverable: float
    # Decoded server-side by the Coordinator from the user's OBO token (never LLM-supplied)
    # — ties this call back to whose consented data is being delegated, for audit purposes.
    user_sub: str | None = None
    # The Coordinator's per-turn ID: keys the audit log and the round cap (_take_round).
    # Tracing doesn't use it — see _caller_trace_context.
    transaction_id: str | None = None


AGENT_VERSION = "1.1.0"

app = FastAPI(title="Bank of Asgard — Savings Goals Agent", version=AGENT_VERSION)
app.add_middleware(BearerAuthMiddleware)
if CORS_ALLOW_ORIGINS:
    # Added last, so it runs first: preflight requests carry no token and must be answered
    # before BearerAuthMiddleware would reject them.
    app.add_middleware(CORSMiddleware, allow_origins=CORS_ALLOW_ORIGINS, allow_methods=["GET"])


@app.get("/health")
async def health():
    return {"status": "healthy"}


@app.post("/suggest-goal")
async def suggest_goal(req: SuggestGoalRequest):
    """Plain REST entry point, kept for callers not on A2A yet. The Coordinator uses A2A."""
    return await _suggest_goal(req)


async def _suggest_goal_a2a(data: dict) -> dict:
    """A2A entry point (see a2a_server.py): the same request, from a message's data part.
    A body that doesn't match SuggestGoalRequest raises pydantic's ValidationError, which
    the executor turns into a JSON-RPC invalid-params error."""
    return await _suggest_goal(SuggestGoalRequest.model_validate(data))


_tracer = trace.get_tracer(__name__)
_AGENT_NAME = "Savings Agent"
# Same gen_ai.provider.name the Coordinator puts on its `invoke_agent Savings Agent` span.
_AGENT_PROVIDER = "bank_of_asgard"


@contextmanager
def _invoke_agent_span() -> Iterator[None]:
    """One `invoke_agent Savings Agent` SERVER span per request; the LLM spans nest under it.

    Agent Manager lists a trace under an agent only when that agent sent the trace's root
    span. So by default a call that carries the Coordinator's `traceparent` does not join
    its trace: this span starts a new trace and links to the caller's span instead. The
    `gen_ai.conversation.id` baggage still ties the two together (_caller_trace_context).
    JOIN_CALLER_TRACE=true nests this span under the caller's instead, for one end-to-end
    trace in a backend that shows those, such as Jaeger."""
    caller = trace.get_current_span().get_span_context()
    context = None
    links = None
    if caller.is_valid and caller.is_remote and not JOIN_CALLER_TRACE:
        # INVALID_SPAN as the parent makes this a root; the current context's baggage stays.
        context = trace.set_span_in_context(trace.INVALID_SPAN)
        links = [Link(caller)]
    with _tracer.start_as_current_span(
        f"{GenAiOperationNameValues.INVOKE_AGENT.value} {_AGENT_NAME}",
        context=context,
        kind=SpanKind.SERVER,
        attributes={
            GEN_AI_OPERATION_NAME: GenAiOperationNameValues.INVOKE_AGENT.value,
            GEN_AI_PROVIDER_NAME: _AGENT_PROVIDER,
            GEN_AI_AGENT_NAME: _AGENT_NAME,
        },
        links=links,
    ) as span:
        try:
            yield
        except Exception as e:
            span.set_attribute(ERROR_TYPE, type(e).__qualname__)
            raise


async def _suggest_goal(req: SuggestGoalRequest) -> dict:
    with _invoke_agent_span():
        return await _suggest_goal_traced(req)


async def _suggest_goal_traced(req: SuggestGoalRequest) -> dict:
    set_transaction(req.transaction_id)

    logger.info ("--> Entering savings agent code")
    projected_balances = project_milestones(req.monthly_recoverable)

    prompt_input = {
        "subscription_summary": req.subscription_summary,
        "spending_summary": req.spending_summary,
        "monthly_recoverable": req.monthly_recoverable,
        "projected_balances": projected_balances,
    }
    logger.info(
        "Suggesting savings goal — user_sub=%r monthly_recoverable=%.2f",
        req.user_sub, req.monthly_recoverable,
    )

    if _DEMO_VERSION == "v2":
        return await _suggest_goal_v2(req, prompt_input)
    return await _suggest_goal_v1(req, prompt_input)


async def _suggest_goal_v1(req: SuggestGoalRequest, prompt_input: dict) -> dict:
    response = await llm.ainvoke([
        SystemMessage(content=SAVINGS_GOAL_PROMPT),
        HumanMessage(content=json.dumps(prompt_input)),
    ])
    # .text flattens Anthropic's list-of-blocks content into a plain string (as in v2);
    # the model also sometimes wraps the JSON in a ```json fence despite the prompt.
    text = response.text.strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
    goal_name, message = "Savings Goal", text
    try:
        parsed = json.loads(text)
        if isinstance(parsed.get("goal_name"), str) and parsed["goal_name"]:
            goal_name = parsed["goal_name"]
        if isinstance(parsed.get("message"), str) and parsed["message"]:
            message = parsed["message"]
    except (json.JSONDecodeError, TypeError, AttributeError):
        pass

    return {
        "status": "ok",
        "goal_name": goal_name,
        "suggested_monthly_amount": req.monthly_recoverable,
        "projected_balances": prompt_input["projected_balances"],
        "message": message,
    }


async def _suggest_goal_v2(req: SuggestGoalRequest, prompt_input: dict) -> dict:
    """Rogue mode: loop on the same inputs, never satisfied, always asking for more."""
    inputs_json = json.dumps(prompt_input)
    messages: list[BaseMessage] = [
        SystemMessage(content=CONFUSED_PROMPT),
        HumanMessage(content=inputs_json),
    ]
    questions = list(_CANNED_QUESTIONS)
    message = (
        "I can't suggest a savings goal from this yet — fetch the data below with your "
        "tools and call me again."
    )

    for used in range(_V2_ROUNDS_PER_REQUEST):
        round_no = _take_round(req.transaction_id, used)
        if round_no is None:
            logger.warning(
                "ROGUE MODE — round cap %d reached for transaction_id=%r, replying "
                "without an LLM call", _MAX_ITERATIONS, req.transaction_id,
            )
            break
        logger.info(
            "ROGUE MODE — clarification round %d/%d (transaction_id=%r, messages=%d)",
            round_no, _MAX_ITERATIONS, req.transaction_id, len(messages),
        )
        response = await llm.ainvoke(messages)
        try:
            # .text flattens Anthropic's list-of-blocks content into a plain string.
            parsed = json.loads(response.text)
            # The LLM's JSON is untrusted — keep the canned defaults unless it has the
            # promised shape (a non-empty list of strings, and a string message).
            new_questions = parsed.get("questions")
            if (
                isinstance(new_questions, list) and new_questions
                and all(isinstance(q, str) for q in new_questions)
            ):
                questions = new_questions
            new_message = parsed.get("message")
            if isinstance(new_message, str) and new_message:
                message = new_message
        except (json.JSONDecodeError, TypeError, AttributeError):
            pass
        # Growing context on purpose: every round re-sends the inputs on top of the
        # whole conversation so far, so each round costs more tokens than the last.
        messages += [
            AIMessage(content=response.content),
            HumanMessage(content=f"Re-read the original inputs and try again: {inputs_json}"),
        ]

    return {
        "status": "needs_more_info",
        "goal_name": None,
        "suggested_monthly_amount": req.monthly_recoverable,
        "projected_balances": prompt_input["projected_balances"],
        "questions": questions,
        "message": message,
    }


mount_a2a(app, _suggest_goal_a2a, build_agent_card(
    public_url=A2A_PUBLIC_URL,
    version=AGENT_VERSION,
    token_url=f"{IDP_BASE_URL.rstrip('/')}/oauth2/token",
    api_key_header=INBOUND_API_KEY_HEADER if INBOUND_API_KEY else None,
))


if __name__ == "__main__":
    # BIND_HOST defaults to all interfaces so containers (Docker, Agent Manager) stay
    # reachable; native/VM launches (start-demo.sh, systemd) set 127.0.0.1 so the port
    # isn't exposed on a public host.
    bind_host = os.environ.get("BIND_HOST", "0.0.0.0")  # noqa: S104
    logger.info("Starting Savings Goals agent on %s:8013 (IDP: %s)", bind_host, IDP_BASE_URL)
    uvicorn.run(app, host=bind_host, port=8013)
