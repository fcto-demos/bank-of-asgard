"""DPoP proof verification (RFC 9449) for sender-constrained access tokens.

A DPoP-bound access token carries `cnf.jkt`, the thumbprint of a key that only its client
holds. Each request presents the token as `Authorization: DPoP <token>` together with a
`DPoP` header: a JWT the client signed with that key just now, for this method and URL.
A copied token is useless without the key, and a copied proof can't be replayed: it is
single-use (`jti`), short-lived (`iat`), and tied to one request (`htm`, `htu`) and one
token (`ath`).
"""
import base64
import hashlib
import json
import threading
import time
from collections import OrderedDict
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import jwt
from fastapi import HTTPException

# Asymmetric algorithms only: a proof must be verifiable with the public key it carries.
ALLOWED_ALGORITHMS = ["ES256", "ES384", "ES512", "PS256", "PS384", "PS512", "RS256", "RS384", "RS512"]

# How far a proof's `iat` may be from now, in seconds (either way, for clock skew).
PROOF_MAX_AGE = 60

# Bounds the replay cache. Proofs are only kept for PROOF_MAX_AGE * 2 seconds.
MAX_REMEMBERED_PROOFS = 10_000

# The members of a JWK that its RFC 7638 thumbprint covers, per key type.
_THUMBPRINT_MEMBERS = {"EC": ("crv", "kty", "x", "y"), "RSA": ("e", "kty", "n"), "OKP": ("crv", "kty", "x")}


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def jwk_thumbprint(jwk: dict[str, Any]) -> str:
    """RFC 7638 SHA-256 thumbprint of a public JWK: what `cnf.jkt` holds."""
    members = _THUMBPRINT_MEMBERS.get(jwk.get("kty", ""))
    if members is None or any(not isinstance(jwk.get(m), str) for m in members):
        raise ValueError("unsupported or incomplete JWK")
    canonical = json.dumps({m: jwk[m] for m in members}, separators=(",", ":"), sort_keys=True)
    return _b64url(hashlib.sha256(canonical.encode()).digest())


def _normalise_url(url: str) -> str:
    """Scheme and host lower-cased, default port dropped, no query or fragment (RFC 9449 §4.3)."""
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    port = parts.port
    if port is not None and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
        host = f"{host}:{port}"
    return urlunsplit((scheme, host, parts.path or "/", "", ""))


class _ReplayCache:
    """Remembers recently accepted proof IDs, so each proof is used once."""

    def __init__(self) -> None:
        self._seen: OrderedDict[str, float] = OrderedDict()
        self._lock = threading.Lock()

    def accept(self, jti: str, now: float) -> bool:
        with self._lock:
            while self._seen and next(iter(self._seen.values())) < now:
                self._seen.popitem(last=False)
            if jti in self._seen:
                return False
            if len(self._seen) >= MAX_REMEMBERED_PROOFS:
                # Full of live entries: refuse rather than forget one that could be replayed.
                raise HTTPException(status_code=503, detail="Too many DPoP proofs in flight")
            self._seen[jti] = now + 2 * PROOF_MAX_AGE
            return True


_replay_cache = _ReplayCache()


def _invalid(reason: str) -> HTTPException:
    return HTTPException(
        status_code=401,
        detail=f"Invalid DPoP proof: {reason}",
        headers={"WWW-Authenticate": f'DPoP error="invalid_dpop_proof", algs="{" ".join(ALLOWED_ALGORITHMS)}"'},
    )


def _decode(proof: str) -> tuple[dict[str, Any], str]:
    """Checks the proof's header and signature (with the key it carries): its claims and that
    key's thumbprint."""
    try:
        header = jwt.get_unverified_header(proof)
    except jwt.InvalidTokenError:
        raise _invalid("not a JWT")
    if header.get("typ") != "dpop+jwt":
        raise _invalid("typ must be dpop+jwt")
    alg = header.get("alg")
    if alg not in ALLOWED_ALGORITHMS:
        raise _invalid("unsupported alg")
    jwk = header.get("jwk")
    if not isinstance(jwk, dict) or "d" in jwk:
        raise _invalid("jwk must be a public key")
    try:
        thumbprint = jwk_thumbprint(jwk)
        key = jwt.PyJWK(jwk, algorithm=alg).key
        claims = jwt.decode(
            proof, key, algorithms=[alg],
            options={"require": ["jti", "htm", "htu", "iat"], "verify_aud": False, "verify_iat": False},
        )
    except (ValueError, TypeError, KeyError, jwt.PyJWTError):
        # PyJWTError covers a bad signature or claims, and a malformed key (InvalidKeyError,
        # PyJWKError): all mean an invalid proof, never a server error.
        raise _invalid("bad signature or claims")
    return claims, thumbprint


def _check_freshness(claims: dict[str, Any]) -> None:
    """The proof is recent and has not been seen before."""
    now = time.time()
    iat = claims.get("iat")
    if not isinstance(iat, (int, float)) or abs(now - iat) > PROOF_MAX_AGE:
        raise _invalid("iat is too old or in the future")
    jti = claims.get("jti")
    if not isinstance(jti, str) or not jti or len(jti) > 256:
        raise _invalid("bad jti")
    if not _replay_cache.accept(jti, now):
        raise _invalid("proof already used")


def verify_proof(proof: str, method: str, url: str, access_token: str, expected_jkt: str) -> None:
    """Accept the request only if `proof` is a fresh, single-use DPoP proof for this method,
    URL and access token, signed by the key whose thumbprint is `expected_jkt`.

    Raises HTTPException 401 (`invalid_dpop_proof`) otherwise.
    """
    claims, thumbprint = _decode(proof)
    if thumbprint != expected_jkt:
        raise _invalid("signed with a key the token is not bound to")
    if claims.get("htm") != method:
        raise _invalid("htm does not match the request method")
    try:
        htu_matches = isinstance(claims.get("htu"), str) and _normalise_url(claims["htu"]) == _normalise_url(url)
    except ValueError:  # e.g. a port out of range
        htu_matches = False
    if not htu_matches:
        raise _invalid("htu does not match the request URL")
    if claims.get("ath") != _b64url(hashlib.sha256(access_token.encode()).digest()):
        raise _invalid("ath does not match the access token")
    # Last, so a proof that fails another check doesn't use up its jti.
    _check_freshness(claims)
