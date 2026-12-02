import os
import logging
import time
import unicodedata

import httpx
import jwt as pyjwt
import uvicorn
from dotenv import load_dotenv
from fastmcp import FastMCP
from starlette.applications import Starlette
from starlette.middleware import Middleware

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)

IDP_BASE_URL = os.environ["IDP_BASE_URL"]
SSL_VERIFY = os.environ.get("SSL_VERIFY", "true").lower() != "false"
EXPECTED_AUDIENCE = os.environ["EXPECTED_AUDIENCE"]


def _agency(name: str, address: str, phone: str, hours: str, services: list[str]) -> dict:
    return {"name": name, "address": address, "phone": phone, "opening_hours": hours, "services": services}


AGENCIES: dict[str, list[dict]] = {
    "paris": [
        _agency("Asgard Paris - Opéra", "12 Boulevard des Capucines, 75009 Paris",
                "+33 1 42 00 01 01", "Mon-Fri 09:00-17:30, Sat 09:00-12:00",
                ["Current accounts", "Mortgages", "Wealth management"]),
        _agency("Asgard Paris - Marais", "34 Rue de Bretagne, 75003 Paris",
                "+33 1 42 00 02 02", "Mon-Fri 09:00-17:00",
                ["Current accounts", "Business banking", "Foreign exchange"]),
        _agency("Asgard Paris - Nation", "78 Avenue du Trône, 75011 Paris",
                "+33 1 42 00 03 03", "Mon-Fri 09:00-17:00, Sat 10:00-12:00",
                ["Current accounts", "Savings", "Insurance"]),
        _agency("Asgard Paris - La Défense", "15 Parvis de la Défense, 92800 Puteaux",
                "+33 1 42 00 04 04", "Mon-Fri 08:30-18:00",
                ["Business banking", "Corporate finance", "Trade finance"]),
        _agency("Asgard Paris - Montparnasse", "56 Rue du Départ, 75014 Paris",
                "+33 1 42 00 05 05", "Mon-Fri 09:00-17:00",
                ["Current accounts", "Mortgages", "Student banking"]),
    ],
    "london": [
        _agency("Asgard London - City", "10 Bishopsgate, EC2N 4AY London",
                "+44 20 7000 1001", "Mon-Fri 08:30-17:30",
                ["Business banking", "Corporate finance", "Wealth management"]),
        _agency("Asgard London - Canary Wharf", "25 Canada Square, E14 5LQ London",
                "+44 20 7000 1002", "Mon-Fri 08:30-18:00",
                ["Business banking", "Trade finance", "Foreign exchange"]),
        _agency("Asgard London - Kensington", "82 Kensington High Street, W8 4SG London",
                "+44 20 7000 1003", "Mon-Fri 09:00-17:00, Sat 09:30-13:00",
                ["Current accounts", "Mortgages", "Savings"]),
        _agency("Asgard London - Shoreditch", "47 Old Street, EC1V 9HX London",
                "+44 20 7000 1004", "Mon-Fri 09:00-17:00",
                ["Current accounts", "Business banking", "Insurance"]),
        _agency("Asgard London - Victoria", "3 Victoria Street, SW1H 0JL London",
                "+44 20 7000 1005", "Mon-Fri 09:00-17:00, Sat 10:00-13:00",
                ["Current accounts", "Mortgages", "Student banking"]),
    ],
    "new york": [
        _agency("Asgard New York - Midtown", "350 Fifth Avenue, NY 10118",
                "+1 212 000 1001", "Mon-Fri 08:00-18:00",
                ["Business banking", "Corporate finance", "Wealth management"]),
        _agency("Asgard New York - Wall Street", "11 Wall Street, NY 10005",
                "+1 212 000 1002", "Mon-Fri 08:00-17:00",
                ["Business banking", "Trade finance", "Foreign exchange"]),
        _agency("Asgard New York - Brooklyn", "225 Flatbush Avenue, Brooklyn NY 11217",
                "+1 718 000 1003", "Mon-Fri 09:00-17:00, Sat 09:00-13:00",
                ["Current accounts", "Mortgages", "Savings"]),
        _agency("Asgard New York - Upper West Side", "2400 Broadway, NY 10024",
                "+1 212 000 1004", "Mon-Fri 09:00-17:00",
                ["Current accounts", "Insurance", "Student banking"]),
    ],
    "stockholm": [
        _agency("Asgard Stockholm - Gamla Stan", "Köpmangatan 8, 111 31 Stockholm",
                "+46 8 000 1001", "Mon-Fri 09:00-17:00",
                ["Current accounts", "Mortgages", "Wealth management"]),
        _agency("Asgard Stockholm - Södermalm", "Götgatan 22, 118 46 Stockholm",
                "+46 8 000 1002", "Mon-Fri 09:00-17:00, Sat 10:00-13:00",
                ["Current accounts", "Savings", "Insurance"]),
        _agency("Asgard Stockholm - Kungsholmen", "Hantverkargatan 15, 112 21 Stockholm",
                "+46 8 000 1003", "Mon-Fri 09:00-16:30",
                ["Business banking", "Foreign exchange", "Trade finance"]),
    ],
    # Switzerland — French-speaking part (Romandie)
    "geneva": [
        _agency("Asgard Genève - Rive Droite", "Rue du Mont-Blanc 14, 1201 Genève",
                "+41 22 000 10 01", "Mon-Fri 08:30-17:00",
                ["Current accounts", "Foreign exchange", "Wealth management"]),
        _agency("Asgard Genève - Rues Basses", "Rue du Rhône 42, 1204 Genève",
                "+41 22 000 10 02", "Mon-Fri 08:30-17:30",
                ["Private banking", "Wealth management", "Corporate finance"]),
        _agency("Asgard Genève - Champel", "Avenue de Champel 21, 1206 Genève",
                "+41 22 000 10 03", "Mon-Fri 09:00-17:00, Sat 09:00-12:00",
                ["Current accounts", "Mortgages", "Savings"]),
        _agency("Asgard Genève - Carouge", "Rue Saint-Joseph 8, 1227 Carouge",
                "+41 22 000 10 04", "Mon-Fri 09:00-16:30",
                ["Current accounts", "Business banking", "Insurance"]),
    ],
    "lausanne": [
        _agency("Asgard Lausanne - Saint-François", "Place Saint-François 5, 1003 Lausanne",
                "+41 21 000 10 01", "Mon-Fri 08:30-17:00",
                ["Current accounts", "Wealth management", "Mortgages"]),
        _agency("Asgard Lausanne - Flon", "Voie du Chariot 3, 1003 Lausanne",
                "+41 21 000 10 02", "Mon-Fri 09:00-17:30, Sat 09:30-12:30",
                ["Current accounts", "Student banking", "Savings"]),
        _agency("Asgard Lausanne - Ouchy", "Avenue d'Ouchy 60, 1006 Lausanne",
                "+41 21 000 10 03", "Mon-Fri 09:00-16:30",
                ["Business banking", "Foreign exchange", "Trade finance"]),
    ],
    "montreux": [
        _agency("Asgard Montreux - Grand-Rue", "Grand-Rue 30, 1820 Montreux",
                "+41 21 000 20 01", "Mon-Fri 09:00-16:30",
                ["Current accounts", "Mortgages", "Foreign exchange"]),
    ],
    "neuchatel": [
        _agency("Asgard Neuchâtel - Centre", "Rue du Seyon 12, 2000 Neuchâtel",
                "+41 32 000 10 01", "Mon-Fri 08:30-17:00",
                ["Current accounts", "Mortgages", "Savings"]),
        _agency("Asgard Neuchâtel - Gare", "Avenue de la Gare 9, 2000 Neuchâtel",
                "+41 32 000 10 02", "Mon-Fri 09:00-16:30",
                ["Business banking", "Trade finance", "Insurance"]),
    ],
    "fribourg": [
        _agency("Asgard Fribourg - Pérolles", "Boulevard de Pérolles 17, 1700 Fribourg",
                "+41 26 000 10 01", "Mon-Fri 08:30-17:00, Sat 09:00-12:00",
                ["Current accounts", "Student banking", "Savings"]),
        _agency("Asgard Fribourg - Bourg", "Rue de Lausanne 45, 1700 Fribourg",
                "+41 26 000 10 02", "Mon-Fri 09:00-16:30",
                ["Current accounts", "Mortgages", "Business banking"]),
    ],
    "sion": [
        _agency("Asgard Sion - Planta", "Avenue de la Gare 25, 1950 Sion",
                "+41 27 000 10 01", "Mon-Fri 08:30-12:00, 13:30-17:00",
                ["Current accounts", "Mortgages", "Insurance"]),
        _agency("Asgard Sion - Vieille Ville", "Rue du Grand-Pont 10, 1950 Sion",
                "+41 27 000 10 02", "Mon-Fri 09:00-12:00, 14:00-17:00",
                ["Current accounts", "Savings", "Wealth management"]),
    ],
    "delemont": [
        _agency("Asgard Delémont - Vieille Ville", "Rue du 23-Juin 18, 2800 Delémont",
                "+41 32 000 20 01", "Mon-Fri 08:30-12:00, 13:30-16:30",
                ["Current accounts", "Mortgages", "Business banking"]),
    ],
    "__default__": [
        _agency("Asgard Central Branch", "1 Yggdrasil Square, Asgard City",
                "+00 0 000 0001", "Mon-Fri 09:00-17:00",
                ["Current accounts", "Savings", "Mortgages"]),
        _agency("Asgard North Branch", "99 Bifrost Road, Asgard City",
                "+00 0 000 0002", "Mon-Fri 09:00-17:00, Sat 09:00-12:00",
                ["Current accounts", "Business banking", "Insurance"]),
        _agency("Asgard South Branch", "42 Valhalla Avenue, Asgard City",
                "+00 0 000 0003", "Mon-Fri 09:00-16:30",
                ["Current accounts", "Foreign exchange", "Wealth management"]),
    ],
}

# Local / alternate-language town names → AGENCIES key. Lookups are accent-folded
# first (see _normalize_town), so "Genève" → "geneve", "Neuchâtel" → "neuchatel".
TOWN_ALIASES: dict[str, str] = {
    "geneve": "geneva",
    "genf": "geneva",
    "ginevra": "geneva",
    "carouge": "geneva",
    "neuenburg": "neuchatel",
    "freiburg im uechtland": "fribourg",
    "sitten": "sion",
    "delsberg": "delemont",
}


def _normalize_town(town: str) -> str:
    """Lower-case, trim, and strip diacritics so "Genève" and "geneve" match."""
    decomposed = unicodedata.normalize("NFKD", town.strip().lower())
    return "".join(c for c in decomposed if not unicodedata.combining(c))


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


def _validate_token(token: str) -> None:
    """Validate a JWT bearer token against the IDP's JWKS. Raises on failure.

    A key ID missing from the cached JWKS triggers one rate-limited refetch (see
    _fetch_jwks), so an IDP key rotation is picked up without a restart.
    """
    try:
        unverified = pyjwt.decode(token, options={"verify_signature": False})
        logger.info(
            "Token claims — aud=%r  sub=%r  iss=%r  exp=%r",
            unverified.get("aud"),
            unverified.get("sub"),
            unverified.get("iss"),
            unverified.get("exp"),
        )
    except Exception as peek_err:
        logger.warning("Could not decode token for inspection: %s", peek_err)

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


_UNAUTHORIZED = (
    b'{"error":"Unauthorized"}',
    [(b"content-type", b"application/json"), (b"content-length", b"24")],
)


class BearerAuthMiddleware:
    """Pure ASGI bearer-token middleware — compatible with SSE streaming responses.

    BaseHTTPMiddleware buffers the response body and breaks SSE streams.
    This implementation operates at the raw ASGI level so the SSE stream
    passes through untouched once the token is validated.
    """

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http":
            headers = {k.lower(): v for k, v in scope.get("headers", [])}
            auth = headers.get(b"authorization", b"").decode()
            if not auth.startswith("Bearer "):
                logger.warning("Request rejected — missing or invalid Authorization header")
                await self._send_401(send)
                return
            token = auth[len("Bearer "):]
            try:
                _validate_token(token)
            except Exception as exc:
                logger.warning("Request rejected — token validation failed: %s", exc)
                await self._send_401(send)
                return
        await self.app(scope, receive, send)

    @staticmethod
    async def _send_401(send) -> None:
        body, headers = _UNAUTHORIZED
        await send({"type": "http.response.start", "status": 401, "headers": headers})
        await send({"type": "http.response.body", "body": body, "more_body": False})


mcp = FastMCP("Bank of Asgard — Agencies")


@mcp.tool()
def get_agencies(town: str) -> list[dict]:
    """Find Bank of Asgard branches and agencies near a given town.

    Args:
        town: The name of the town or city to search near (e.g. "Paris", "London",
            "Genève", "Lausanne"). Local spellings and accents are accepted.

    Returns:
        A list of agency objects, each with name, address, phone, opening_hours, and services.
    """
    key = _normalize_town(town)
    key = TOWN_ALIASES.get(key, key)
    result = AGENCIES.get(key, AGENCIES["__default__"])
    logger.info("get_agencies(%r) → %d results", town, len(result))
    return result


def build_app() -> Starlette:
    """Both MCP transports on one port, behind the same bearer check: /sse (legacy SSE,
    what the agent uses when calling this server directly) and /mcp (Streamable HTTP,
    what the WSO2 AI Gateway's MCP proxy speaks upstream — spec 2025-06-18)."""
    streamable = mcp.http_app(path="/mcp", transport="http")
    sse = mcp.http_app(transport="sse")
    return Starlette(
        routes=[*streamable.routes, *sse.routes],
        lifespan=streamable.router.lifespan_context,  # runs the Streamable HTTP session manager
        middleware=[Middleware(BearerAuthMiddleware)],
    )


if __name__ == "__main__":
    # BIND_HOST defaults to all interfaces so containers (Docker, Agent Manager) stay
    # reachable; native/VM launches (start-demo.sh, systemd) set 127.0.0.1 so the port
    # isn't exposed on a public host.
    bind_host = os.environ.get("BIND_HOST", "0.0.0.0")  # noqa: S104
    logger.info("Starting Agencies MCP server on %s:8012 (IDP: %s)", bind_host, IDP_BASE_URL)
    uvicorn.run(build_app(), host=bind_host, port=8012)
