import asyncio
import base64
import inspect
import json
import logging
import secrets
import time
from typing import Awaitable, Callable, Dict, List, Optional, Tuple, get_type_hints

import httpx

from .models import AuthConfig, AuthRequestMessage, OAuthTokenType
from .token_manager import DEFAULT_TOKEN_STORE_MAX_SIZE, DEFAULT_TOKEN_STORE_TTL, TokenManager

from asgardeo.models import AsgardeoConfig, OAuthToken
from asgardeo_ai.agent_auth_manager import AgentAuthManager
from asgardeo_ai import AgentConfig

from app.audit_log import emit_token_event, friendly

logger = logging.getLogger(__name__)


def _jwt_claims(access_token: str) -> dict:
    """Decode JWT payload without signature verification — for logging only."""
    try:
        payload = access_token.split('.')[1]
        payload += '=' * (4 - len(payload) % 4)
        return json.loads(base64.urlsafe_b64decode(payload))
    except Exception:
        return {}


def _act_sub(claims: dict) -> Optional[str]:
    """Extract the actor's sub from an `act` claim (e.g. {"sub": "<agent_id>"}) and
    resolve it to a canonical actor name — the actor is always an agent identity, never
    an end user, so this is safe/consistent with how sub/requested_by are handled."""
    act = claims.get("act")
    if not isinstance(act, dict):
        return None
    return friendly(act.get("sub"))


# Configuration constants
DEFAULT_AUTHORIZATION_TIMEOUT = 300  # 5 minutes in seconds
# RFC 8693 identifiers (not secrets).
TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange"  # noqa: S105
ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token"  # noqa: S105


class AutogenAuthManager:
    """Main authentication manager for handling OAuth flows and token management.

    This class manages both agent-based authentication and On-Behalf-Of (OBO) token flows,
    with support for token caching, refresh, and authorization callback handling.
    """

    def __init__(
        self,
        config: AsgardeoConfig,
        agent_config: AgentConfig,
        message_handler: Optional[Callable[[AuthRequestMessage], Awaitable[None]]] = None,
        token_store_maxsize: int = DEFAULT_TOKEN_STORE_MAX_SIZE,
        token_store_ttl: int = DEFAULT_TOKEN_STORE_TTL,
        authorization_timeout: int = DEFAULT_AUTHORIZATION_TIMEOUT,
    ):
        """Initialize the authentication manager.

        Args:
            config: Asgardeo configuration
            agent_config: Agent-specific configuration
            message_handler: Optional handler for authorization request messages
            token_store_maxsize: Maximum size of token cache
            token_store_ttl: Token cache TTL in seconds
            authorization_timeout: Timeout for authorization flows in seconds
        """
        self.authorization_timeout = authorization_timeout
        self._pending_auths: Dict[str, Tuple[List[str], str, asyncio.Future, str]] = {}
        # De-duplicates concurrent get_oauth_token() calls for the same (token_type,
        # resource, scopes) — without this, two tools awaiting the same uncached token
        # in parallel (e.g. via asyncio.gather) would each trigger their own OBO/PKCE
        # flow, sending two AuthRequestMessages over one WebSocket; only one ever
        # resolves and the other hangs forever.
        self._inflight_fetches: Dict[tuple, asyncio.Task] = {}
        self._message_handler = message_handler
        self._token_manager = TokenManager(
            maxsize=token_store_maxsize,
            ttl=token_store_ttl
        )

        self._config = config
        self._agent_config = agent_config

        self.agent_auth_manager = AgentAuthManager(
            config=config,
            agent_config=agent_config,
        )

        self.agent_token: Optional[OAuthToken] = None
        self._validate()

    # Public API methods
    async def get_oauth_token(self, config: AuthConfig) -> Optional[OAuthToken]:
        """Get an OAuth token based on the provided configuration.

        Args:
            config: Authentication configuration specifying token type and scopes

        Returns:
            OAuth token if successful, None otherwise

        Raises:
            ValueError: For unsupported token types
        """
        # Check cache first
        token = self._token_manager.get_token(config)

        if token:
            claims = _jwt_claims(token.access_token)
            logger.info(
                "[TOKEN CACHE HIT] type=%s resource=%s aud=%r sub=%r exp=%s",
                config.token_type.name, config.resource,
                claims.get("aud"), claims.get("sub"), claims.get("exp"),
            )
            emit_token_event(
                service="transactions-agent", event="cache_hit",
                origin=self._agent_config.agent_id, destination=config.resource,
                access_token=token.access_token, kind=config.token_type.name,
                client_id=self._config.client_id, resource=config.resource,
                requested_by=self._agent_config.agent_id,
                sub=claims.get("sub"), aud=claims.get("aud"), exp=claims.get("exp"),
            )
            return token

        # De-dupe concurrent fetches for the same config — share one in-flight fetch
        # instead of each concurrent caller starting its own OBO/PKCE flow.
        key = (config.token_type, config.resource, tuple(config.scopes))
        existing = self._inflight_fetches.get(key)
        if existing:
            logger.info(
                "[TOKEN FETCH] type=%s resource=%s — awaiting an already in-flight "
                "fetch from a concurrent caller",
                config.token_type.name, config.resource,
            )
            emit_token_event(
                service="transactions-agent", event="dedupe_wait",
                origin=self._agent_config.agent_id, destination=config.resource,
                kind=config.token_type.name, client_id=self._config.client_id,
                resource=config.resource, requested_by=self._agent_config.agent_id,
            )
            return await existing

        logger.info(
            "[TOKEN FETCH] type=%s resource=%s scopes=%s",
            config.token_type.name, config.resource, config.scopes,
        )

        async def _do_fetch() -> Optional[OAuthToken]:
            if config.token_type == OAuthTokenType.OBO_TOKEN:
                return await self._fetch_obo_token(config)
            elif config.token_type == OAuthTokenType.AGENT_TOKEN:
                return await self._fetch_agent_token(config)
            else:
                raise ValueError(f"Unsupported token type: {config.token_type}")

        task = asyncio.ensure_future(_do_fetch())
        self._inflight_fetches[key] = task
        try:
            token = await task
        finally:
            self._inflight_fetches.pop(key, None)

        # Cache the token
        if token:
            claims = _jwt_claims(token.access_token)
            logger.info(
                "[TOKEN FRESH] type=%s resource=%s aud=%r sub=%r exp=%s",
                config.token_type.name, config.resource,
                claims.get("aud"), claims.get("sub"), claims.get("exp"),
            )
            emit_token_event(
                service="transactions-agent", event="fresh",
                origin=self._agent_config.agent_id, destination=config.resource,
                access_token=token.access_token, kind=config.token_type.name,
                client_id=self._config.client_id, resource=config.resource,
                requested_by=self._agent_config.agent_id,
                sub=claims.get("sub"), act=_act_sub(claims), aud=claims.get("aud"),
                exp=claims.get("exp"),
            )
            self._token_manager.add_token(config, token)

        return token

    def current_obo_token(self, margin_s: int = 60) -> Optional[str]:
        """The user's delegation this session already holds: the cached OBO access token that
        expires last, if it is still valid for at least margin_s seconds. Never starts a
        consent flow — None when the user hasn't consented to anything (yet)."""
        best: Optional[str] = None
        best_exp = time.time() + margin_s
        for token in self._token_manager.tokens(OAuthTokenType.OBO_TOKEN):
            exp = _jwt_claims(token.access_token).get("exp")
            if isinstance(exp, (int, float)) and exp > best_exp:
                best, best_exp = token.access_token, exp
        return best

    async def exchange_token(self, subject_token: str, actor_token: str, audience: str,
                             ssl_verify: bool = True) -> Optional[str]:
        """RFC 8693 token exchange at the IdP: the user's delegation (subject_token, an OBO
        token) and this agent's own token (actor_token) for an access token for `audience`.
        The IdP keeps the subject's identity (sub = user, act.sub = agent, user claims) and
        expiry, and narrows `aud` to the audience, which must be one configured on this app.
        No scope is requested: the IdP only narrows scopes, and the audience is what the
        target checks. The asgardeo SDK has no exchange call, so this is a plain POST.

        Returns the new access token, or None when the IdP refuses (logged, and audited as
        token_exchange_failed) — the caller decides what to fall back to."""
        subject = _jwt_claims(subject_token)
        common: dict = dict(
            service="transactions-agent", grant_type=TOKEN_EXCHANGE_GRANT,
            client_id=self._config.client_id, resource=audience,
            requested_by=self._agent_config.agent_id,
        )
        emit_token_event(
            event="token_exchange_initiated", origin=self._agent_config.agent_id, destination="IS",
            access_token=subject_token, kind="OBO_TOKEN",
            sub=subject.get("sub"), act=_act_sub(subject), **common,
        )
        data = {
            "grant_type": TOKEN_EXCHANGE_GRANT,
            "client_id": self._config.client_id,
            "subject_token": subject_token,
            "subject_token_type": ACCESS_TOKEN_TYPE,
            "actor_token": actor_token,
            "actor_token_type": ACCESS_TOKEN_TYPE,
            "requested_token_type": ACCESS_TOKEN_TYPE,
            "audience": audience,
        }
        error: str
        try:
            async with httpx.AsyncClient(verify=ssl_verify, timeout=15) as client:
                resp = await client.post(f"{self._config.base_url.rstrip('/')}/oauth2/token", data=data)
            body = resp.json() if resp.status_code == 200 else None
        except (httpx.HTTPError, ValueError) as e:
            error = f"{type(e).__name__}: {e}"
        else:
            token = body.get("access_token") if isinstance(body, dict) else None
            if isinstance(token, str) and token:
                claims = _jwt_claims(token)
                logger.info(
                    "[TOKEN EXCHANGED] audience=%s aud=%r sub=%r act=%r exp=%s",
                    audience, claims.get("aud"), claims.get("sub"), claims.get("act"), claims.get("exp"),
                )
                emit_token_event(
                    event="token_exchanged", origin="IS", destination=self._agent_config.agent_id,
                    access_token=token, kind="EXCHANGED_TOKEN",
                    sub=claims.get("sub"), act=_act_sub(claims), aud=claims.get("aud"),
                    exp=claims.get("exp"), **common,
                )
                return token
            # An error answer carries no token, only the IdP's reason.
            error = f"{resp.status_code} {resp.text[:300]}"
        logger.warning("Token exchange for audience %s failed: %s", audience, error)
        emit_token_event(
            event="token_exchange_failed", origin="IS", destination=self._agent_config.agent_id,
            kind="OBO_TOKEN", success=False, error=error, **common,
        )
        return None

    def forget_token(self, config: AuthConfig) -> None:
        """Drop the cached token for `config`, so the next get_oauth_token() fetches a new
        one — for an OBO token, through a fresh consent prompt."""
        self._token_manager.remove_token(config)

    async def process_callback(self, state: str, code: str) -> OAuthToken:
        """Process OAuth authorization callback.

        Args:
            state: OAuth state parameter
            code: Authorization code from OAuth provider

        Returns:
            OAuth token obtained from the authorization code

        Raises:
            ValueError: If state is invalid or authorization failed
        """
        auth_data = self._pending_auths.pop(state, None)
        if not auth_data:
            logger.error(f"No pending authorization for state: {state}")
            raise ValueError("Invalid state or no pending authorization")

        scopes, resource, future, code_verifier = auth_data

        if future.done():
            logger.error(f"Authorization already completed for state: {state}")
            raise ValueError("Authorization already completed")

        try:
            config = AuthConfig(scopes=scopes, token_type=OAuthTokenType.OBO_TOKEN, resource=resource)
            token = await self._fetch_oauth_token(config, code=code, code_verifier=code_verifier)
            future.set_result(token)
            logger.info(f"Successfully obtained OBO token for scopes: {scopes}")
            return token
        except Exception as e:
            future.set_exception(e)
            logger.error(f"Error processing authorization callback: {e}")
            raise

    def get_message_handler(self) -> Optional[Callable[[AuthRequestMessage], Awaitable[None]]]:
        """Get the registered message handler.

        Returns:
            Message handler function if registered, None otherwise
        """
        return self._message_handler

    # Private helper methods
    def _validate(self) -> None:
        """Validate the configuration and components."""
        self._validate_message_handler()

    def _validate_message_handler(self) -> None:
        """Validate the message handler if provided."""
        if not self._message_handler:
            return

        if not callable(self._message_handler):
            raise TypeError("message_handler must be callable")

        if not inspect.iscoroutinefunction(self._message_handler):
            raise TypeError("message_handler must be an async function")

        signature = inspect.signature(self._message_handler)
        params = list(signature.parameters.values())

        if len(params) != 1:
            raise TypeError("message_handler must accept exactly one parameter")

        param_type = get_type_hints(self._message_handler).get(params[0].name)
        if param_type != AuthRequestMessage:
            raise TypeError(f"message_handler parameter must be of type AuthRequestMessage, not {param_type}")

    async def _ensure_agent_token(self) -> OAuthToken:
        """Ensure agent token is available, fetch if not present."""
        if self.agent_token is None:
            self.agent_token = await self._fetch_agent_token()
        return self.agent_token

    async def _fetch_agent_token(self, config: Optional[AuthConfig] = None) -> OAuthToken:
        """Fetch an agent token using agent credentials.

        Despite the AGENT_TOKEN name, this is not a client_credentials grant:
        asgardeo_ai.AgentAuthManager.get_agent_token authenticates the agent via
        Asgardeo's Native Auth API (agent_id/agent_secret presented as a
        username/password authenticator), which yields an authorization code, then
        redeems that code via the standard authorization_code grant with PKCE. This
        agent's AsgardeoConfig carries no client_secret, so the code exchange itself is
        authenticated by the PKCE code_verifier alone (public client), not a secret.

        get_agent_token() is a single opaque call into that library — we can't hook its
        internal steps — so `initiated` is emitted just before it and `completed` /
        `agent_token_fetch` back-to-back once it succeeds, in the order those steps
        actually occur, purely to make the mechanism visible on the token-flow page
        instead of collapsing it into one hop. If it fails, a single failed
        `agent_native_auth_failed` hop is emitted instead, so the page never shows a
        completed auth that didn't happen.

        Args:
            config: Optional authentication configuration for scopes

        Returns:
            Agent OAuth token
        """
        scopes = config.scopes if config else []
        common = dict(
            service="transactions-agent", grant_type="authorization_code", kind="AGENT_TOKEN",
            client_id=self._config.client_id,
            resource=config.resource if config else "obo_actor_token",
            requested_by=self._agent_config.agent_id,
        )
        emit_token_event(
            event="agent_native_auth_initiated",
            origin=self._agent_config.agent_id, destination="IS",
            **common,
        )
        try:
            agent_token = await self.agent_auth_manager.get_agent_token(scopes)
        except Exception as e:
            emit_token_event(
                event="agent_native_auth_failed",
                origin="IS", destination=self._agent_config.agent_id,
                success=False, error=f"{type(e).__name__}: {e}",
                **common,
            )
            raise
        emit_token_event(
            event="agent_native_auth_completed",
            origin="IS", destination=self._agent_config.agent_id,
            **common,
        )
        emit_token_event(
            event="agent_token_fetch",
            origin=self._agent_config.agent_id, destination="IS",
            **common,
        )
        # TODO: remove before production
        logger.warning(
            "DEBUG AGENT token (resource=%s): %s", common["resource"], agent_token.access_token
        )
        return agent_token

    async def _fetch_oauth_token(
        self,
        config: AuthConfig,
        code: Optional[str] = None,
        code_verifier: Optional[str] = None
    ) -> OAuthToken:
        """Fetch OAuth token based on the token type.

        Args:
            config: Authentication configuration
            code: Authorization code (required for OBO tokens)

        Returns:
            OAuth token

        Raises:
            ValueError: If required parameters are missing or token type is unsupported
        """
        try:
            if config.token_type == OAuthTokenType.OBO_TOKEN:
                if not code:
                    raise ValueError("Authorization code is required for OBO token")

                await self._ensure_agent_token()
                logger.info(
                    "Exchanging auth code for OBO token — client_id: %s, agent_id: %s, scopes: %s",
                    self._config.client_id, self._agent_config.agent_id, config.scopes
                )
                obo_token = await self.agent_auth_manager.get_obo_token(
                    auth_code=code,
                    agent_token=self.agent_token,
                    code_verifier=code_verifier
                )
                # TODO: remove before production
                logger.warning("DEBUG OBO token: %s", obo_token.access_token)
                obo_claims = _jwt_claims(obo_token.access_token)
                emit_token_event(
                    service="transactions-agent", event="obo_exchanged",
                    origin="IS", destination=self._agent_config.agent_id,
                    access_token=obo_token.access_token, grant_type="authorization_code",
                    kind="OBO_TOKEN", client_id=self._config.client_id,
                    resource=config.resource, requested_by=self._agent_config.agent_id,
                    sub=obo_claims.get("sub"), act=_act_sub(obo_claims),
                    aud=obo_claims.get("aud"), exp=obo_claims.get("exp"),
                )
                return obo_token
            elif config.token_type == OAuthTokenType.AGENT_TOKEN:
                return await self._fetch_agent_token(config)
            else:
                raise ValueError(f"Unsupported token type: {config.token_type}")
        except Exception as e:
            logger.error(f"Error fetching {config.token_type} token: {e}")
            raise

    async def _fetch_obo_token(self, config: AuthConfig) -> Optional[OAuthToken]:
        """Initiate OBO token flow by requesting user authorization.

        Args:
            config: Authentication configuration

        Returns:
            OAuth token if authorization succeeds, None otherwise
        """
        if not self._message_handler:
            logger.error("No message handler registered for OBO token flow")
            return None

        try:
            logger.info(
                "Initiating OBO flow — client_id: %s, agent_id: %s, scopes: %s",
                self._config.client_id, self._agent_config.agent_id, config.scopes
            )
            auth_url, state, code_verifier = self.agent_auth_manager.get_authorization_url_with_pkce(
                scopes=config.scopes
            )
            # TODO: remove before production
            logger.warning("DEBUG auth URL: %s", auth_url)
            emit_token_event(
                service="transactions-agent", event="obo_initiated",
                origin=self._agent_config.agent_id, destination="IS",
                grant_type="authorization_code", kind="OBO_TOKEN",
                client_id=self._config.client_id, resource=config.resource,
                requested_by=self._agent_config.agent_id, scopes=config.scopes,
            )

            # Create future to await authorization completion
            future: asyncio.Future = asyncio.Future()
            self._pending_auths[state] = (config.scopes, config.resource, future, code_verifier)

            # Notify client via handler
            await self._message_handler(
                AuthRequestMessage(
                    auth_url=auth_url,
                    state=state,
                    scopes=config.scopes
                )
            )

            # Wait for authorization with timeout
            try:
                token = await asyncio.wait_for(future, timeout=self.authorization_timeout)
                return token
            except asyncio.TimeoutError:
                logger.warning(f"Authorization timed out for state: {state}")
                self._cleanup_pending_auth(state)
                return None

        except Exception as e:
            logger.error(f"Error initiating OBO token flow: {e}")
            raise

    def _cleanup_pending_auth(self, state: str) -> None:
        """Clean up a pending authorization request.

        Args:
            state: OAuth state parameter to clean up
        """
        if state in self._pending_auths:
            _, _, future, _ = self._pending_auths.pop(state)
            if not future.done():
                future.cancel()

    @staticmethod
    def _create_state() -> str:
        """Create a secure random state parameter for OAuth.

        Returns:
            URL-safe random string
        """
        return secrets.token_urlsafe(16)
