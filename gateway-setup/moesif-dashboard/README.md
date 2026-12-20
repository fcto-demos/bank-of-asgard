# Agent usage dashboard (Moesif)

`agent_dashboard.py` reads the events that the [moesif-claims-analytics](../policies/moesif-claims-analytics/README.md) gateway policy sends to Moesif, plus the gateway's own events for guardrail blocks, and builds a single HTML page from them. The page has two views:

- **All callers** (the overview): totals across every caller, how the calls were made, and an Agents and apps table, one row per caller with its kind (agent or app), its calls on its own and for users, tokens, cache hit rate, cost and share of cost, end users, errors and guardrail blocks. Click a caller's name to open its page.
- **One caller** (`#agent=<name>`): the same charts and tables for that agent or app alone, with "← All callers" to go back.

For each caller you see:

- how its calls were made, in four ways (see below), with calls, share, LLM calls, cost, end users, errors and blocks for each
- its calls through the gateway: LLM calls, plus the tool and API calls it makes (MCP, A2A, REST)
- LLM cost (USD), from the gateway's `llm-cost` policy
- tokens by type: uncached input, cache read, cache write, output, and the cache hit rate
- who consumed what: one row per end user, with calls, tokens, cost and share of cost
- models, the APIs called, errors, and latency (median and p95)
- guardrail blocks: one row per guardrail, with whether it checked the request or the response, the reason it gave, the API, the agents and end users concerned, and when it last blocked

Individual calls aren't listed: the page links to a Moesif events workspace instead (`--live-events-url`), which is always current and shows each call in full.

Filters for caller, period (24 hours, 7 or 30 days, or the whole export), traffic type and "Made by" (one of the four ways) are at the top; the Caller filter switches pages too, and clicking a way in "How calls were made" sets "Made by". The page and the filters are kept in the URL, so Back returns to the previous page, and a link or bookmark can point at one agent. Each chart has a table view. The page follows the system's light or dark theme and has a toggle.

The script uses only the Python standard library, so it runs anywhere with Python 3.10 or later. The page it writes is self-contained, with no scripts or fonts loaded from elsewhere. Open it from disk or put it on any static host.

## Try it without Moesif

```bash
python3 gateway-setup/moesif-dashboard/agent_dashboard.py --sample
open gateway-setup/moesif-dashboard/out/agent-dashboard.html
```

`--sample` generates a week of made-up traffic for three agents. The page says so in a banner.

## Build it from Moesif

1. In Moesif, create a Management API key with the `read:events` and `read:users` scopes (`read:users` gives names; without it the page shows ids) (bottom-left menu → API keys). Export it in your shell. The script reads it only from the environment, never from a file or the command line:

   ```bash
   read -rs MOESIF_MANAGEMENT_TOKEN && export MOESIF_MANAGEMENT_TOKEN
   ```

2. Name your agents and apps in the identity registry, `identities.json` and `identities.local.json` at the repository root (see "Naming your agents and apps" in the root README). An agent is identified by its IS agent id, which is also its Moesif user id: the `act.sub` claim when it acts for a user (stored in Moesif as `metadata.claims.act_sub`), or the call's `user_id` when it calls with its own token. An agent that authenticates as an app (the tax agent's BOA-Agent-Tax) is identified by that app's client ID. Calls that carry no ID, such as API-key calls, are identified by the gateway application name (`metadata.applicationName`, for example `Bank of Asgard - Tax Agent`). The registry lists all of these per agent; the script also joins an application name to the agent it appears with on token calls. Agents and apps with a Moesif profile (sent by `server` from the same registry, see below) are named from it too; the registry wins. Identifiers named nowhere show up as they are, and the script lists them when it finishes.

3. Build:

   ```bash
   python3 gateway-setup/moesif-dashboard/agent_dashboard.py --from -7d
   ```

   The page is written to `gateway-setup/moesif-dashboard/out/agent-dashboard.html` (gitignored). Re-run the script to refresh it, for example from cron or a CI job.

### Options

| Option | Default | Meaning |
|---|---|---|
| `--from`, `--to` | `-7d`, `now` | Window to read: relative (`-24h`, `-7d`, `-1M`) or an ISO date-time. |
| `--app-id` | the key's app | Moesif application to read (`MOESIF_APP_ID`). Use it when the policy has its own Moesif application, as its README recommends. |
| `--all-sources` | off | Keep every event. By default only events with `metadata.source = moesif-claims-analytics` are kept, plus the built-in publisher's events for guardrail blocks (which the policy never sees), so the built-in events for the same requests aren't counted twice. In a Moesif application only the policy writes to, either setting gives the same result. |
| `--identities DIR` | the repository root | Folder holding the identity registry (`identities.json`, `identities.local.json`). |
| `--agent-field PATH` | `metadata.applicationName`, then `metadata.auth.credentialId` | Event field that names the agent on calls with no IS agent id (`act.sub`, or a `user_id` that is an agent). Repeat it to give fallbacks; the first non-empty one wins. `act.sub` reaches Moesif only if the policy's `claims` parameter lists it, as `metadata.claims.act_sub`: Moesif stores the dots in a metadata key as underscores. |
| `--user-field PATH` | `user_id` | Event field that names the end user. |
| `--pseudonymize-users` | off | Replace user ids with pseudonyms before they reach the page. They are random for each run, so they don't match from one build to the next. |
| `--no-profiles` | off | Don't read Moesif user profiles: show user and agent ids instead of names. |
| `--live-events-url URL` | `MOESIF_LIVE_EVENTS_URL` | Link to a Moesif events workspace, for example one filtered on `metadata.source = moesif-claims-analytics` and `metadata.apiType = LlmProxy`. Copy it from the browser; it must be `https://`. Without it, the page has no link to individual calls. |
| `--title` | `Agent usage` | Page title. |
| `--out FILE` | `out/agent-dashboard.html` | Where to write the page. |
| `--events-file FILE` | | Build from saved events instead (a JSON list, or a saved search response). |
| `--api-base URL` | `https://api.moesif.com/v1` | Management API base URL (`MOESIF_API_BASE`). Only https is accepted. |
| `--page-size`, `--max-events` | `1000`, `100000` | Paging. The script reads the window in time order, one page at a time, and stops at `--max-events` with a warning. |

## How the figures are worked out

- **Left out.** `validate.sh`'s probe calls (model `probe`) and model-list calls (`/v1/models`), as in the Moesif Agent Usage charts: they are setup checks, not agent work. A probe that a guardrail blocked still counts, because the gateway's block event names no model.
- **How a call was made.** Each call is one of four ways, from who called and whether for a user:
  - *Agent for a user*: the token carries the agent in `act.sub` (an on-behalf-of token), or an agent's call names a user (the gateway's own guardrail-block events carry no claims).
  - *Agent on its own*: an agent with its own token (`user_id` is the agent's id) or its application's API key, and no user.
  - *User directly*: a user's own token, through a caller that is not an agent (for example the web app).
  - *App on its own*: a caller that is not an agent, with no user: a client with its own credentials, such as the BOA backend or a chatbot with an API key.

  An agent is an identifier of an `agent` component in the identity registry (IS agent ID, client IDs, gateway application names), an id in a Moesif profile with `user_type: agent`, an id seen in `act.sub`, or the agent such an id is learned from (see Agent). Every other caller is an app. A `user_id` that is a profile with `user_type: app` is the client itself, never a person. Calls with no caller at all show as *Unidentified*.
- **Agent.** The IS agent id: `act.sub`, or else the `user_id` when it is a known agent's id (an agent calling with its own token). Without either, the first field from `--agent-field`, mapped to the agent id it appears with on token calls. The id is then named through the identity registry and the agents' Moesif profiles. Events that carry none of these are grouped as `(unidentified)`.
- **User.** The `user_id`, shown as the name in its Moesif profile when there is one (two users with the same name get the start of their id appended). A call whose `user_id` is `anonymous` or the agent itself has no end user.
- **LLM call.** An event whose `apiType` contains "llm", or that reports a model or token usage. Every other event counts as a tool or API call.
- **Tokens.** Read from `metadata.aiTokenUsage`, the built-in event's nesting, which the policy uses too. Cache read is `cacheReadTokens` and cache write is `cacheCreationTokens`. Uncached input is `inputTokensTotal` minus both, so it means the same for every vendor (see the policy README for why `promptTokens` doesn't). The cache hit rate is cache read divided by all input.
- **Model and cost.** `metadata.aiMetadata.model`, and the sum of `metadata.aiMetadata.llmCost`. Events without a price add nothing. Only LLM calls have a price, so with Traffic set to tool and API calls the page hides cost and tokens instead of showing zeros.
- **Errors.** Response status 400 or above.
- **Guardrail blocks.** A guardrail that blocks a call ends it before the policy's response phase, so the policy never reports it. The script reads the gateway's own event for these instead (`metadata.isGuardrailHit`, no `metadata.source`): `guardrailName`, and from `metadata.error` the guardrail's `reason` and the `direction` (Request or Response). An LLM block answers HTTP 422 and also counts as an error. MCP tool-result screening answers HTTP 200 with an error result, so it counts as a block (on the response) but not as an error. Gateway builds before Dec 2026 send only the guardrail's name. The gateway's event carries no claims, so a block is assigned to its agent through `user_id` or the application name, like an API-key call; an MCP block names neither and shows as `(unidentified)`. Blocked calls stay out of the Models table, since they never reached a model. A block the policy did report, matched on `correlationId`, is not counted twice.

## The end user on LLM calls

With an API key, an LLM call names no person (`user_id` is `anonymous`), so the dashboard groups it under `(no end user)`. With `GATEWAY_AUTH_MODE=identity` (the transactions agent's LangChain implementation), the agent calls the LLM gateway with its own token until the user consents to a tool, and then with the user's on-behalf-of token exchanged for the gateway's audience. Those calls carry the user as `user_id` and the agent as `act.sub`, so LLM tokens and cost appear under the user. See the root README, "Caller identity on LLM calls".

## Names (Moesif user profiles)

Moesif events carry ids. `server` sends Moesif a profile per id when `MOESIF_APPLICATION_ID` is set in `server/.env`: each customer's at sign-in (`name`, `country`, `team`, `account_type`, `user_type: customer`), and, at startup, one per agent ID and client ID in the identity registry (`name`, `user_type` agent or app). The script reads those profiles to put names on the page, and Moesif's own views can use them too (user metadata). A customer's profile appears after their next sign-in.

A client that calls with its own token, such as the BOA backend's client-credentials calls to the transactions API, has its client id as `user_id`. It appears in the Agents and apps table as an app, named from its Moesif profile if it has one (any profile with a `name`). `server` sends its own at startup ("BOA Backend" in the registry, `user_type: app`), keyed by `SERVER_APP_CLIENT_ID`. Only the registry's agents and profiles with `user_type: agent` decide which ids count as agents.

## Privacy

A built page contains end-user names (from their Moesif profiles) or identifiers, and their usage. Share it like any other analytics export, or build it with `--pseudonymize-users`. The page holds only the fields listed above, never request or response bodies.

## Why a generated page, not a Moesif dashboard

Moesif's own dashboards stay the general view across agents. A page per agent doesn't fit them: the API has no filter that applies to a whole dashboard, so an agent picker would mean one copy of every chart per agent. Moesif's built-in drill-down, the user and company profile pages, is keyed on user and company ids, and agents are users here alongside the customers they serve. The search API the script uses is documented and stable, so the page can do the grouping and filtering itself.
