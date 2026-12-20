import asyncio
import hashlib
import itertools
import json
import logging
import os
import time
from contextvars import ContextVar
from pathlib import Path
from typing import Any

import httpx
from cachetools import TTLCache

from app.audit_log import emit_token_event
from auth.auth_manager import AutogenAuthManager, _act_sub, _jwt_claims
from auth.models import AuthConfig, OAuthTokenType

logger = logging.getLogger(__name__)


class GatewayTokenManager:
    """Fetches and caches an OAuth2 client-credentials token for the WSO2 API Gateway."""

    def __init__(
        self,
        token_endpoint: str,
        client_id: str,
        client_secret: str,
        scope: str | None = None,
        ssl_verify: bool = True,
    ):
        self._token_endpoint = token_endpoint
        self._client_id = client_id
        self._client_secret = client_secret
        self._scope = scope
        self._ssl_verify = ssl_verify
        self._token: str | None = None
        self._expires_at: float = 0.0
        self._lock = asyncio.Lock()

    @property
    def cached_token(self) -> str | None:
        """Return the in-memory cached token without triggering a refresh."""
        return self._token

    async def get_token(self) -> str:
        async with self._lock:
            if self._token and time.monotonic() < self._expires_at:
                emit_token_event(
                    service="transactions-agent", event="cache_hit",
                    origin="transactions-agent", destination="choreo-gateway",
                    access_token=self._token, kind="GATEWAY",
                    client_id=self._client_id, resource="llm_gateway",
                    requested_by=self._client_id,
                )
                return self._token
            data: dict = {"grant_type": "client_credentials"}
            if self._scope:
                data["scope"] = self._scope
            logger.info(
                "Requesting client-credentials token from %s (client_id=%s)",
                self._token_endpoint, self._client_id,
            )
            emit_token_event(
                service="transactions-agent", event="gateway_token_fetch",
                origin="transactions-agent", destination="choreo-gateway",
                grant_type="client_credentials", kind="GATEWAY",
                client_id=self._client_id, resource="llm_gateway",
                requested_by=self._client_id,
            )
            async with httpx.AsyncClient(verify=self._ssl_verify) as client:
                resp = await client.post(
                    self._token_endpoint,
                    data=data,
                    auth=(self._client_id, self._client_secret),
                )
                if not resp.is_success:
                    logger.error(
                        "Token request failed: %s %s — body: %s",
                        resp.status_code, resp.reason_phrase, resp.text,
                    )
                resp.raise_for_status()
                token_data = resp.json()
            self._token = token_data["access_token"]
            self._expires_at = time.monotonic() + token_data.get("expires_in", 3600) - 30
            logger.info(
                "Gateway access token refreshed (expires in %ss)",
                token_data.get("expires_in", 3600),
            )
            emit_token_event(
                service="transactions-agent", event="gateway_token_fresh",
                origin="choreo-gateway", destination="transactions-agent",
                access_token=self._token, grant_type="client_credentials", kind="GATEWAY",
                client_id=self._client_id, resource="llm_gateway",
                requested_by=self._client_id,
                # self._expires_at is a monotonic-clock deadline, not a real epoch — derive
                # a proper wall-clock exp for the audit record instead of logging that.
                exp=int(time.time() + token_data.get("expires_in", 3600) - 30),
            )
            return self._token


MESSAGE_KIND_HEADER = "x-boa-message"


def message_kind(body: bytes | str | None) -> str:
    """What the last message of an LLM request is, for the gateway's guardrails:

      user-text       plain text — what the user typed (Anthropic/OpenAI string content)
      tool-result     a tool's output handed back to the model (Anthropic tool_result
                      blocks, an OpenAI "tool" message, a Bedrock toolResult)
      content-blocks  anything else in block form, e.g. strands sending typed text as
                      [{"type": "text", ...}]

    Guardrails that read the last message's text (semantic-prompt-guard, content safety)
    can only read a string — on anything else they reject the whole request. The gateway
    runs them only on user-text, via an executionCondition on this header (see
    gateway-setup/resources.json), so tool follow-ups in an agent loop get through.
    """
    try:
        data = json.loads(body or b"")
        last = data["messages"][-1]
    except (ValueError, KeyError, IndexError, TypeError):
        return "content-blocks"
    content = last.get("content") if isinstance(last, dict) else None
    if isinstance(last, dict) and last.get("role") == "tool":
        return "tool-result"
    if isinstance(content, str):
        return "user-text"
    blocks = content if isinstance(content, list) else []
    if any(isinstance(b, dict) and (b.get("type") == "tool_result" or "toolResult" in b) for b in blocks):
        return "tool-result"
    return "content-blocks"


# LLM_REQUEST_LOG — debugging prompt-cache misses. Anthropic's prompt cache matches the
# exact bytes of the request's prefix (tools -> system -> messages), so a miss means some
# part of it changed between calls. Off (default) | hashes | full:
#   hashes  one log line per LLM request: a fingerprint of the tools, the system prompt
#           and each message, plus a running fingerprint of the prefix up to each message.
#           Two requests share a cacheable prefix exactly as far as their running
#           fingerprints agree.
#   full    the same, and each request body saved as-is to .demo-logs/llm-requests/
#           (gitignored) for a byte-level diff. The bodies hold the conversation,
#           customer data included: local debugging only.
#   Read per request, not at import: the services load .env after importing this module.
_REQUEST_DIR = Path(__file__).resolve().parents[2] / ".demo-logs" / "llm-requests"
_request_seq = itertools.count(1)


def _fingerprint(value: Any) -> str:
    """8 hex chars over the value's JSON as parsed (key order kept, compact)."""
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()[:8]


def log_request_fingerprint(body: bytes | None) -> None:
    """Log what an LLM request carries, in prompt-cache order (see _REQUEST_LOG)."""
    mode = os.environ.get("LLM_REQUEST_LOG", "").strip().lower()
    if mode not in ("hashes", "full") or not body:
        return
    seq = next(_request_seq)
    try:
        data = json.loads(body)
    except ValueError:
        logger.info("[llm-request #%d] %d bytes, not JSON", seq, len(body))
        return
    running = hashlib.sha256()
    parts = []
    for label, value in (("tools", data.get("tools")), ("system", data.get("system"))):
        running.update(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())
        parts.append(f"{label}={_fingerprint(value)}")
    messages = data.get("messages") or []
    for i, msg in enumerate(messages):
        running.update(json.dumps(msg, ensure_ascii=False, separators=(",", ":")).encode())
        role = (msg.get("role") or "?")[0] if isinstance(msg, dict) else "?"
        parts.append(f"{i}:{role}={_fingerprint(msg)}/{running.hexdigest()[:8]}")
    logger.info(
        "[llm-request #%d] %d bytes, %d messages, top-level keys %s | %s",
        seq, len(body), len(messages), sorted(data), " ".join(parts),
    )
    if mode == "full":
        _REQUEST_DIR.mkdir(parents=True, exist_ok=True)
        (_REQUEST_DIR / f"{int(time.time())}-{seq:04d}.json").write_bytes(body)


class GatewayBearerAuth(httpx.Auth):
    """httpx auth handler that injects a fresh gateway token on every LLM request."""

    requires_request_body = True  # message_kind() reads the body

    def __init__(self, token_manager: GatewayTokenManager):
        self._manager = token_manager

    async def auth_headers(self) -> dict[str, str]:
        """The headers to present to the gateway, refreshing the token if needed."""
        return {"Authorization": f"Bearer {await self._manager.get_token()}"}

    def cached_auth_headers(self) -> dict[str, str]:
        """Same as auth_headers() without a refresh — for callers off the event loop."""
        token = self._manager.cached_token
        return {"Authorization": f"Bearer {token}"} if token else {}

    async def async_auth_flow(self, request):
        token = await self._manager.get_token()
        request.headers["Authorization"] = f"Bearer {token}"
        request.headers[MESSAGE_KIND_HEADER] = message_kind(request.content)
        log_request_fingerprint(request.content)
        # The actual LLM call this token authenticates — without this, the trail shows
        # tokens being minted/cached but never makes the real request they were for
        # visible (every chat turn and every sub-agent's own LLM call goes through here).
        emit_token_event(
            service="transactions-agent", event="llm_call",
            origin="transactions-agent", destination="choreo-gateway",
            access_token=token, resource="llm_gateway", requested_by="transactions-agent",
        )
        yield request


class GatewayApiKeyAuth(httpx.Auth):
    """httpx auth handler that injects a static gateway API key on every LLM request.

    The alternative to GatewayBearerAuth for gateways that issue API keys per LLM proxy
    (the WSO2 AI Gateway's default, see gateway-setup/). Copied from
    savings-goals-agent/gateway.py. The key itself is never logged — audit_log
    fingerprints it the same way it does a token.
    """

    requires_request_body = True  # message_kind() reads the body

    def __init__(self, api_key: str, header_name: str = "X-API-Key"):
        self._api_key = api_key
        self._header_name = header_name

    async def auth_headers(self) -> dict[str, str]:
        return {self._header_name: self._api_key}

    def cached_auth_headers(self) -> dict[str, str]:
        return {self._header_name: self._api_key}

    async def async_auth_flow(self, request):
        request.headers[self._header_name] = self._api_key
        request.headers[MESSAGE_KIND_HEADER] = message_kind(request.content)
        log_request_fingerprint(request.content)
        emit_token_event(
            service="transactions-agent", event="llm_call",
            origin="transactions-agent", destination="choreo-gateway",
            access_token=self._api_key, kind="API_KEY",
            resource="llm_gateway", requested_by="transactions-agent",
        )
        yield request


# The chat session's auth manager, holding the user's OBO tokens once they consented to a
# tool. Set per WebSocket session (set_llm_identity); a ContextVar follows the turn into
# its tasks and in-process sub-agents, so each LLM call finds its own session's user.
_llm_identity: ContextVar[AutogenAuthManager | None] = ContextVar("llm_identity", default=None)

# Leeway before a token's exp: a token about to expire isn't sent.
_EXPIRY_MARGIN_S = 60


def set_llm_identity(manager: AutogenAuthManager | None) -> None:
    """Who the current session's LLM calls are made for (GATEWAY_AUTH_MODE=identity)."""
    _llm_identity.set(manager)


def _valid_for(token: str) -> float:
    """Seconds until the token's exp, minus the margin (<= 0: don't use it)."""
    exp = _jwt_claims(token).get("exp")
    return (exp - time.time() - _EXPIRY_MARGIN_S) if isinstance(exp, (int, float)) else 0.0


class LlmIdentity:
    """Who an LLM call is made for (GATEWAY_AUTH_MODE=identity), so the gateway's analytics
    record it:

      - no user yet (or no consent yet): the agent's own token — sub = the agent;
      - once the user consented to a tool: the OBO token the session holds, exchanged at the
        IdP for the gateway's audience — sub = the user, act.sub = the agent.

    The exchanged token is cached until it expires, which is when the OBO token expires. It
    never starts a consent flow: calling the LLM is the agent's own right (the gateway checks
    the `aud`), the user is only who it is attributed to. A refused exchange falls back to
    the agent token, and that subject isn't retried for a few minutes. One instance serves
    both gateway endpoints, so a user's token is exchanged once, not once per endpoint.
    """

    def __init__(self, agent_manager: AutogenAuthManager, audience: str, ssl_verify: bool = True):
        self._agent = agent_manager
        self._audience = audience
        self._ssl_verify = ssl_verify
        self._agent_config = AuthConfig(scopes=[], token_type=OAuthTokenType.AGENT_TOKEN, resource="llm_gateway")
        # Keyed by a hash of the subject (OBO) token, never the token itself.
        self._exchanged: TTLCache[str, str] = TTLCache(maxsize=1000, ttl=3600)
        self._refused: TTLCache[str, bool] = TTLCache(maxsize=1000, ttl=300)
        self._lock = asyncio.Lock()

    async def _agent_token(self) -> str:
        token = await self._agent.get_oauth_token(self._agent_config)
        if token and _valid_for(token.access_token) <= 0:
            self._agent.forget_token(self._agent_config)  # cached past its exp: fetch a new one
            token = await self._agent.get_oauth_token(self._agent_config)
        if not token:
            raise RuntimeError("could not get the agent's token for the LLM gateway")
        return token.access_token

    async def _exchanged_token(self, subject: str) -> str | None:
        key = hashlib.sha256(subject.encode()).hexdigest()
        async with self._lock:  # one exchange per subject, however many calls wait on it
            cached = self._exchanged.get(key)
            if cached and _valid_for(cached) > 0:
                return cached
            if key in self._refused:
                return None
            token = await self._agent.exchange_token(
                subject, await self._agent_token(), self._audience, ssl_verify=self._ssl_verify)
            if token:
                self._exchanged[key] = token
            else:
                self._refused[key] = True
            return token

    async def token(self) -> tuple[str, str]:
        """(token, its kind) for the current session's next LLM call."""
        session = _llm_identity.get()
        subject = session.current_obo_token(_EXPIRY_MARGIN_S) if session else None
        if subject:
            exchanged = await self._exchanged_token(subject)
            if exchanged:
                return exchanged, "EXCHANGED_TOKEN"
        return await self._agent_token(), "AGENT_TOKEN"


class IdentityTokenAuth(httpx.Auth):
    """httpx auth handler for one gateway endpoint in GATEWAY_AUTH_MODE=identity: the token
    LlmIdentity chooses, in Authorization, plus the endpoint's API key when one is set.

    The key names the calling application: the WSO2 AI Gateway knows an application only
    through the key it issued, so a token alone reaches the analytics without one. A gateway
    in mixed mode checks the key on every request and the token whenever one is present.
    Without a key, the Anthropic SDK's placeholder x-api-key header is removed instead, so it
    can't pass for one (header names are case-insensitive: x-api-key is X-API-Key).
    """

    requires_request_body = True  # message_kind() reads the body

    def __init__(self, identity: LlmIdentity, api_key: str | None = None, header_name: str = "X-API-Key"):
        self._identity = identity
        self._api_key = api_key
        self._header_name = header_name

    async def auth_headers(self) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {(await self._identity.token())[0]}"}
        if self._api_key:
            headers[self._header_name] = self._api_key
        return headers

    def cached_auth_headers(self) -> dict[str, str]:
        return {}  # chooses per session and call: nothing to hand out off the event loop

    async def async_auth_flow(self, request):
        token, kind = await self._identity.token()
        if "x-api-key" in request.headers:
            del request.headers["x-api-key"]
        if self._api_key:
            request.headers[self._header_name] = self._api_key
        request.headers["Authorization"] = f"Bearer {token}"
        request.headers[MESSAGE_KIND_HEADER] = message_kind(request.content)
        log_request_fingerprint(request.content)
        claims = _jwt_claims(token)
        emit_token_event(
            service="transactions-agent", event="llm_call",
            origin="transactions-agent", destination="choreo-gateway",
            access_token=token, kind=kind, resource="llm_gateway", requested_by="transactions-agent",
            sub=claims.get("sub"), act=_act_sub(claims),
        )
        yield request


GatewayAuth = GatewayBearerAuth | GatewayApiKeyAuth | IdentityTokenAuth


def build_gateway_auths(
    ssl_verify: bool = True, agent_manager: AutogenAuthManager | None = None,
) -> tuple[GatewayAuth, GatewayAuth]:
    """(v1 auth, v2 auth) for the two gateway endpoints, per GATEWAY_AUTH_MODE.

    oauth (default): one client-credentials token manager shared by both endpoints.
    apikey: GATEWAY_API_KEY for v1 and GATEWAY_API_KEY_SECURED for v2 — the WSO2 AI
    Gateway issues keys per LLM proxy, so the two endpoints usually need different keys.
    GATEWAY_API_KEY_SECURED falls back to GATEWAY_API_KEY for gateways with one key for
    both. A missing key or unknown mode fails at startup, not on the first LLM call.
    identity: the agent's own token, or a token exchanged from the session user's OBO token
    (LlmIdentity), for the audience LLM_GATEWAY_AUDIENCE (default llm_gateway), together with
    the same API keys as apikey mode, which name the application at the gateway. The keys
    are optional here: a gateway that checks only tokens doesn't need them. Needs
    agent_manager: the agent's process-wide auth manager (no consent handler).
    """
    mode = os.environ.get("GATEWAY_AUTH_MODE", "oauth").strip().lower()
    if mode == "identity":
        if agent_manager is None:
            raise ValueError("GATEWAY_AUTH_MODE=identity is only supported by the langchain agent.")
        audience = os.environ.get("LLM_GATEWAY_AUDIENCE", "").strip() or "llm_gateway"
        identity = LlmIdentity(agent_manager, audience, ssl_verify=ssl_verify)
        api_key = os.environ.get("GATEWAY_API_KEY") or None
        api_key_secured = os.environ.get("GATEWAY_API_KEY_SECURED") or api_key
        header_name = os.environ.get("GATEWAY_API_KEY_HEADER", "X-API-Key")
        if api_key:
            logger.info("Gateway auth: caller identity (agent token, or exchanged for audience %r) "
                        "+ API key (header %r)", audience, header_name)
        else:
            logger.warning("Gateway auth: caller identity (agent token, or exchanged for audience %r), "
                           "no API key — GATEWAY_API_KEY is unset, so the gateway can't tell which "
                           "application calls (and refuses the call in mixed mode)", audience)
        return (IdentityTokenAuth(identity, api_key, header_name),
                IdentityTokenAuth(identity, api_key_secured, header_name))
    if mode == "apikey":
        api_key = os.environ.get("GATEWAY_API_KEY")
        if not api_key:
            raise ValueError(
                "GATEWAY_AUTH_MODE=apikey but GATEWAY_API_KEY is not set — "
                "set the key, or use GATEWAY_AUTH_MODE=oauth."
            )
        api_key_secured = os.environ.get("GATEWAY_API_KEY_SECURED") or api_key
        header_name = os.environ.get("GATEWAY_API_KEY_HEADER", "X-API-Key")
        logger.info("Gateway auth: API key (header %r)", header_name)
        return (GatewayApiKeyAuth(api_key, header_name=header_name),
                GatewayApiKeyAuth(api_key_secured, header_name=header_name))
    if mode != "oauth":
        raise ValueError(
            f"GATEWAY_AUTH_MODE={mode!r} is not recognised — use 'oauth', 'apikey' or 'identity'."
        )
    logger.info("Gateway auth: OAuth2 client credentials")
    auth = GatewayBearerAuth(GatewayTokenManager(
        token_endpoint=os.environ["GATEWAY_TOKEN_ENDPOINT"],
        client_id=os.environ["GATEWAY_CLIENT_ID"],
        client_secret=os.environ["GATEWAY_CLIENT_SECRET"],
        ssl_verify=ssl_verify,
    ))
    return auth, auth


_GUARDRAIL_DEFAULT_MESSAGE = "Your request was blocked by an AI guardrail policy."


def guardrail_reason(status: int, body: Any) -> str | None:
    """The user-facing reason when a gateway response is an AI guardrail block, else None.

    APIM 4.x guardrails answer 446. The WSO2 AI Gateway's guardrail policies have no fixed
    status; they answer a 4xx whose body is {"message": {"action": "GUARDRAIL_INTERVENED",
    "actionReason": ...}} — so the body is the signal there, whatever the status.
    `body` is the parsed JSON when the caller has it, else the raw text.
    """
    data = body
    if isinstance(body, (str, bytes)):
        try:
            data = json.loads(body)
        except ValueError:
            data = None
    message = None
    if isinstance(data, dict):
        message = data.get("message") or data.get("description") or data.get("detail")
    intervened = isinstance(message, dict) and message.get("action") == "GUARDRAIL_INTERVENED"
    if status != 446 and not (400 <= status < 500 and intervened):
        return None
    if isinstance(message, dict):
        message = message.get("actionReason") or message.get("action")
    if isinstance(message, str) and message:
        return message
    return (body if isinstance(body, str) and body else None) or _GUARDRAIL_DEFAULT_MESSAGE
