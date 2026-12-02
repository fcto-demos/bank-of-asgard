"""Ministry of Finance — Tax Filing Agent.

DEPRECATED: replaced by the durable tax agent in durable-tax-agent/ (Ballerina on
Temporal), which the Coordinator calls and the demo scripts start. This single-call
version is no longer started, called or maintained; see tax-agent/README.md.

A deliberately *cross-organisation* agent: it is not part of Bank of Asgard. The bank's
Coordinator calls it with a token audienced for this service, carrying only the
aggregate deduction figures the citizen consented to share — never the underlying
transactions. See tax_rules.py for the arithmetic, which never goes near the LLM.

Structurally a sibling of savings-goals-agent/server.py (same bearer validation, same
gateway LLM construction); the interesting difference is what crosses the boundary.
"""

import json
import logging
import os
import time
from collections.abc import Iterator
from contextlib import contextmanager
from functools import cached_property
from pathlib import Path

import anthropic as _anthropic_sdk
import httpx
import jwt as pyjwt
import uvicorn
import yaml
from dotenv import load_dotenv
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI
from opentelemetry import baggage, propagate
from opentelemetry.context import attach, detach
from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import GEN_AI_CONVERSATION_ID
from traceloop.sdk.tracing import set_conversation_id
from pydantic import BaseModel, PrivateAttr
from starlette.middleware.base import BaseHTTPMiddleware

from audit_log import emit_token_event, register_actor_name, set_transaction
from gateway import GatewayTokenManager, GatewayBearerAuth, GatewayApiKeyAuth
from tax_rules import assess

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)
logger.warning(
    "tax-agent is DEPRECATED: the Coordinator calls the durable tax agent (durable-tax-agent/) "
    "instead, on the same port 8014. Don't run both."
)

IDP_BASE_URL = os.environ["IDP_BASE_URL"]
SSL_VERIFY = os.environ.get("SSL_VERIFY", "true").lower() != "false"
EXPECTED_AUDIENCE = os.environ["EXPECTED_AUDIENCE"]

# The resource label "tax_agent" (used as a destination in transactions-agent's
# service.py) and this service's own name both refer to the same real entity —
# register the synonym so they don't fragment into separate actors in the audit trail.
register_actor_name("tax-agent", "Tax Agent")


class GatewayChatAnthropic(ChatAnthropic):
    """ChatAnthropic subclass that injects gateway Bearer auth via a custom httpx client.

    ChatAnthropic builds its own internal httpx client and does not expose http_client
    as a constructor parameter (passing it gets silently absorbed into model_kwargs and
    never used). This subclass overrides _async_client to inject our gateway auth
    handler (bearer token refreshed on each request, or a static API key). Copied from
    savings-goals-agent/server.py's identical subclass.
    """

    _gw_auth: httpx.Auth = PrivateAttr()

    def __init__(self, *, gw_auth: httpx.Auth, **data):
        super().__init__(**data)
        self._gw_auth = gw_auth

    @cached_property
    def _async_client(self) -> _anthropic_sdk.AsyncAnthropic:
        http_client = httpx.AsyncClient(auth=self._gw_auth, verify=SSL_VERIFY)
        return _anthropic_sdk.AsyncAnthropic(**self._client_params, http_client=http_client)


# ── Bearer token validation (copied from savings-goals-agent/server.py — each service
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


def _audit_incoming_token(token: str, claims: dict, error: str | None = None) -> None:
    """validated_incoming once the token passed (or failed) this service's check. On a
    rejection the claims are unverified: who the token claims to be from, not who sent it."""
    emit_token_event(
        service="tax-agent", event="validated_incoming",
        origin=claims.get("sub") or "unknown-caller", destination="tax-agent",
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
        _audit_incoming_token(token, claims, f"{type(exc).__name__}: {exc}"[:200])
        raise
    _audit_incoming_token(token, claims)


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
    """Join the caller's trace and conversation for the rest of this request.

    The Coordinator sends W3C `traceparent` (so this agent's spans nest under its
    `invoke_agent Tax Agent` span) and `baggage` carrying gen_ai.conversation.id, which
    Traceloop then stamps on every span here. Both are optional: without them the
    request simply starts its own trace."""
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
    """Validates the Authorization header on every request. No SSE/streaming responses
    on this service, so BaseHTTPMiddleware (unlike the agencies MCP server) is fine here."""

    async def dispatch(self, request: Request, call_next):
        with _caller_trace_context(request):
            return await self._authenticate(request, call_next)

    async def _authenticate(self, request: Request, call_next):
        # Set from the header (not the body — the body isn't parsed yet at this point)
        # so _validate_token's audit event is tagged with the right transaction_id too.
        set_transaction(request.headers.get("x-transaction-id"))
        if request.url.path == "/health":
            return await call_next(request)
        auth = request.headers.get("authorization", "")
        if not auth.startswith("Bearer "):
            logger.warning("Request rejected — missing or invalid Authorization header")
            return JSONResponse({"error": "Unauthorized"}, status_code=401)
        token = auth[len("Bearer "):]
        try:
            _validate_token(token)
        except Exception as exc:
            logger.warning("Request rejected — token validation failed: %s", exc)
            return JSONResponse({"error": "Unauthorized"}, status_code=401)
        return await call_next(request)


# ── LLM construction — trimmed copy of savings-goals-agent/server.py's gateway logic.
# Always uses GATEWAY_BASE_URL (v1/unsecured): this service never sees raw user chat
# input, only structured aggregates, so it's not subject to the AI guardrails toggle. ──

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
    """Pick how this agent authenticates to the LLM gateway (same switch as
    savings-goals-agent/server.py): GATEWAY_AUTH_MODE=oauth (default) uses client
    credentials, GATEWAY_AUTH_MODE=apikey presents GATEWAY_API_KEY. An unknown mode or a
    missing key fails at startup rather than producing 401s on the first LLM call."""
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


TAX_SUMMARY_PROMPT = """You are the Tax Filing agent for the Kingdom of Asgard's Ministry of Finance.

You are given a completed assessment: gross income, the reliefs granted under the published
rules, total deductions, taxable income, tax before and after reliefs, and the estimated
saving. Every number has already been computed under the published rules — do not
recompute, adjust, or invent any figure. Quote them exactly as given.

Write a short, plain-language summary (4-6 sentences) for the citizen that:
- States which reliefs were applied and what they are worth in total.
- Gives the taxable income and the estimated tax saving, exactly as provided.
- Names any relief marked as needing evidence, and says receipts must be attached before filing.
- States the filing deadline.
- Is factual and neutral in tone — this is a government service, not a sales pitch.
  Never promise an outcome, and never advise the citizen how to reduce tax further.

Write figures as plain numbers with no currency symbol — the amounts are notional units
and attaching the wrong currency to a tax figure is worse than attaching none.

Respond with a raw JSON object: {"headline": str, "message": str}. No other text, and no
markdown code fences around it."""


def _parse_llm_json(content: str | list) -> dict:
    """Parse the model's JSON reply, tolerating a ```json fence around it.

    Models wrap structured replies in a fence often enough that treating it as a parse
    failure would silently downgrade every response to the fallback text. `content` is
    typed as a union because LangChain messages can carry content blocks rather than a
    plain string; anything but a string goes to the caller's fallback.
    """
    if not isinstance(content, str):
        raise TypeError(f"expected string content, got {type(content).__name__}")
    text = content.strip()
    if text.startswith("```"):
        # Drop the opening fence (with or without a language tag) and the closing one.
        text = text.split("\n", 1)[-1] if "\n" in text else ""
        if text.rstrip().endswith("```"):
            text = text.rstrip()[: -len("```")]
    parsed = json.loads(text)
    if not isinstance(parsed, dict):
        raise TypeError(f"expected a JSON object, got {type(parsed).__name__}")
    return parsed


class PrepareReturnRequest(BaseModel):
    """The whole payload the ministry receives.

    Note what is *absent*: no transaction list, no merchant names, no dates, no account
    identifiers. The bank classifies spend into the published relief categories on its
    own side and sends only per-category totals — the data-minimisation point the demo
    is built to make.
    """

    gross_income: float
    # Per-category qualifying spend, keyed by the buckets in tax_rules.RELIEF_RULES.
    qualifying_spend: dict[str, float]
    tax_id: str | None = None
    # Decoded server-side by the Coordinator from the user's OBO token (never LLM-supplied)
    # — ties this call back to whose consented data is being delegated, for audit purposes.
    user_sub: str | None = None
    # The Coordinator's per-turn ID, for the audit log. Tracing doesn't use it — see
    # _caller_trace_context.
    transaction_id: str | None = None


app = FastAPI(title="Ministry of Finance — Tax Filing Agent", version="1.0.0")
app.add_middleware(BearerAuthMiddleware)


@app.get("/health")
async def health():
    return {"status": "healthy"}


@app.post("/prepare-return")
async def prepare_return(req: PrepareReturnRequest):
    set_transaction(req.transaction_id)

    assessment = assess(req.gross_income, req.qualifying_spend)

    logger.info(
        "Preparing return — user_sub=%r tax_id=%r categories=%s total_deductions=%.2f",
        req.user_sub, req.tax_id, sorted(req.qualifying_spend), assessment["total_deductions"],
    )

    response = await llm.ainvoke([
        SystemMessage(content=TAX_SUMMARY_PROMPT),
        HumanMessage(content=json.dumps(assessment)),
    ])
    try:
        parsed = _parse_llm_json(response.content)
        headline = parsed.get("headline", "Draft tax return prepared")
        message = parsed.get("message", response.content)
    except (json.JSONDecodeError, TypeError, AttributeError) as exc:
        logger.warning("Could not parse LLM reply as JSON (%s) — using raw text", exc)
        headline = "Draft tax return prepared"
        message = response.content

    return {
        "headline": headline,
        "message": message,
        "assessment": assessment,
        "reference": f"ASG-{assessment['tax_year']}-DRAFT",
    }


if __name__ == "__main__":
    # BIND_HOST defaults to all interfaces so containers (Docker, Agent Manager) stay
    # reachable; native/VM launches (start-demo.sh, systemd) set 127.0.0.1 so the port
    # isn't exposed on a public host.
    bind_host = os.environ.get("BIND_HOST", "0.0.0.0")  # noqa: S104
    logger.info("Starting Tax Filing agent on %s:8014 (IDP: %s)", bind_host, IDP_BASE_URL)
    uvicorn.run(app, host=bind_host, port=8014)
