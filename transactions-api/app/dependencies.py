import os
import json
import time
import functools
import logging
import requests
from typing import Dict, Any, Optional
from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials, SecurityScopes
import jwt

from pydantic import BaseModel

from app import dpop

from dotenv import load_dotenv
load_dotenv()

logger = logging.getLogger(__name__)

security = HTTPBearer()

class Actor(BaseModel):
    sub: str | None = None

class TokenData(BaseModel):
    sub: str | None = None
    act: Actor = None
    scopes: list[str] = []
    # `aud` as a list. IS sets it to the client_id of the app the token was issued to.
    # validate_token doesn't check it (see verify_aud below); endpoints that must be
    # bound to one client use require_agent_binding().
    aud: list[str] = []
    # `cnf.jkt`: set when the token is DPoP-bound (RFC 9449), the thumbprint of the only key
    # that may use it. Such a token is accepted only by validate_dpop_token, with a proof.
    cnf_jkt: str | None = None


class JWKSClient:
    """JWKS client for fetching and caching JSON Web Key Sets"""

    def __init__(self, jwks_url: str, cache_ttl: int = 3600, ssl_verify: bool = True,
                 min_refresh: int = 60):
        self.jwks_url = jwks_url
        self.cache_ttl = cache_ttl
        self.ssl_verify = ssl_verify
        # A token whose kid isn't cached may mean the IDP rotated its keys, so it forces a
        # refetch, but never sooner than min_refresh seconds after the last attempt: a
        # stream of forged tokens must not turn this service into a JWKS flood.
        self.min_refresh = min_refresh
        self._jwks_cache: Optional[Dict[str, Any]] = None
        self._last_attempt: Optional[float] = None  # monotonic time of the last fetch

    def _fetch_jwks(self) -> Dict[str, Any]:
        """Fetch JWKS from the JWKS URL"""
        try:
            response = requests.get(self.jwks_url, timeout=10, verify=self.ssl_verify)
            response.raise_for_status()
            return response.json()
        except requests.RequestException as e:
            raise HTTPException(
                status_code=503,
                detail=f"Unable to fetch JWKS from {self.jwks_url}: {str(e)}"
            )

    def get_jwks(self, force: bool = False) -> Dict[str, Any]:
        """Return the JWKS, cached for cache_ttl. force=True refetches early (key rotation)
        unless the last attempt was under min_refresh seconds ago. A failed refresh keeps
        the keys already cached; with none cached, it raises."""
        now = time.monotonic()
        age = None if self._last_attempt is None else now - self._last_attempt
        if (self._jwks_cache is not None and age is not None and age <= self.cache_ttl
                and not (force and age >= self.min_refresh)):
            return self._jwks_cache
        if age is not None and age < self.min_refresh:
            # Only reachable with nothing cached: the last attempt failed moments ago.
            raise HTTPException(
                status_code=503,
                detail="JWKS unavailable: the last fetch failed less than a minute ago"
            )
        self._last_attempt = now  # failed attempts count too
        try:
            jwks = self._fetch_jwks()
        except HTTPException:
            if self._jwks_cache is None:
                raise
            logger.warning("JWKS refresh failed, keeping the cached keys")
            return self._jwks_cache
        self._jwks_cache = jwks
        return jwks

    def get_signing_key(self, kid: str) -> str:
        """Get the signing key for a given key ID"""
        jwks = self.get_jwks()
        if not any(key.get('kid') == kid for key in jwks.get('keys', [])):
            # Unknown key ID: the IDP may have rotated its keys. Refetch (rate-limited).
            jwks = self.get_jwks(force=True)

        for key in jwks.get('keys', []):
            if key.get('kid') == kid:
                if key.get('kty') == 'RSA':
                    return self._jwk_to_pem(key)
                else:
                    raise HTTPException(
                        status_code=401,
                        detail=f"Unsupported key type: {key.get('kty')}"
                    )

        raise HTTPException(
            status_code=401,
            detail=f"Unable to find key with kid: {kid}"
        )

    def _jwk_to_pem(self, jwk: Dict[str, Any]) -> str:
        """Convert JWK to PEM format"""
        try:
            from jwt.algorithms import RSAAlgorithm
            return RSAAlgorithm.from_jwk(json.dumps(jwk))
        except Exception as e:
            raise HTTPException(
                status_code=401,
                detail=f"Invalid JWK format: {str(e)}"
            )


# One client per process, so its JWKS cache survives across requests. (An exception, such
# as JWKS_URL unset, isn't cached: the next call tries again.)
@functools.lru_cache(maxsize=1)
def get_jwks_client() -> JWKSClient:
    """Get the process-wide JWKS client"""
    jwks_url = os.getenv('JWKS_URL')
    if not jwks_url:
        raise HTTPException(
            status_code=500,
            detail="JWKS_URL environment variable not set"
        )

    cache_ttl = int(os.getenv('JWKS_CACHE_TTL', '3600'))
    ssl_verify = os.getenv('SSL_VERIFY', 'true').lower() != 'false'
    return JWKSClient(jwks_url, cache_ttl, ssl_verify)


async def validate_token(
    security_scopes: SecurityScopes,
    credentials: HTTPAuthorizationCredentials = Depends(security),
) -> TokenData:
    """
    Decode and validate JWT using JWKS for signature verification.
    """
    token = credentials.credentials
    jwks_client = get_jwks_client()
    # Required: main.py refuses to start without it.
    issuer = os.environ['JWT_ISSUER']

    try:
        unverified_header = jwt.get_unverified_header(token)
        kid = unverified_header.get('kid')

        if not kid:
            raise HTTPException(
                status_code=401,
                detail="Token missing 'kid' in header"
            )

        signing_key = jwks_client.get_signing_key(kid)

        decode_options = {
            "verify_signature": True,
            "verify_iss": True,
            "verify_aud": False,
            "verify_exp": True,
            "verify_nbf": True,
            "verify_iat": True,
        }

        payload = jwt.decode(
            token,
            signing_key,
            algorithms=['RS256', 'RS384', 'RS512'],
            issuer=issuer,
            options=decode_options,
            leeway=30,  # tolerate up to 30s clock skew
        )

    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token has expired")
    except jwt.InvalidIssuerError:
        raise HTTPException(status_code=401, detail="Invalid token issuer")
    except jwt.InvalidTokenError as e:
        raise HTTPException(status_code=401, detail=f"Invalid token: {str(e)}")
    except Exception as e:
        raise HTTPException(status_code=401, detail=f"Token validation failed: {str(e)}")

    sub = payload.get("sub")
    if sub is None:
        raise HTTPException(status_code=401, detail="Missing 'sub' claim in token")

    act_claim = payload.get("act")
    if act_claim is None:
        act = Actor(sub=None)
    elif isinstance(act_claim, dict):
        try:
            act = Actor(sub=act_claim.get("sub"))
        except Exception as e:
            logger.warning(f"Could not parse act claim {act_claim}: {e}")
            act = Actor(sub=None)
    else:
        logger.warning(f"act claim is not a dict: {act_claim}")
        act = Actor(sub=None)

    raw_scope = payload.get("scope")
    if raw_scope is None:
        logger.warning("Token for sub '%s' has no 'scope' claim", sub)
        raise HTTPException(
            status_code=403,
            detail="Token is missing the 'scope' claim. Ensure the application has the required API permissions configured."
        )

    token_scopes = raw_scope if isinstance(raw_scope, list) else raw_scope.split()
    logger.info("Token scopes for sub '%s': %s", sub, token_scopes)

    for scope in security_scopes.scopes:
        if scope not in token_scopes:
            raise HTTPException(
                status_code=403,
                detail=f"Insufficient permissions. Required: '{scope}'. Token scopes: {token_scopes}"
            )

    cnf_jkt = _dpop_binding(payload, credentials.scheme)
    return TokenData(sub=sub, act=act, scopes=token_scopes, aud=_aud_list(payload.get("aud")), cnf_jkt=cnf_jkt)


def _dpop_binding(payload: dict[str, Any], scheme: str) -> str | None:
    """The token's `cnf.jkt`, if it is DPoP-bound. Such a token sent as a plain bearer token
    is refused (RFC 9449 §7.2): whoever sent it may not hold the key."""
    cnf = payload.get("cnf")
    cnf_jkt = cnf.get("jkt") if isinstance(cnf, dict) and isinstance(cnf.get("jkt"), str) else None
    if cnf_jkt and scheme.lower() != "dpop":
        raise HTTPException(status_code=401, detail="This token is DPoP-bound and must be sent with a DPoP proof",
                            headers={"WWW-Authenticate": 'DPoP error="invalid_token"'})
    return cnf_jkt


async def validate_dpop_token(request: Request, security_scopes: SecurityScopes) -> TokenData:
    """Like validate_token, for endpoints that accept only DPoP-bound tokens (RFC 9449):
    `Authorization: DPoP <token>` plus a `DPoP` proof signed with the key in the token's
    `cnf.jkt`, for this request's method and URL. A bearer token, or a DPoP token without a
    valid proof, is refused.
    """
    challenge = {"WWW-Authenticate": 'DPoP algs="' + " ".join(dpop.ALLOWED_ALGORITHMS) + '"'}
    scheme, _, token = (request.headers.get("authorization") or "").partition(" ")
    token = token.strip()
    if scheme.lower() != "dpop" or not token:
        raise HTTPException(status_code=401, detail="A DPoP-bound token is required", headers=challenge)
    proofs = request.headers.getlist("dpop")
    if len(proofs) != 1:
        raise HTTPException(status_code=401, detail="Exactly one DPoP proof is required", headers=challenge)

    _debug_log_dpop_claims(token, proofs[0])  # TEMPORARY: demo only, remove after the demo

    try:
        token_data = await validate_token(security_scopes, HTTPAuthorizationCredentials(scheme="DPoP", credentials=token))
    except HTTPException as e:
        if e.status_code == 401:  # expired, bad signature...: still answer with the DPoP challenge
            raise HTTPException(status_code=401, detail=e.detail, headers=challenge)
        raise
    if not token_data.cnf_jkt:
        raise HTTPException(status_code=401, detail="The token is not DPoP-bound", headers=challenge)
    dpop.verify_proof(proofs[0], request.method, _public_url(request), token, token_data.cnf_jkt)
    return token_data


def _debug_log_dpop_claims(token: str, proof: str) -> None:
    """TEMPORARY, demo only: log the claims of the access token and of the DPoP proof as
    received, before any check (so a refused request shows them too). Decoded WITHOUT
    verification, for display only. Neither raw JWT is logged."""
    def _unverified(jwt_str: str) -> dict[str, Any] | str:
        try:
            return jwt.decode(jwt_str, options={"verify_signature": False})
        except jwt.PyJWTError as e:
            return f"<not decodable: {e}>"

    try:
        proof_header: dict[str, Any] | str = jwt.get_unverified_header(proof)
    except jwt.PyJWTError as e:
        proof_header = f"<not decodable: {e}>"
    logger.info(
        "DEBUG DPoP request received\n--- access token claims ---\n%s\n--- DPoP proof header ---\n%s\n--- DPoP proof claims ---\n%s",
        json.dumps(_unverified(token), indent=2, default=str),
        json.dumps(proof_header, indent=2, default=str),
        json.dumps(_unverified(proof), indent=2, default=str),
    )


def _public_url(request: Request) -> str:
    """The URL the client called, which a DPoP proof's `htu` names. Behind a proxy or TLS
    terminator, request.url is the internal one; set DPOP_PUBLIC_BASE_URL (e.g.
    https://api.example.com) to the base clients use, and the request path is appended."""
    base = os.getenv("DPOP_PUBLIC_BASE_URL", "").rstrip("/")
    return f"{base}{request.url.path}" if base else str(request.url)


def _aud_list(raw_aud: Any) -> list[str]:
    """Normalise the `aud` claim (a string or a list of strings) to a list."""
    if isinstance(raw_aud, str):
        return [raw_aud]
    if isinstance(raw_aud, list):
        return [a for a in raw_aud if isinstance(a, str)]
    return []


def require_agent_binding(token_data: TokenData, agent_id: str | None, app_id: str | None) -> None:
    """Accept the token only if it was delegated to one specific agent: `act.sub` must be
    `agent_id` and `aud` must contain `app_id` (the agent's OAuth app). This fails closed:
    if either value isn't configured, the endpoint is unavailable rather than open.

    Used by endpoints a single autonomous agent may call on a user's behalf, so that a
    token with the right scope but issued to another agent or app is still refused.
    """
    if not agent_id or not app_id:
        raise HTTPException(status_code=503, detail="Endpoint not configured")
    if not token_data.act or token_data.act.sub != agent_id:
        raise HTTPException(status_code=403, detail="Token was not delegated to the permitted agent")
    if app_id not in token_data.aud:
        raise HTTPException(status_code=403, detail="Token audience is not permitted")

