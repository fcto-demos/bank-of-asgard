"""Structured token-lifecycle audit trail.

Every OAuth/OIDC token created, refreshed, validated, or cached anywhere in the system
gets one JSON line appended to a shared file, modeled as a hop between two named actors
(origin -> destination) so a later viewer can draw an actual sequence/graph of exchanges
— not just a flat list of log lines. Correlated by the per-prompt transaction_id (and the
per-connection session_id) via contextvars, so call sites deep in auth_manager.py/
gateway.py don't need their signatures changed to thread an ID through.

Both transactions-agent and savings-goals-agent append to the SAME file
(.demo-logs/token-audit.jsonl at the repo root) — single JSON-line writes from separate
processes are safe to interleave, giving cross-process correlation for free.
"""

import hashlib
import json
import logging
import time
from contextvars import ContextVar
from pathlib import Path
from typing import Any


logger = logging.getLogger(__name__)

_transaction_id: ContextVar[str | None] = ContextVar("transaction_id", default=None)
_session_id: ContextVar[str | None] = ContextVar("session_id", default=None)

_REPO_ROOT = Path(__file__).parent.parent.parent
_AUDIT_LOG_PATH = _REPO_ROOT / ".demo-logs" / "token-audit.jsonl"
# Rotated to token-audit.jsonl.1 past this size, so a long-running public demo can't
# grow it without bound (the server's /token-audit reads it on every request).
_AUDIT_LOG_MAX_BYTES = 20 * 1024 * 1024


# identities.json (tracked) and identities.local.json (gitignored, deployment IDs) at the
# repo root: one registry naming every component and listing every identifier it appears
# with. Each identifier, and each component's key and name, maps to that name.
_IDENTITY_FILES = ("identities.json", "identities.local.json")
_IDENTIFIER_FIELDS = ("labels", "gatewayApps", "clientIds")
_TEXT_FIELDS = ("name", "kind", "agentId")


def _merge_component(into: dict[str, Any], extra: dict[str, Any]) -> None:
    """The local file's fields are added to the tracked file's: lists joined, values replaced."""
    for field, value in extra.items():
        if isinstance(value, list):
            known = into.setdefault(field, [])
            known.extend(v for v in value if v not in known)
        else:
            into[field] = value


def _valid_fields(fields: object, where: str) -> dict[str, Any]:
    """The fields of one component that have the expected type: the identifier fields a list
    of strings, name, kind and agentId a string. Anything else is reported and left out, so a
    mistake in a hand-edited file costs a label, never the agent's start-up."""
    if not isinstance(fields, dict):
        logger.warning("%s is not an object — skipped", where)
        return {}
    valid: dict[str, Any] = {}
    for field in (*_IDENTIFIER_FIELDS, *_TEXT_FIELDS):
        value = fields.get(field)
        if value is None:
            continue
        if field in _IDENTIFIER_FIELDS:
            ok = isinstance(value, list) and all(isinstance(v, str) for v in value)
        else:
            ok = isinstance(value, str)
        if ok:
            valid[field] = value
        else:
            kind = "a list of strings" if field in _IDENTIFIER_FIELDS else "a string"
            logger.warning("%s: %s is not %s — skipped", where, field, kind)
    return valid


def _read_components(path: Path) -> dict[str, Any]:
    """A registry file's "components" object; empty, with a warning, if the file can't be read
    or isn't shaped like one."""
    try:
        with open(path) as f:
            data = json.load(f)
    except (OSError, ValueError) as exc:
        logger.warning("Failed to read %s: %s", path, exc)
        return {}
    loaded = data.get("components") if isinstance(data, dict) else None
    if not isinstance(loaded, dict):
        logger.warning('%s: "components" is not an object — file skipped', path)
        return {}
    return loaded


def _load_actor_names() -> dict[str, str]:
    components: dict[str, dict[str, Any]] = {}
    for file_name in _IDENTITY_FILES:
        path = _REPO_ROOT / file_name
        if not path.exists():
            continue
        for key, fields in _read_components(path).items():
            valid = _valid_fields(fields, f"{file_name}: {key}")
            if valid:
                _merge_component(components.setdefault(key, {}), valid)
    if not components:
        logger.warning("No usable components in identities.json — actor labels will show raw values")
    names: dict[str, str] = {}
    for key, fields in components.items():
        name = fields.get("name")
        if not isinstance(name, str) or not name:
            continue
        identifiers = [key, name, fields.get("agentId")]
        for field in _IDENTIFIER_FIELDS:
            identifiers.extend(fields.get(field) or [])
        names.update({str(i): name for i in identifiers if i})
    return names


_ACTOR_NAMES = _load_actor_names()

# Runtime-registered synonyms — e.g. an agent's own agent_id (a deployment-specific
# secret, kept out of the tracked identities.json) AND its service name
# both need to resolve to the SAME canonical actor, or the same real entity fragments
# into multiple unrelated-looking participants in the trail/diagram. Each service
# registers its own synonyms at startup (see register_actor_name calls in service.py).
#
# Also persisted to a small shared file: this process's own identity is registered
# in-memory here, but a DIFFERENT process (e.g. savings-goals-agent validating an
# inbound call FROM the Coordinator) needs to resolve the CALLER's identity too — which
# it never registered itself, since it's a separate Python interpreter with no shared
# memory. The shared file is the only thing both processes can see.
_RUNTIME_NAMES: dict[str, str] = {}
_RUNTIME_NAMES_PATH = _REPO_ROOT / ".demo-logs" / "actor-names.json"


def _load_runtime_names_from_disk() -> dict[str, str]:
    if _RUNTIME_NAMES_PATH.exists():
        try:
            with open(_RUNTIME_NAMES_PATH) as f:
                return json.load(f) or {}
        except Exception as exc:
            logger.warning("Failed to read %s: %s", _RUNTIME_NAMES_PATH, exc)
    return {}


def register_actor_name(value: str | None, component: str) -> None:
    """Register an identifier known only at run time (e.g. this agent's IS agent ID) as
    one more name of a component of identities.json (its key or any of its labels), both in
    this process's memory and in the shared file other processes and the server read."""
    if not value:
        return
    canonical_name = _ACTOR_NAMES.get(component, component)
    _RUNTIME_NAMES[value] = canonical_name
    try:
        _RUNTIME_NAMES_PATH.parent.mkdir(parents=True, exist_ok=True)
        on_disk = _load_runtime_names_from_disk()
        on_disk[value] = canonical_name
        with open(_RUNTIME_NAMES_PATH, "w") as f:
            json.dump(on_disk, f, indent=2)
    except Exception as exc:
        logger.warning("Failed to persist actor name registration: %s", exc)


def friendly(label: str | None) -> str | None:
    """Map an internal identifier (resource label, agent_id, service name, ...) to its
    canonical human-readable actor name, falling back to the raw value if unknown.
    Checks this process's own registrations and identities.json first (no I/O);
    only falls through to the shared file (registered by OTHER processes) if neither
    has it, so the common case stays fast."""
    if label is None:
        return None
    if label in _RUNTIME_NAMES:
        return _RUNTIME_NAMES[label]
    if label in _ACTOR_NAMES:
        return _ACTOR_NAMES[label]
    return _load_runtime_names_from_disk().get(label, label)


def set_transaction(transaction_id: str | None) -> None:
    _transaction_id.set(transaction_id)


def set_session(session_id: str | None) -> None:
    _session_id.set(session_id)


def _token_hash(access_token: str) -> str:
    """Short, irreversible fingerprint — lets the same token be followed across
    multiple log lines (e.g. a cache hit reusing a token minted earlier) without ever
    logging the real token value."""
    return hashlib.sha256(access_token.encode()).hexdigest()[:12]


def emit_token_event(
    *,
    service: str,
    event: str,
    origin: str,
    destination: str,
    access_token: str | None = None,
    grant_type: str | None = None,
    kind: str | None = None,  # -> "token_type" in the record; renamed to dodge ruff's S106
    client_id: str | None = None,
    resource: str | None = None,
    requested_by: str | None = None,
    scopes: Any = None,
    sub: str | None = None,
    act: Any = None,
    aud: Any = None,
    exp: int | None = None,
    success: bool = True,
    error: str | None = None,
) -> None:
    record = {
        "epoch": time.time(),
        "transaction_id": _transaction_id.get(),
        "session_id": _session_id.get(),
        "service": service,
        "event": event,
        "origin": friendly(origin),
        "destination": friendly(destination),
        "token_hash": _token_hash(access_token) if access_token else None,
        "grant_type": grant_type,
        "token_type": kind,
        "client_id": client_id,
        "resource": resource,
        # requested_by is metadata we generate (always an agent identity), and sub for
        # agent-token events is that same identity — both go through friendly() so they
        # don't show a raw agent_id while origin/destination show the canonical name.
        # For OBO events sub is the actual end-user's claim (never registered), so
        # friendly() correctly leaves it unchanged — only known agent identities resolve.
        "requested_by": friendly(requested_by),
        # OAuth scopes the token is being requested with (e.g. on obo_initiated), or the
        # scopes it carries (agent_call/agent_call_failed) — kept as a list so the
        # token-flow viewer can show them; dropped below when empty/None.
        "scopes": list(scopes) if scopes else None,
        "sub": friendly(sub),
        "act": act,
        "aud": aud,
        "exp": exp,
        "success": success,
        "error": error,
    }
    record = {k: v for k, v in record.items() if v is not None}

    try:
        _AUDIT_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        if _AUDIT_LOG_PATH.exists() and _AUDIT_LOG_PATH.stat().st_size > _AUDIT_LOG_MAX_BYTES:
            # Several processes append here; if two rotate at once the loser just
            # replaces .1 with a near-empty file — acceptable for a demo trail.
            _AUDIT_LOG_PATH.replace(_AUDIT_LOG_PATH.with_name(_AUDIT_LOG_PATH.name + ".1"))
        with open(_AUDIT_LOG_PATH, "a") as f:
            f.write(json.dumps(record) + "\n")
    except Exception as exc:
        logger.warning("Failed to write token audit event: %s", exc)
