#!/usr/bin/env python3
"""Build the agent usage dashboard from the moesif-claims-analytics events in Moesif.

Reads the events the gateway policy (gateway-setup/policies/moesif-claims-analytics)
sends to Moesif, plus the gateway's own events for guardrail blocks (which the policy
never sees), through Moesif's Management API, and writes one self-contained HTML
page with two views: an overview of every agent, and a page per agent (click its name)
with its calls, LLM calls, tokens by type, cost, who (which end user) consumed what, and
what the guardrails blocked.
The page has no external dependencies, so it can be opened from disk or put on any
static host.

    export MOESIF_MANAGEMENT_TOKEN=...          # Management API key, scope read:events
    python3 gateway-setup/moesif-dashboard/agent_dashboard.py --from -7d
    python3 gateway-setup/moesif-dashboard/agent_dashboard.py --sample   # no Moesif needed

Standard library only: anyone with Python 3.10+ can run it.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import html
import json
import os
import random
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "dashboard.html"
DEFAULT_OUT = HERE / "out" / "agent-dashboard.html"
# The identity registry (see README.md, "Naming your agents and apps"): names agents and apps.
REPO_ROOT = HERE.parent.parent
IDENTITY_FILES = ("identities.json", "identities.local.json")
SOURCE = "moesif-claims-analytics"
DEFAULT_API_BASE = "https://api.moesif.com/v1"
# Moesif stores a metadata key's dots as underscores: the policy's "act.sub" claim
# arrives as metadata.claims.act_sub.
ACT_FIELD = "metadata.claims.act_sub"
# Agents are identified by their IS agent id (a Moesif user): act.sub when they act for a
# user, the token's subject (user_id) when they call on their own. These fields are the
# fallback for calls that carry neither, such as API-key calls.
DEFAULT_AGENT_FIELDS = ["metadata.applicationName", "metadata.auth.credentialId"]
NO_USER = "(no end user)"
ANONYMOUS = "anonymous"  # user_id of a request that names no user (gateway and policy alike)
UNKNOWN_AGENT = "(unidentified)"


# ── Reading fields ───────────────────────────────────────────────────────────


def dig(obj: Any, path: str) -> Any:
    """Follow a dotted path. Keys that themselves contain dots (claims keyed by the
    configured name, e.g. "act.sub", in an export that kept them) are tried whole first."""
    if not path:
        return obj
    if not isinstance(obj, dict):
        return None
    parts = path.split(".")
    for i in range(len(parts), 0, -1):
        key = ".".join(parts[:i])
        if key in obj:
            found = dig(obj[key], ".".join(parts[i:]))
            if found is not None:
                return found
    return None


def first_value(event: dict, fields: list[str]) -> str | None:
    for field in fields:
        value = dig(event, field)
        if value not in (None, "", []):
            return str(value)
    return None


def _num(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return None
    return None


def _epoch_ms(value: Any) -> int | None:
    if not isinstance(value, str) or not value:
        return None
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:  # Moesif stores UTC without an offset
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


def guardrail_fields(md: dict[str, Any], status: int) -> dict[str, str]:
    """Which guardrail stopped the call, why, and on which leg. From the gateway's own event:
    a guardrail that blocks ends the request before our policy's response phase, so the
    policy never sends one. Gateway builds before Dec 2026 send only the name."""
    raw_err, raw_gr = md.get("error"), None
    err: dict[str, Any] = raw_err if isinstance(raw_err, dict) else {}
    raw_gr = err.get("guardrail")
    gr: dict[str, Any] = raw_gr if isinstance(raw_gr, dict) else {}
    direction = str(err.get("direction") or "")
    if not direction and status < 400:
        # Blocked yet successful: the response was replaced (MCP tool-result screening
        # returns an error result with HTTP 200).
        direction = "Response"
    return {
        "g": str(md.get("guardrailName") or gr.get("name") or err.get("policy") or "(unnamed)"),
        "gr": str(gr.get("reason") or err.get("summary") or ""),
        "gd": direction,
    }


def is_guardrail_block(event: dict) -> bool:
    return dig(event, "metadata.isGuardrailHit") is True and not dig(event, "metadata.source")


def keep_events(events: list[dict]) -> list[dict]:
    """The policy's events, plus the gateway's own events for guardrail blocks, which the
    policy never sees. A block whose correlation id the policy also reported is dropped, so
    no call counts twice."""
    ours = [e for e in events if dig(e, "metadata.source") == SOURCE]
    reported = {dig(e, "metadata.correlationId") for e in ours} - {None, ""}
    blocks = [e for e in events if is_guardrail_block(e)
              and dig(e, "metadata.correlationId") not in reported]
    return ours + blocks


PROBE_MODEL = "probe"  # gateway-setup/validate.sh's checks: no real model, no real work


def drop_probes(events: list[dict]) -> list[dict]:
    """Leave out validate.sh's probe calls (model "probe") and model-list calls
    (/v1/models), as the Moesif Agent Usage charts do: they are setup checks, not agent work.
    A probe a guardrail blocked can't be told apart (the gateway's block event has no
    model), so it stays."""
    def probe(e: dict) -> bool:
        return (dig(e, "metadata.aiMetadata.model") == PROBE_MODEL
                or "/v1/models" in str(dig(e, "request.uri") or ""))
    kept = [e for e in events if not probe(e)]
    if len(kept) < len(events):
        print(f"  left out {len(events) - len(kept)} probe and model-list calls", file=sys.stderr)
    return kept


class Normalizer:
    """Turns a Moesif event into the compact record the page aggregates."""

    def __init__(self, agent_fields: list[str], user_field: str, agent_names: dict[str, str],
                 pseudonymize: bool, user_names: dict[str, str] | None = None,
                 aliases: dict[str, str] | None = None, caller_names: dict[str, str] | None = None,
                 agent_ids: set[str] | None = None, app_ids: set[str] | None = None):
        self.agent_fields = agent_fields
        self.user_field = user_field
        self.agent_names = agent_names
        self.user_names = user_names or {}
        self.aliases = aliases or {}  # application name or client id -> IS agent id
        # Display names only: any named Moesif profile, so a client that calls with its own
        # token (the BOA backend) shows its name. Never used to decide who is an agent.
        self.caller_names = caller_names or {}
        # Who is an agent: profiles with user_type agent and the registry's agent IDs (both in
        # agent_names), act.sub ids, and the agent ids aliases point to. A caller that is none
        # of these is an app. app_ids: profiles with user_type app, a client, never a person.
        self.agent_ids = (set(agent_names) | set(agent_names.values()) | set(self.aliases.values())
                          | (agent_ids or set()))
        self.app_ids = app_ids or set()
        self._key = secrets.token_bytes(32) if pseudonymize else None

    def agent_id(self, event: dict, user_raw: str | None) -> str | None:
        """The IS agent id first (see ACT_FIELD), then the fallback fields, mapped onto the
        agent id they were seen with (learn_aliases) so one agent is one row."""
        act = first_value(event, [ACT_FIELD])
        if act:
            return act
        if user_raw and user_raw in self.agent_ids:
            return user_raw
        raw = first_value(event, self.agent_fields)
        return self.aliases.get(raw, raw) if raw else None

    def _user_label(self, raw: str) -> str:
        if self._key is not None:
            return "user-" + hmac.new(self._key, raw.encode(), hashlib.sha256).hexdigest()[:8]
        return self.user_names.get(raw, raw)

    def __call__(self, event: dict) -> dict | None:
        t = _epoch_ms(dig(event, "request.time"))
        if t is None:
            return None
        meta = event.get("metadata")
        md: dict[str, Any] = meta if isinstance(meta, dict) else {}

        user_raw = first_value(event, [self.user_field])
        agent_raw = self.agent_id(event, user_raw)
        key = agent_raw or ""
        agent = self.agent_names.get(key) or self.caller_names.get(key) or agent_raw or UNKNOWN_AGENT

        # With an agent's own token the token's subject is the agent, not a person, and with
        # an API key there is no user at all ("anonymous"): such a call has no end user.
        credential = first_value(event, ["metadata.auth.credentialId"])
        if (not user_raw or user_raw in (ANONYMOUS, agent_raw, credential)
                or user_raw in self.agent_ids or user_raw in self.app_ids):
            user = NO_USER
        else:
            user = self._user_label(user_raw)

        # The policy uses the built-in event's nesting: aiTokenUsage and aiMetadata.
        record = self._usage(md)
        record.update({
            "t": t,
            "a": agent,
            "u": user,
            "c": first_value(event, ["company_id"]) or "",
            "api": str(md.get("apiName") or md.get("apiContext") or dig(event, "request.uri") or ""),
            "st": int(_num(dig(event, "response.status")) or 0),
            "d": _num(md.get("duration")),
        })
        record["ct"] = self.call_type(agent_raw, user != NO_USER)
        if md.get("isGuardrailHit") is True:
            record.update(guardrail_fields(md, record["st"]))
        return record

    def call_type(self, caller: str | None, has_user: bool) -> str:
        """How the call was made: an agent for a user (obo), an agent on its own (agent), a
        user directly through an app (user), or an app on its own (app). An agent call whose
        event names a user is on that user's behalf even without act.sub: the gateway's own
        events (guardrail blocks) carry no claims."""
        if caller is None:
            return "user" if has_user else "unknown"
        if caller in self.agent_ids:
            return "obo" if has_user else "agent"
        return "user" if has_user else "app"

    @staticmethod
    def _usage(md: dict[str, Any]) -> dict[str, Any]:
        tu = md.get("aiTokenUsage")
        tokens: dict[str, Any] = tu if isinstance(tu, dict) else {}
        ai_md = md.get("aiMetadata")
        ai: dict[str, Any] = ai_md if isinstance(ai_md, dict) else {}
        prompt = _num(tokens.get("promptTokens"))
        cache_read = _num(tokens.get("cacheReadTokens"))
        cache_write = _num(tokens.get("cacheCreationTokens"))
        output = _num(tokens.get("completionTokens"))
        input_total = _num(tokens.get("inputTokensTotal"))
        if input_total is None and prompt is not None:
            input_total = prompt + (cache_read or 0) + (cache_write or 0)
        has_tokens = any(v is not None for v in (input_total, output, cache_read))
        api_type = str(md.get("apiType") or "")
        model = str(ai.get("model") or "")
        is_llm = "llm" in api_type.lower() or bool(model) or has_tokens
        cr, cw = cache_read or 0, cache_write or 0

        return {
            "k": 1 if is_llm else 0,
            "m": model,
            "cost": _num(ai.get("llmCost")),
            "tk": 1 if has_tokens else 0,
            "iu": max((input_total or 0) - cr - cw, 0),
            "cr": cr,
            "cw": cw,
            "o": output or 0,
        }


# ── Moesif Management API ────────────────────────────────────────────────────


class MoesifSearch:
    def __init__(self, token: str, api_base: str, app_id: str | None):
        if urllib.parse.urlsplit(api_base).scheme != "https":
            # The management token goes in every request: never over plain HTTP or file:.
            raise SystemExit(f"--api-base must be an https URL, got {api_base!r}")
        self.token = token
        self.api_base = api_base.rstrip("/")
        self.app_id = app_id

    def _post(self, base: str, params: dict[str, str], body: dict, index: str = "events") -> dict:
        query = urllib.parse.urlencode(params)
        req = urllib.request.Request(  # noqa: S310 (https enforced in __init__)
            f"{base}/search/~/search/{index}?{query}",
            data=json.dumps(body).encode(),
            method="POST",
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json",
                     "Accept": "application/json", "User-Agent": "agent-dashboard/1.0"},
        )
        with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310 (https enforced in __init__)
            return json.load(resp)

    def search(self, params: dict[str, str], body: dict, index: str = "events") -> dict:
        if self.app_id:
            params = {**params, "app_id": self.app_id}
        try:
            return self._post(self.api_base, params, body, index)
        except urllib.error.HTTPError as err:
            # The API reference shows the search path both with and without /v1.
            if err.code == 404 and self.api_base.endswith("/v1"):
                return self._post(self.api_base[: -len("/v1")], params, body, index)
            raise


def fetch_profiles(client: MoesifSearch, user_ids: list[str]) -> dict[str, dict]:
    """The Moesif user profiles of these user_ids (user_id -> metadata). server sends them:
    customers at sign-in (name, country, team, account_type, user_type "customer"), agents
    at startup (name, user_type "agent"). Without read:users, or with none sent yet, the
    page shows ids instead of names."""
    profiles: dict[str, dict] = {}
    for i in range(0, len(user_ids), 500):
        chunk = user_ids[i:i + 500]
        body = {"query": {"terms": {"user_id": chunk}}, "size": len(chunk)}
        try:
            hits = hits_of(client.search({}, body, index="users"))
        except urllib.error.HTTPError as err:
            print(f"  note: could not read user profiles ({err.code}); the page shows user ids."
                  " The key needs read:users.", file=sys.stderr)
            return profiles
        for hit in hits:
            # The Search API returns a profile's metadata as "body" (the name is also copied
            # to the top level); "metadata" is what the Collector API was sent.
            meta = next((m for m in (hit.get("body"), hit.get("metadata")) if isinstance(m, dict)), {})
            meta = {**meta, "name": meta.get("name") or hit.get("name")}
            if hit.get("user_id") and meta["name"]:
                profiles[str(hit["user_id"])] = meta
    return profiles


def profile_names(profiles: dict[str, dict]) -> tuple[dict[str, str], dict[str, str]]:
    """(agent id -> name, customer id -> label) from the profiles. Two customers with the
    same name get their id's start appended, so they stay apart on the page."""
    agents = {uid: str(m["name"]) for uid, m in profiles.items() if m.get("user_type") == "agent" and m.get("name")}
    customers = {uid: str(m["name"]) for uid, m in profiles.items() if uid not in agents and m.get("name")}
    counts: dict[str, int] = {}
    for name in customers.values():
        counts[name] = counts.get(name, 0) + 1
    return agents, {uid: (f"{name} ({uid[:8]})" if counts[name] > 1 else name) for uid, name in customers.items()}


def learn_aliases(events: list[dict], fallback_fields: list[str], user_field: str,
                  agent_ids: set[str]) -> dict[str, str]:
    """Fallback identifier (application name, client id) -> IS agent id, from the events
    that carry both: a token call names the agent and, since the gateway maps the token's
    client to its application, the application too. API-key calls, which name only the
    application, then join the same agent. A value seen with two agents is left alone."""
    seen: dict[str, set[str]] = {}
    for event in events:
        user = first_value(event, [user_field])
        identity = first_value(event, [ACT_FIELD]) or (user if user in agent_ids else None)
        if not identity:
            continue
        for field in fallback_fields:
            value = first_value(event, [field])
            if value and value != identity:
                seen.setdefault(value, set()).add(identity)
    return {value: next(iter(ids)) for value, ids in seen.items() if len(ids) == 1}


def hits_of(response: dict) -> list[dict]:
    hits = response.get("hits")
    if isinstance(hits, dict):
        hits = hits.get("hits")
    if not isinstance(hits, list):
        return []
    out = []
    for hit in hits:
        if isinstance(hit, dict):
            source = hit.get("_source", hit)
            if isinstance(source, dict):
                out.append({**source, "_hit_id": hit.get("_id") or source.get("id")})
    return out


def fetch_events(client: MoesifSearch, date_from: str, date_to: str, page_size: int,
                 max_events: int, all_sources: bool) -> list[dict]:
    """Pages through the window by time: each page starts at the last event's time
    (the API documents from/to and sort, not offsets), duplicates dropped by id."""
    body: dict[str, Any] = {"sort": [{"request.time": "asc"}], "size": page_size}
    if not all_sources:  # the policy's events, and the gateway's own for guardrail blocks
        body["post_filter"] = {"bool": {"minimum_should_match": 1, "should": [
            {"match": {"metadata.source": SOURCE}},
            {"term": {"metadata.isGuardrailHit": True}},
        ]}}
    events: list[dict] = []
    seen: set[str] = set()
    cursor = date_from
    while len(events) < max_events:
        page = hits_of(client.search({"from": cursor, "to": date_to}, body))
        fresh = 0
        for ev in page:
            key = str(ev.get("_hit_id") or ev.get("transaction_id") or json.dumps(ev, sort_keys=True))
            if key in seen:
                continue
            seen.add(key)
            fresh += 1
            events.append(ev)
        print(f"  fetched {len(page)} events from {cursor} ({fresh} new, {len(events)} total)",
              file=sys.stderr)
        if len(page) < page_size:
            break
        last = dig(page[-1], "request.time")
        if fresh == 0 or not isinstance(last, str) or last == cursor:
            print("  warning: more events share one timestamp than --page-size; stopping here."
                  " Raise --page-size to read them all.", file=sys.stderr)
            break
        cursor = last
    if len(events) >= max_events:
        print(f"  warning: stopped at --max-events {max_events}; the dashboard is partial.",
              file=sys.stderr)
    if not all_sources:  # the server filter is a text match; keep exact matches only
        events = keep_events(events)
    return events[:max_events]


# ── Sample data (for a preview without Moesif) ──────────────────────────────


SAMPLE_GUARDRAILS = [  # (name, policy, reason, direction)
    ("SemanticPromptGuard", "semantic-prompt-guard",
     "Violation of applied semantic prompt guard constraints detected.", "Request"),
    ("regex-guardrail", "regex-guardrail", "Violation of regular expression detected.", "Request"),
    ("AzureContentSafetyContentModeration", "azure-content-safety-content-moderation",
     "Violation of Azure content safety content moderation detected.", "Response"),
]


def sample_block(rng: random.Random, md: dict[str, Any], mcp: bool) -> dict[str, Any]:
    """A guardrail block as the gateway's own event reports it: no source, no tokens, no
    claims, and for an MCP tool result an error result with HTTP 200."""
    keep = ("apiName", "apiType", "applicationId", "applicationName", "duration", "auth")
    out = {k: v for k, v in md.items() if k in keep}
    if mcp:
        out.update(isGuardrailHit=True, guardrailName="TypesafeJevMcpToolResultScreening",
                   mcpAnalytics={"capability": "TOOL", "isError": True, "capabilityName": "get_agencies"})
        return out
    name, policy_name, reason, direction = rng.choice(SAMPLE_GUARDRAILS)
    out.update(isGuardrailHit=True, guardrailName=name, errorCode=422, error={
        "type": "guardrail", "policy": policy_name, "direction": direction, "errorCode": 422,
        "guardrail": {"name": name, "reason": reason, "action": "GUARDRAIL_INTERVENED"}})
    return out


def sample_events(now: datetime, days: int = 7) -> tuple[list[dict], dict[str, str]]:
    rng = random.Random(7)  # noqa: S311 (sample data, not security)
    agents = {
        "11111111-aaaa-4000-8000-000000000001": "Transactions Agent",
        "22222222-bbbb-4000-8000-000000000002": "Savings Goals Agent",
        "33333333-cccc-4000-8000-000000000003": "Tax Agent",
    }
    weights = {"Transactions Agent": 6, "Savings Goals Agent": 3, "Tax Agent": 1}
    users = [f"{n}@example.com" for n in
             ("thor", "freya", "loki", "sif", "heimdall", "idun", "bragi", "tyr")]
    models = [("claude-haiku-5-5", 0.000001, 0.000005), ("claude-sonnet-5-5", 0.000003, 0.000015)]
    tools = [("Agencies MCP", "Mcp"), ("Transactions API", "RestApi"), ("Savings A2A", "A2A")]
    events = []
    start = now - timedelta(days=days)
    for _ in range(1400):
        client_id = rng.choices(list(agents), weights=[weights[n] for n in agents.values()])[0]
        when = start + timedelta(seconds=rng.uniform(0, days * 86400))
        user = rng.choices(users, weights=[8, 6, 5, 3, 2, 2, 1, 1])[0]
        status = rng.choices([200, 429, 500, 422], weights=[93, 2, 1, 4])[0]
        llm, api = rng.random() < 0.7, ""
        if llm:  # an LLM call: the agent's application API key, no end user
            model, p_in, p_out = models[0] if rng.random() < 0.75 else models[1]
            prompt = rng.randint(20, 900)
            cache_read = rng.choice([0, 0, 3800, 4200, 6100])
            cache_write = 0 if cache_read else rng.choice([0, 3900])
            out = rng.randint(40, 700) if status == 200 else 0
            md: dict[str, Any] = {
                "apiName": "Bank of Asgard - LLM v2 (guardrails)", "apiType": "LlmProxy",
                "applicationId": client_id, "applicationName": agents[client_id],
                "aiMetadata": {
                    "model": model, "vendorName": "anthropic", "vendorVersion": "v1",
                    "llmCost": round(prompt * p_in + cache_read * p_in * 0.1
                                     + cache_write * p_in * 1.25 + out * p_out, 7),
                },
                "aiTokenUsage": {
                    "promptTokens": prompt, "completionTokens": out,
                    "totalTokens": prompt + cache_read + cache_write + out,
                    "cacheReadTokens": cache_read, "cacheCreationTokens": cache_write,
                    "inputTokensTotal": prompt + cache_read + cache_write, "hour": when.hour,
                },
                "duration": rng.randint(600, 6000),
                "auth": {"authenticated": True, "type": "apikey"},
            }
            user_id = "anonymous"
            if agents[client_id] == "Transactions Agent" and rng.random() < 0.8:
                # GATEWAY_AUTH_MODE=identity: the user's token exchanged for the LLM gateway
                # (sub = user, act.sub = agent); the rest, before consent, its own token.
                md["auth"] = {"authenticated": True, "type": "jwt", "credentialId": client_id}
                md["claims"] = {"act_sub": client_id}
                user_id = user
        else:  # a tool call on the user's behalf: OBO token, sub = user, act.sub = agent
            api, kind = rng.choice(tools)
            md = {"apiName": api, "apiType": kind, "duration": rng.randint(40, 900),
                  "auth": {"authenticated": True, "type": "jwt", "credentialId": client_id},
                  "claims": {"act_sub": client_id}}
            user_id = user
        mcp_block = not llm and api == "Agencies MCP" and rng.random() < 0.1
        if (llm and status == 422) or mcp_block:
            md = sample_block(rng, md, mcp_block)
            status = 200 if mcp_block else 422
        else:
            status = 200 if status == 422 else status  # only guardrails answer 422
            md["source"] = SOURCE
        events.append({
            "request": {"time": when.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3], "verb": "POST"},
            "response": {"status": status},
            "user_id": user_id,
            "metadata": md,
        })
    events.extend(sample_app_events(rng, start, days, users))
    return events, agents


SAMPLE_CALLERS = {"boa-backend-client": "BOA Backend", "boa-web-client": "Bank of Asgard web app"}


def sample_app_events(rng: random.Random, start: datetime, days: int, users: list[str]) -> list[dict]:
    """Calls no agent makes: the backend with its own client-credentials token (an app), a
    chatbot with its API key (an app, LLM), and customers with their own token through the
    web app (users directly)."""
    out = []
    shapes = [  # (count, user, credential, application, api, api type, priced)
        (160, None, "boa-backend-client", None, "Transactions API", "RestApi", False),
        (90, None, None, "AI Chatbot (Anthropic)", "Bank of Asgard - LLM v1 (passthrough)", "LlmProxy", True),
        (120, "user", "boa-web-client", None, "Transactions API", "RestApi", False),
    ]
    for count, who, credential, app, api, kind, priced in shapes:
        for _ in range(count):
            when = start + timedelta(seconds=rng.uniform(0, days * 86400))
            md: dict[str, Any] = {"apiName": api, "apiType": kind, "source": SOURCE,
                                  "duration": rng.randint(40, 900)}
            if credential:
                md["auth"] = {"authenticated": True, "type": "jwt", "credentialId": credential}
            if app:
                md.update(applicationName=app, auth={"authenticated": True, "type": "apikey"})
            if priced:
                prompt, output = rng.randint(30, 600), rng.randint(40, 500)
                md["aiMetadata"] = {"model": "claude-haiku-5-5", "llmCost": round(prompt * 1e-6 + output * 5e-6, 7)}
                md["aiTokenUsage"] = {"promptTokens": prompt, "completionTokens": output,
                                      "inputTokensTotal": prompt, "totalTokens": prompt + output}
            user_id = rng.choice(users) if who else (credential or ANONYMOUS)
            out.append({"request": {"time": when.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3], "verb": "POST"},
                        "response": {"status": rng.choices([200, 500], weights=[98, 2])[0]},
                        "user_id": user_id, "metadata": md})
    return out


# ── Output ───────────────────────────────────────────────────────────────────


IDENTIFIER_FIELDS = ("labels", "gatewayApps", "clientIds")
TEXT_FIELDS = ("name", "kind", "agentId")


def valid_fields(fields: object, where: str) -> dict[str, Any]:
    """The fields of one component that have the expected type: the identifier fields a list
    of strings, name, kind and agentId a string. Anything else is reported and left out."""
    if not isinstance(fields, dict):
        print(f"  {where} is not an object — skipped", file=sys.stderr)
        return {}
    valid: dict[str, Any] = {}
    for field in (*IDENTIFIER_FIELDS, *TEXT_FIELDS):
        value = fields.get(field)
        if value is None:
            continue
        if field in IDENTIFIER_FIELDS:
            ok = isinstance(value, list) and all(isinstance(v, str) for v in value)
        else:
            ok = isinstance(value, str)
        if ok:
            valid[field] = value
        else:
            kind = "a list of strings" if field in IDENTIFIER_FIELDS else "a string"
            print(f"  {where}: {field} is not {kind} — skipped", file=sys.stderr)
    return valid


def load_identities(root: Path) -> dict[str, dict[str, Any]]:
    """The registry's components, identities.local.json's fields added to identities.json's:
    lists joined, values replaced. A missing file is skipped; an unreadable file, or a field
    of the wrong type, is reported and skipped."""
    components: dict[str, dict[str, Any]] = {}
    for name in IDENTITY_FILES:
        path = root / name
        if not path.exists():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as err:
            print(f"  {path}: {err} — file skipped", file=sys.stderr)
            continue
        loaded = data.get("components") if isinstance(data, dict) else None
        if not isinstance(loaded, dict):
            print(f'  {path}: "components" is not an object — file skipped', file=sys.stderr)
            continue
        for key, raw in loaded.items():
            fields = valid_fields(raw, f"{name}: {key}")
            if not fields:
                continue
            into = components.setdefault(key, {})
            for field, value in fields.items():
                if isinstance(value, list):
                    known = into.setdefault(field, [])
                    known.extend(v for v in value if v not in known)
                else:
                    into[field] = value
    return components


def registry_names(components: dict[str, dict[str, Any]]) -> tuple[dict[str, str], dict[str, str]]:
    """(agent identifier -> name, app client ID -> name). An agent's identifiers are its IS
    agent ID, its applications' client IDs and its gateway applications' names (on API-key
    calls); an app's are its client IDs."""
    agents: dict[str, str] = {}
    apps: dict[str, str] = {}
    for fields in components.values():
        name = fields.get("name")
        if not isinstance(name, str) or not name:
            continue
        ids = [fields.get("agentId"), *(fields.get("clientIds") or [])]
        if fields.get("kind") == "agent":
            agents.update({str(i): name for i in [*ids, *(fields.get("gatewayApps") or [])] if i})
        elif fields.get("kind") == "app":
            apps.update({str(i): name for i in ids if i})
    return agents, apps


def resolve_time(value: str, now: datetime) -> str:
    """Moesif accepts relative times itself; the page needs absolute ones."""
    v = value.strip()
    if v == "now":
        return now.isoformat(timespec="seconds")
    if v.startswith("-") and v[-1] in "mhdwM" and v[1:-1].isdigit():
        n = int(v[1:-1])
        delta = {"m": timedelta(minutes=n), "h": timedelta(hours=n), "d": timedelta(days=n),
                 "w": timedelta(weeks=n), "M": timedelta(days=30 * n)}[v[-1]]
        return (now - delta).isoformat(timespec="seconds")
    return v


def https_url(value: str) -> str:
    """An https link or nothing: the value becomes a link on the page, so no javascript: or
    file: URLs."""
    if value and urllib.parse.urlsplit(value).scheme != "https":
        raise argparse.ArgumentTypeError(f"not an https:// link: {value[:40]}")
    return value


def render(records: list[dict], title: str, window: tuple[str, str], sample: bool,
           out: Path, live_events_url: str | None = None) -> None:
    payload = {
        "title": title,
        "liveEventsUrl": live_events_url,
        "from": window[0],
        "to": window[1],
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "sample": sample,
        "noUser": NO_USER,
        "events": sorted(records, key=lambda r: r["t"]),
    }
    data = json.dumps(payload, separators=(",", ":")).replace("<", "\\u003c")
    page = TEMPLATE.read_text(encoding="utf-8")
    page = page.replace("__TITLE__", html.escape(title)).replace("__DATA__", data)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(page, encoding="utf-8")


def attach_relative_times(argv: list[str]) -> list[str]:
    """argparse reads "--from -7d" as two options, since -7d starts with a dash; join such a
    value to its option ("--from=-7d") so the documented form works."""
    out: list[str] = []
    i = 0
    while i < len(argv):
        if argv[i] in ("--from", "--to") and i + 1 < len(argv) and argv[i + 1].startswith("-"):
            out.append(f"{argv[i]}={argv[i + 1]}")
            i += 2
        else:
            out.append(argv[i])
            i += 1
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--from", dest="date_from", default="-7d",
                    help="window start: relative (-24h, -7d, -1M) or ISO date-time (default -7d)")
    ap.add_argument("--to", dest="date_to", default="now", help="window end (default now)")
    ap.add_argument("--app-id", default=os.environ.get("MOESIF_APP_ID"),
                    help="Moesif application to read (Management API app_id; default: the key's"
                         " own app). Env MOESIF_APP_ID")
    ap.add_argument("--api-base", default=os.environ.get("MOESIF_API_BASE", DEFAULT_API_BASE))
    ap.add_argument("--identities", type=Path, default=REPO_ROOT,
                    help="folder holding the identity registry, identities.json and"
                         " identities.local.json (default: the repository root)")
    ap.add_argument("--agent-field", action="append", dest="agent_fields",
                    help="event field naming the agent when the call carries no IS agent id"
                         " (act.sub, or a user_id that is an agent); repeat for fallbacks, first"
                         f" non-empty wins (default {' then '.join(DEFAULT_AGENT_FIELDS)})")
    ap.add_argument("--user-field", default="user_id",
                    help="event field naming the end user (default user_id)")
    ap.add_argument("--all-sources", action="store_true",
                    help=f"keep every event, not only metadata.source={SOURCE} and the gateway's"
                         " guardrail blocks (use when the policy has its own Moesif application)")
    ap.add_argument("--pseudonymize-users", action="store_true",
                    help="replace user ids with per-run pseudonyms before they reach the page")
    ap.add_argument("--no-profiles", action="store_true",
                    help="don't read Moesif user profiles: show user and agent ids, not names")
    ap.add_argument("--page-size", type=int, default=1000)
    ap.add_argument("--max-events", type=int, default=100_000)
    ap.add_argument("--live-events-url", type=https_url,  # argparse checks the env default too
                    default=os.environ.get("MOESIF_LIVE_EVENTS_URL") or None,
                    help="https link to a Moesif events workspace (copy it from the browser); the"
                         " page links to it for individual calls. Env MOESIF_LIVE_EVENTS_URL")
    ap.add_argument("--title", default="Agent usage")
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--events-file", type=Path,
                    help="read events from a JSON file (a list, or a search response) instead of Moesif")
    ap.add_argument("--sample", action="store_true", help="build from generated sample events")
    args = ap.parse_args(attach_relative_times(sys.argv[1:]))

    now = datetime.now(timezone.utc)
    client: MoesifSearch | None = None
    agent_names, registry_apps = registry_names(load_identities(args.identities))
    window = (resolve_time(args.date_from, now), resolve_time(args.date_to, now))

    # Display names for callers: the registry's apps, then any named profile.
    caller_names: dict[str, str] = dict(registry_apps)
    app_ids: set[str] = set(registry_apps)  # clients, never people: the registry's and user_type app
    if args.sample:
        raw, agent_names = sample_events(now)
        caller_names, app_ids = dict(SAMPLE_CALLERS), {"boa-backend-client"}
        window = ((now - timedelta(days=7)).isoformat(timespec="seconds"),
                  now.isoformat(timespec="seconds"))
    elif args.events_file:
        loaded = json.loads(args.events_file.read_text(encoding="utf-8"))
        raw = loaded if isinstance(loaded, list) else hits_of(loaded)
        if not args.all_sources:
            raw = keep_events(raw)
    else:
        token = os.environ.get("MOESIF_MANAGEMENT_TOKEN", "").strip()
        if not token:
            ap.error("set MOESIF_MANAGEMENT_TOKEN (Moesif Management API key with read:events),"
                     " or use --sample / --events-file")
        print(f"Reading {SOURCE} events from Moesif, {args.date_from} to {args.date_to}…",
              file=sys.stderr)
        client = MoesifSearch(token, args.api_base, args.app_id)
        try:
            raw = fetch_events(client, args.date_from, args.date_to, args.page_size,
                               args.max_events, args.all_sources)
        except urllib.error.HTTPError as err:
            detail = err.read(500).decode("utf-8", "replace")
            print(f"Moesif API error {err.code}: {detail}", file=sys.stderr)
            return 1
        except urllib.error.URLError as err:
            print(f"Cannot reach Moesif: {err.reason}", file=sys.stderr)
            return 1

    raw = drop_probes(raw)
    fallback_fields = args.agent_fields or DEFAULT_AGENT_FIELDS
    act_ids = {a for a in (first_value(e, [ACT_FIELD]) for e in raw) if a}
    user_names: dict[str, str] = {}
    if client is not None and not args.no_profiles:
        # Agents are Moesif users too: read the profiles of the act.sub ids as well, so an
        # agent that only ever acts for users still gets its name.
        ids = {u for u in (first_value(e, [args.user_field]) for e in raw) if u and u != ANONYMOUS}
        profiles = fetch_profiles(client, sorted(ids | act_ids))
        profile_agents, user_names = profile_names(profiles)
        caller_names = {**{uid: str(m["name"]) for uid, m in profiles.items()}, **registry_apps}
        app_ids |= {uid for uid, m in profiles.items() if m.get("user_type") in ("app", "service")}
        agent_names = {**profile_agents, **agent_names}  # the registry wins
    aliases = learn_aliases(raw, fallback_fields, args.user_field, set(agent_names) | act_ids)
    normalize = Normalizer(fallback_fields, args.user_field, agent_names,
                           args.pseudonymize_users, user_names, aliases, caller_names,
                           act_ids, app_ids)
    records = [r for r in (normalize(e) for e in raw) if r is not None]
    render(records, args.title, window, args.sample, args.out, args.live_events_url)

    agents = sorted({r["a"] for r in records})
    print(f"Wrote {args.out} ({len(records)} events, {len(agents)} callers: {', '.join(agents) or '-'})")
    if UNKNOWN_AGENT in agents:
        print(f"  note: some events carry none of {args.agent_fields or DEFAULT_AGENT_FIELDS};"
              f" they show as {UNKNOWN_AGENT}.", file=sys.stderr)
    named = set(agent_names.values()) | set(caller_names.values()) | {UNKNOWN_AGENT}
    unnamed = [a for a in agents if a not in named]
    if unnamed:
        print(f"  note: shown as found on the events: {', '.join(unnamed)}. Name them in"
              " identities.local.json at the repository root (see identities.local.example.json):"
              " an agent's agentId or clientIds, an app's clientIds. An id named nowhere counts as"
              " an app when it calls without a user.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
