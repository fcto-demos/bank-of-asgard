# Agent usage dashboard (Moesif)

`agent_dashboard.py` reads the events that the [moesif-claims-analytics](../policies/moesif-claims-analytics/README.md) gateway policy sends to Moesif, and builds a single HTML page from them. On that page you pick an agent and see:

- its calls through the gateway: LLM calls, plus the tool and API calls it makes (MCP, A2A, REST)
- LLM cost (USD), from the gateway's `llm-cost` policy
- tokens by type: uncached input, cache read, cache write, output, and the cache hit rate
- who consumed what: one row per end user, with calls, tokens, cost and share of cost
- models, the APIs called, errors, latency (median and p95), and the 50 most recent calls

The page also covers all agents together, with a per-agent summary. Filters for period (24 hours, 7 or 30 days, or the whole export) and traffic type are at the top, and the selection is kept in the URL, so a link can point at one agent. Each chart has a table view. The page follows the system's light or dark theme and has a toggle.

The script uses only the Python standard library, so it runs anywhere with Python 3.10 or later. The page it writes is self-contained, with no scripts or fonts loaded from elsewhere. Open it from disk or put it on any static host.

## Try it without Moesif

```bash
python3 gateway-setup/moesif-dashboard/agent_dashboard.py --sample
open gateway-setup/moesif-dashboard/out/agent-dashboard.html
```

`--sample` generates a week of made-up traffic for three agents. The page says so in a banner.

## Build it from Moesif

1. In Moesif, create a Management API key with the `read:events` scope (bottom-left menu → API keys). Export it in your shell. The script reads it only from the environment, never from a file or the command line:

   ```bash
   read -rs MOESIF_MANAGEMENT_TOKEN && export MOESIF_MANAGEMENT_TOKEN
   ```

2. Name your agents. Copy `agents.sample.json` to `agents.local.json` (gitignored) and map each agent's identifiers to one display name. On LLM calls made with an application's API key, the identifier is the gateway application name (`metadata.applicationName`, for example `Bank of Asgard - Transactions Agent`). On calls made with an on-behalf-of token, it is the agent's id in the `act.sub` claim (stored in Moesif as `metadata.claims.act_sub`). With a client-credentials token, it is the gateway client id (`GATEWAY_CLIENT_ID` in the agent's `.env`). Identifiers without a name show up as they are, so an agent whose identifiers aren't all mapped appears more than once.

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
| `--all-sources` | off | Keep every event. By default only events with `metadata.source = moesif-claims-analytics` are kept, so the built-in publisher's events for the same requests aren't counted twice. In a Moesif application only the policy writes to, either setting gives the same result. |
| `--agents FILE` | `agents.local.json` | JSON object mapping agent identifiers to names. |
| `--agent-field PATH` | `metadata.applicationName`, then `metadata.claims.act_sub`, then `metadata.auth.credentialId` | Event field that names the agent. Repeat it to give fallbacks; the first non-empty one wins. `act_sub` is only there if the policy's `claims` parameter lists `act.sub`: Moesif stores the dots in a metadata key as underscores. |
| `--user-field PATH` | `user_id` | Event field that names the end user. |
| `--pseudonymize-users` | off | Replace user ids with pseudonyms before they reach the page. They are random for each run, so they don't match from one build to the next. |
| `--title` | `Agent usage` | Page title. |
| `--out FILE` | `out/agent-dashboard.html` | Where to write the page. |
| `--events-file FILE` | | Build from saved events instead (a JSON list, or a saved search response). |
| `--api-base URL` | `https://api.moesif.com/v1` | Management API base URL (`MOESIF_API_BASE`). Only https is accepted. |
| `--page-size`, `--max-events` | `1000`, `100000` | Paging. The script reads the window in time order, one page at a time, and stops at `--max-events` with a warning. |

## How the figures are worked out

- **Agent.** The first field from `--agent-field` that the event carries, mapped to a name through `agents.local.json`. Events that carry none of the fields are grouped as `(unidentified)`.
- **LLM call.** An event whose `apiType` contains "llm", or that reports a model or token usage. Every other event counts as a tool or API call.
- **Tokens.** Read from `metadata.aiTokenUsage`, the built-in event's nesting, which the policy uses too. Cache read is `cacheReadTokens` and cache write is `cacheCreationTokens`. Uncached input is `inputTokensTotal` minus both, so it means the same for every vendor (see the policy README for why `promptTokens` doesn't). The cache hit rate is cache read divided by all input.
- **Model and cost.** `metadata.aiMetadata.model`, and the sum of `metadata.aiMetadata.llmCost`. Events without a price add nothing.
- **Errors.** Response status 400 or above.

## The end user on LLM calls

The agents call the LLM gateway with their own credential: their application's API key, or a client-credentials token. Neither names a person (`user_id` is `anonymous`, or the token's subject is the agent's client), so an LLM call carries no end user, and the dashboard groups those calls under `(no end user)`. Calls that an agent makes on a user's behalf with an on-behalf-of token, such as Transactions API calls, do carry the user (`sub`), and they appear under that user.

To split LLM tokens and cost by user, each LLM request has to say whose request it is. There are two ways:

- The agent calls the LLM gateway with the user's on-behalf-of token instead of its own.
- The agent sends the user in a header, and the policy publishes that header.

Neither is in place yet.

## Privacy

A built page contains end-user identifiers (as `user_id`) and their usage. Share it like any other analytics export, or build it with `--pseudonymize-users`. The page holds only the fields listed above, never request or response bodies.

## Why a generated page, not a Moesif dashboard

Moesif's Management API can create dashboards and charts. But a chart is stored as the Moesif UI's own encoded query (`url_query`), which isn't documented, and the API has no filter that applies to a whole dashboard. An agent picker would mean one copy of every chart per agent. The search API the script uses is documented and stable, so the page can do the grouping and filtering itself.
