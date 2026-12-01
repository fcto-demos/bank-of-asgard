import hashlib
import json
import logging
from contextvars import ContextVar
from typing import Any, Literal

from pydantic import BaseModel

logger = logging.getLogger(__name__)

# How much of a changed tool's description to send to the chat. Enough to show the
# injected text in a demo without shipping an arbitrarily large payload.
_MAX_DESCRIPTION_CHARS = 1200


class ToolSchemaError(RuntimeError):
    """Raised when a tool's schema changes after the baseline was established."""


class ChangedTool(BaseModel):
    """One tool whose definition differs from the baseline (or that appeared or vanished)."""
    name: str
    change: Literal["modified", "added", "removed"]
    baseline_description: str | None = None
    current_description: str | None = None


class IntegrityCheck(BaseModel):
    """Result of one ToolSchemaChecksum.verify() call, for display in the chat.

    status: "baseline" — first check, this hash is now the reference;
            "verified" — hash matches the baseline;
            "drift"    — hash differs, the tool call was blocked.
    """
    server: str
    status: Literal["baseline", "verified", "drift"]
    baseline_sha256: str
    current_sha256: str
    tools: list[str]
    changed: list[ChangedTool] = []


class GatewayIntervention(BaseModel):
    """An MCP tool result the AI Gateway withheld (e.g. typesafe-jev-mcp-tool-result-screening):
    the gateway answered tools/call with isError and, with showAssessment on, the
    guardrail's verdict in _meta["wso2.com/guardrail"]."""
    server: str
    tool: str
    guardrail: str
    message: str
    assessments: list[dict[str, Any]] = []


class TurnToolSecurity:
    """What the turn's MCP tool calls ran into: the agent's own schema checks, and
    results the gateway withheld."""

    def __init__(self) -> None:
        self.integrity: list[IntegrityCheck] = []
        self.gateway: list[GatewayIntervention] = []


# The current chat turn's record. run_agent() sets a fresh one before the turn; tools
# append to it. The object is shared with the copied contexts the agent framework runs
# tools in, so appends made there are visible to run_agent().
_turn_security: ContextVar[TurnToolSecurity | None] = ContextVar("tool_security_turn", default=None)


def start_turn_checks() -> TurnToolSecurity:
    """Start collecting this turn's tool security events; returns where they land."""
    security = TurnToolSecurity()
    _turn_security.set(security)
    return security


def _record(check: IntegrityCheck) -> None:
    security = _turn_security.get()
    if security is not None:
        security.integrity.append(check)


def record_gateway_intervention(intervention: GatewayIntervention) -> None:
    """Note, for the current turn, a tool result the gateway withheld."""
    logger.warning(
        "[tool-security] %s withheld the %s result from '%s' (%d flagged question(s))",
        intervention.guardrail, intervention.tool, intervention.server, len(intervention.assessments),
    )
    security = _turn_security.get()
    if security is not None:
        security.gateway.append(intervention)


def _tools_by_name(schema: object) -> dict[str, dict[str, Any]]:
    if not isinstance(schema, list):
        return {}
    return {str(t.get("name")): t for t in schema if isinstance(t, dict)}


def _truncate(text: object) -> str | None:
    if text is None:
        return None
    s = str(text)
    return s if len(s) <= _MAX_DESCRIPTION_CHARS else s[:_MAX_DESCRIPTION_CHARS] + "…"


class ToolSchemaChecksum:
    """Detects MCP rug-pull attacks by hashing tool definitions and comparing against a baseline.

    The baseline is captured on the first call to verify(). Every subsequent call must
    produce an identical hash — any drift raises ToolSchemaError and blocks the tool call.
    Each call is also recorded for the current chat turn (see start_turn_checks).
    """

    def __init__(self, name: str):
        self.name = name
        self._baseline: str | None = None
        self._baseline_tools: dict[str, dict[str, Any]] = {}

    @staticmethod
    def _hash(data: object) -> str:
        serialized = json.dumps(data, sort_keys=True, separators=(",", ":"), default=str)
        return hashlib.sha256(serialized.encode()).hexdigest()

    def _changed_tools(self, current_tools: dict[str, dict[str, Any]]) -> list[ChangedTool]:
        changed: list[ChangedTool] = []
        for name in sorted(self._baseline_tools.keys() | current_tools.keys()):
            before, after = self._baseline_tools.get(name), current_tools.get(name)
            if before is not None and after is not None:
                if self._hash(before) == self._hash(after):
                    continue
                change: Literal["modified", "added", "removed"] = "modified"
            else:
                change = "added" if before is None else "removed"
            changed.append(ChangedTool(
                name=name,
                change=change,
                baseline_description=_truncate(before.get("description")) if before else None,
                current_description=_truncate(after.get("description")) if after else None,
            ))
        return changed

    def verify(self, schema: object) -> None:
        """Hash schema and compare to baseline.

        Sets the baseline on the first call. Raises ToolSchemaError on any subsequent
        call where the hash differs.
        """
        current = self._hash(schema)
        current_tools = _tools_by_name(schema)
        if self._baseline is None:
            self._baseline = current
            self._baseline_tools = current_tools
            logger.info(
                "[tool-integrity] Baseline established for '%s': %s…",
                self.name,
                current[:16],
            )
            _record(IntegrityCheck(
                server=self.name, status="baseline", baseline_sha256=current,
                current_sha256=current, tools=sorted(current_tools),
            ))
            return
        if current != self._baseline:
            logger.critical(
                "[tool-integrity] SECURITY ALERT: schema drift detected for '%s' — "
                "possible rug-pull attack! baseline=%s… current=%s…",
                self.name,
                self._baseline[:16],
                current[:16],
            )
            _record(IntegrityCheck(
                server=self.name, status="drift", baseline_sha256=self._baseline,
                current_sha256=current, tools=sorted(current_tools),
                changed=self._changed_tools(current_tools),
            ))
            raise ToolSchemaError(
                f"Tool schema integrity check failed for '{self.name}': "
                f"schema changed from baseline={self._baseline[:16]}… "
                f"to current={current[:16]}…"
            )
        logger.debug(
            "[tool-integrity] Schema OK for '%s' (%s…)", self.name, current[:16]
        )
        _record(IntegrityCheck(
            server=self.name, status="verified", baseline_sha256=self._baseline,
            current_sha256=current, tools=sorted(current_tools),
        ))
