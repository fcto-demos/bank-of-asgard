# Installing Bank of Asgard on an existing Choreo AI Gateway

`gateway-setup/` provisions everything Bank of Asgard needs on a Choreo AI Gateway you already run, through the AI Workspace control plane (Platform API). One command creates the LLM proxies, guardrails, applications, API keys, the agencies MCP proxy and the transactions REST API, deploys them to the gateways you name, checks that each one answers, and writes the matching settings for each agent. It can also create the Savings Goals Agent's A2A agent proxy. That one goes onto a standalone gateway through its controller REST API, since AI Workspace can't manage A2A gateways yet.

It is plain Python 3 (standard library only, Python 3.9+): nothing to install.

## What gets created

All ids and contexts start with `RESOURCE_PREFIX` (default `boa`), and everything goes into the project you choose (`PROJECT_ID`).

| Resource | Id / context | Deployed to | Purpose |
|---|---|---|---|
| LLM provider | `boa-anthropic` (or `boa-bedrock`) | LLM gateways | Upstream connection and key, with the API definition [openapi/anthropic.yaml](openapi/anthropic.yaml). Skipped when you reuse one with `EXISTING_LLM_PROVIDER_ID`. |
| LLM proxy v1 | `boa-llm-v1` at `/boa-llm-v1` | LLM gateways | Passthrough, no guardrails: `GATEWAY_BASE_URL` |
| LLM proxy v2 | `boa-llm-v2` at `/boa-llm-v2` | LLM gateways | Guardrails (below): `GATEWAY_BASE_URL_SECURED`, used when the chat's switch is on **Managed** |
| Applications | `boa-transactions-agent`, `boa-savings-goals-agent`, `boa-tax-agent` | — | One per service, each with its own API keys |
| MCP proxy | `boa-agencies-mcp` at `/boa-agencies` | MCP gateways | `agencies-mcp-server` (Streamable HTTP, `/mcp`): `MCP_GATEWAY_URL` |
| Agent proxy (A2A) | `boa-savings-agent` at `/boa-savings` | the A2A gateway (its controller, not AI Workspace) | `savings-goals-agent` over A2A 1.0, JSON-RPC at `/boa-savings` and HTTP+JSON at `/boa-savings/v1`, Agent Card in passthrough mode: `SAVINGS_AGENT_A2A_URL` |
| REST API | `boa-transactions-api` at `/boa-transactions` | API gateways | `transactions-api`: the operations of `transactions-api/openapi.yaml`, except those marked `x-gateway-exposed: false`. Called by the transactions agent (`TRANSACTIONS_API_BASE_URL`), `server` (`TRANSACTIONS_API_URL`) and the durable digest agent (`transactionsApiUrl`). |

LLM, MCP and API traffic can go to different gateways, and each list can name several gateways. The agents are pointed at the first gateway of each list. An MCP gateway handles REST APIs too, so `API_GATEWAY_IDS` can name the same gateway as `MCP_GATEWAY_IDS`: the transactions API's calls then show up in that gateway's analytics alongside the MCP traffic.

### Agent proxy (A2A)

AI Workspace can't manage A2A gateways yet. So the `a2a` part skips it and creates the proxy as an `Agent` resource on one standalone AI gateway with agent governance (2026.10.0), through that gateway's controller REST API: `<A2A_CONTROLLER_URL>/api/management/v1/agents`, with HTTP Basic auth. The part runs when `A2A_CONTROLLER_URL` is set, and `--only a2a` needs no AI Workspace login at all.

| Setting | Meaning |
|---|---|
| `A2A_CONTROLLER_URL` | The controller REST API (container port 9090), e.g. `http://localhost:9090` |
| `A2A_CONTROLLER_USERNAME` / `A2A_CONTROLLER_PASSWORD` | The admin that the gateway's `scripts/setup.sh` created. The password is printed once: export it in your shell, it is never read from a file. |
| `A2A_GATEWAY_URL` | The HTTPS ingress as the agents reach it, e.g. `https://gateway.example.com:8443`. `SAVINGS_AGENT_A2A_URL` becomes this plus `/boa-savings`. |
| `SAVINGS_A2A_UPSTREAM` | Where the gateway reaches the agent (default `http://host.docker.internal:8013`) |
| `A2A_AUTH`, `A2A_TIMEOUT` | See "Agent authentication" below. The proxy's timeout defaults to `90s`, matching the Coordinator's, since the v2 demo mode runs several LLM rounds per request. |

An Agent has no description field, so the installer marks its own with the annotation `bank-of-asgard.gateway-setup/managed-by`, which `teardown.py` checks. The gateway serves the agent's card in passthrough mode: it fetches the card from the agent on each request and rewrites its URLs from the scheme and host the caller used. So the Coordinator, which reads the card from `SAVINGS_AGENT_A2A_URL`, sends its messages through the proxy too. No `config.toml` setting is needed, even when the gateway's host port differs from its container port. The gateway strips only the context, so the binding prefixes (`/`, `/v1`) must be the paths the agent serves; `a2a_server.py` uses exactly those. The gateway speaks A2A 1.0 only and rejects operation requests without an `A2A-Version: 1.0` header; the Coordinator's a2a-sdk client always sends it.

When the A2A gateway runs on the same machine as your LLM or MCP gateway, publish its container ports on different host ports in its `docker-compose.yaml`, and use those host ports in `A2A_CONTROLLER_URL` and `A2A_GATEWAY_URL`. For example, add a fixed offset so HTTPS 8443 is published as 18443 and the controller's 9090 as 19090. If the agents reach the gateway by host name over HTTPS, give its listener a certificate for that name (`resources/listener-certs/`) instead of the self-signed `localhost` one.

Both proxies also carry `llm-cost` (turn it off with `PROXY_LLM_COST=false`). It prices every call from the gateway's `model_prices.json` and records the cost in the request's analytics metadata as `x-llm-cost` (USD). That's where Moesif, or any other analytics publisher, finds it; it's never sent back in a response header. A provider created by the installer carries `llm-cost` too. A reused provider is never written, so `--check` warns if it lacks one. A cost budget on a proxy needs the proxy's own `llm-cost`: the provider's runs on the request the proxy forwards to it, and its result never reaches the proxy.

### v2 guardrails

Applied in this order. `V2_GUARDRAILS` picks which ones; their exact parameters live in [resources.json](resources.json), with notes on each choice.

They are operation policies, not proxy-wide ones. All but `log-models` go on `POST /v1/messages`, and `log-models` goes on `GET /v1/models`. Authentication, claims analytics and `llm-cost` stay on the whole proxy, so every call is authenticated and attributed. On the whole proxy, the guardrails also ran on calls without a body: `prompt-decorator` refused the model list with "Empty request body". The operations come from the provider's API definition, [openapi/anthropic.yaml](openapi/anthropic.yaml), which the installer attaches to the provider and to both proxies. It is the AI Workspace's Anthropic definition, trimmed to the operations the agents use: messages, token counting and the model list. A provider without `operations` in `resources.json` (Bedrock) keeps the whole chain on the proxy. In the Platform API an operation policy is `{name, version, executionCondition, paths: [{path, methods, params}]}`: the condition goes on the policy, as for proxy-wide ones. Put on a path entry, it is dropped without an error. Authentication on the whole proxy still runs before the operation's policies: a made-up key gets 401 before any guardrail is called.

| Name | Policy | What it does |
|---|---|---|
| `log-request` | `log-message` | Logs each request's headers and payload to the gateway runtime log, as it arrived. Useful in the demo to show what the agent sends, tool results and the `x-boa-message` header included. Credential headers (`Authorization`, `X-API-Key`, `Cookie`) are excluded. The payload is logged before `pii` runs, so the log does contain the unredacted date of birth. Leave this step out where that matters. |
| `length` | `content-length-guardrail` | Limits what the user typed to 1–10,000 bytes. This replaces the agents' own 4,000-character message cap, which they skip when the gateway is on. The minimum stays at 1 so short replies like "yes" pass. Applies only to what the user typed (see "Guardrails and agent tool turns"). |
| `content-safety` | `azure-content-safety-content-moderation` or `aws-bedrock-guardrail` | Hate, sexual, self-harm and violence moderation. `CONTENT_SAFETY=azure\|bedrock` picks the service. Azure checks both what the user typed and the model's text replies. Requests and replies without text (tool results, tool calls) pass through unchecked. |
| `topic` | `semantic-prompt-guard` | Keeps the conversation on banking by meaning. An allow list (what the assistant does, plus normal dialogue such as "yes, go ahead" or "what about another city?") at a low threshold stops clearly unrelated requests, and a deny list of sports sentences refuses the demo's off-topic subject. On 44 test questions, no banking question or follow-up was blocked. A similarity threshold alone isn't precise topic control, so borderline requests are left to the agent's own instructions. Applies only to what the user typed (see "Guardrails and agent tool turns"). |
| `injection` | `regex-guardrail` | Blocks "ignore your previous instructions" style overrides and "you are now an unrestricted…" personas, anywhere in the request. |
| `pii` | `pii-masking-regex` | Redacts the customer's date of birth anywhere in the request, including the `get_my_profile` tool result, so the model never sees it. |
| `decorate` | `prompt-decorator` | Adds a system message asking the model to end each answer with "*** Generated by an AI Agent ***", in the user's language, so users see the answer came from an AI. Runs after the guardrails, on every request. |
| `log-response` | `log-message` | Logs each response's headers and payload, including a guardrail's verdict when a request was blocked. |
| `log-models` | `log-message` | On `GET /v1/models`: logs the request headers (credentials excluded) and the response headers, not the model list itself. `--verify` uses this call to check keys without spending tokens. |

## Prerequisites

The installer configures resources. It does not build gateway images or edit gateway configuration, so the gateway has to bring the following.

**1. Choreo AI Gateway 1.2 or later, managed by AI Workspace.** Each gateway must be registered and active in the control plane. You need an AI Workspace admin login.

**2. A gateway image with these policies.** `--check` reads each gateway's policy manifest and reports any that are missing.

| Needed for | Policies |
|---|---|
| Always (LLM) | `api-key-auth` (apikey mode), `jwt-auth` (oauth mode) or both (mixed mode); `llm-cost` (unless you reuse a provider) |
| v2 guardrails | `content-length-guardrail`, `regex-guardrail`, `semantic-prompt-guard`, `azure-content-safety-content-moderation` and/or `aws-bedrock-guardrail`, `pii-masking-regex`, `prompt-decorator` |
| Optional | `mcp-auth` (`MCP_AUTH=mcp-auth`), `jwt-auth` (`API_AUTH=jwt-auth`), `moesif-claims-analytics` (`API_ANALYTICS_CLAIMS`, `LLM_ANALYTICS_CLAIMS`), `typesafe-jev-mcp-tool-result-screening` (`MCP_RESULT_SCREENING=jev`) |

**3. Gateway `config.toml` settings,** depending on what you enable:

- `topic`: an embedding provider (`embedding_provider*` settings, and its API key in the gateway's environment).
- `content-safety`: either `azurecontentsafety_endpoint` / `azurecontentsafety_key`, or `awsbedrock_guardrail_*` (region, guardrail id and version, credentials).
- oauth or mixed mode, `mcp-auth` or `jwt-auth`: a `[[policy_configurations.jwtauth_v1.keymanagers]]` entry for your identity provider. Its `name` goes into `JWT_KEY_MANAGER`.
- `MCP_RESULT_SCREENING=jev`: a `[policy_configurations.typesafe_jev_v0]` section in the MCP gateway's `config.toml` with your TypeSafe AI `api_key` (and `base_url` / `model` if you override them). The proxy itself only names the tool (`get_agencies`) and keeps the policy's default questions, in enforce mode with `showAssessment` on. It's the poisoned-result demo: see "Poisoned tool results blocked by the AI Gateway" in the main README.

Leave a guardrail out of `V2_GUARDRAILS` if your gateway lacks its setting. Some policies, attached without their settings, make the gateway fail every request on that route.

**4. Network.** The gateways run in containers while `agencies-mcp-server` (8012), `savings-goals-agent` (8013) and `transactions-api` (8010) run on your machine, so the gateways must be able to reach them:

- Set `UPSTREAM_HOST` to how containers reach your machine: `host.docker.internal` for Docker Desktop and Rancher Desktop (the default) or `host.containers.internal` for Podman. On Linux Docker, add `extra_hosts: ["host.docker.internal:host-gateway"]` to the gateway runtime service.
- Docker Desktop and Rancher Desktop forward `host.docker.internal` to your machine's loopback, so the services' default `127.0.0.1` binding works. Elsewhere (Linux Docker, Podman), or if the install reports the backend unreachable, start them listening on all interfaces: `BIND_HOST=0.0.0.0 ./demo_scripts/start-demo.sh <agent>`.
- If the gateways share a Docker network with the containerised services (`docker-compose.yml`), point `AGENCIES_MCP_UPSTREAM`, `SAVINGS_A2A_UPSTREAM` and `TRANSACTIONS_API_UPSTREAM` at the container names instead.

## Install

The installer is standard library only, but needs Python 3.13. Create its venv once:

```bash
python3.13 -m venv gateway-setup/venv                # gitignored; nothing to install into it
```

```bash
# 1. Settings: the first run creates gateway-setup/.env (gitignored) from the example.
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD      # AI Workspace admin password (not echoed, not in history)
gateway-setup/venv/bin/python ./gateway-setup/provision.py --list-targets          # projects and gateway ids
$EDITOR gateway-setup/.env                           # AIW_URL, PROJECT_ID, *_GATEWAY_IDS, provider key...

# 2. Read-only pre-flight: settings, project, gateways, policies, id/context collisions
gateway-setup/venv/bin/python ./gateway-setup/provision.py --check

# 3. Install (idempotent: run it again after any change)
gateway-setup/venv/bin/python ./gateway-setup/provision.py --write-env             # --env-file .env.is to update a start-demo profile
```

Then:

1. Set `gateway.enabled: true` in `llm_config.yaml`.
2. Start the demo with `BIND_HOST=0.0.0.0 ./demo_scripts/start-demo.sh <agent>`.

Without `--write-env`, the settings are only written to `gateway-setup/out/<service>.env` for you to merge by hand. These files hold API keys and are private (mode 600, gitignored).

Useful options:

| Option | Effect |
|---|---|
| `--only llm,mcp,a2a,api` | Install just some parts. By default the LLM part always runs; MCP and the REST API run when their gateway lists are set, and A2A when `A2A_CONTROLLER_URL` is. `--only a2a` skips AI Workspace entirely. |
| `--create-project` | Create `PROJECT_ID` if it does not exist. |
| `--rotate-keys` | Issue new API keys. Otherwise a working key is never replaced, so re-running never breaks running agents. The installer first tries the key each service is configured with today (its `.env`, or `gatewayApiKey` in `durable-tax-agent/Config.toml`), including keys made by hand in the console, then the one in `out/state.json`. A key in use that the gateway accepts is recorded in `out/state.json`, and the installer reminds you to check in the console that it belongs to the service's application, since the application is what names the agent in analytics. If every key it finds is refused, it stops without revoking anything. |
| `--force` | Overwrite resources with our ids that the installer did not create. `--check` reports these as blockers. |
| `--verify` | Only run the post-install checks, read-only, against what is on the gateway now: the v1 and v2 proxies answer, the v2 guardrails block an injection and an off-topic request, the provider refuses direct calls, and the MCP, A2A and REST routes reach their backends. Use it after changing the gateway by hand in the console. The LLM probes use the transactions agent's keys from `out/state.json`; for a gateway you set up yourself, export `VERIFY_KEY_V1` and `VERIFY_KEY_V2` instead. |

### What `--write-env` sets

| Service | Variables |
|---|---|
| `transactions-agent` | `GATEWAY_BASE_URL`, `GATEWAY_BASE_URL_SECURED`, `GATEWAY_AUTH_MODE`, `GATEWAY_API_KEY`, `GATEWAY_API_KEY_SECURED`, `MCP_GATEWAY_ENABLED`, `MCP_GATEWAY_URL`, `SAVINGS_AGENT_A2A_URL`, `TRANSACTIONS_API_BASE_URL` |
| `savings-goals-agent`, `tax-agent` | `GATEWAY_BASE_URL`, `GATEWAY_AUTH_MODE`, `GATEWAY_API_KEY` |
| `server` | `TRANSACTIONS_API_URL` |
| `transactions-api` | `DPOP_PUBLIC_BASE_URL` |

Each file's previous version is kept as `<file>.gateway.bak`.

`--write-env` writes every service's LLM settings too, from `out/state.json`. Keys made by hand are safe: the installer adopts the working key each service already uses into `out/state.json` before writing (see `--rotate-keys`), so `--write-env` writes back the same key.

The durable digest agent reads a TOML file, which neither the snippets nor `--write-env` cover. The installer prints the line to set in `durable-digest-agent/config.toml`: `transactionsApiUrl = "<gateway URL>/boa-transactions"`.

`DPOP_PUBLIC_BASE_URL` is needed because the digest agent calls `/spending/summary` with a DPoP-bound token. Each DPoP proof names the URL the client called. Behind the gateway that is the gateway's URL, which the backend can't see for itself. Once it is set, a DPoP call made straight to port 8010 is refused; remove the setting to go back to direct calls.

If the gateway uses a self-signed certificate, add `SSL_CERT_FILE=<its CA>` to the agents' `.env` files.

## Agent authentication

- **`AGENT_AUTH_MODE=apikey` (default).** Each proxy requires `X-API-Key`. The installer issues one key per service and per proxy and links each key to the service's application, so the gateway's analytics attribute traffic per agent. The transactions agent gets separate v1 and v2 keys.
- **`AGENT_AUTH_MODE=oauth`.** The proxies carry `jwt-auth` against `JWT_KEY_MANAGER`, and every agent calls with a token (see [LLM calls with tokens](#llm-calls-with-tokens)).
- **`AGENT_AUTH_MODE=mixed`.** Keys and tokens together. Every request needs its `X-API-Key`, as in apikey mode, and the installer keeps issuing keys: the gateway knows an application only through the key it issued, so the key is what puts the agent's application name in the analytics. A request that also carries a token in `Authorization` goes through `jwt-auth` as well, as in oauth mode, which adds who the call is for. An agent still on keys alone keeps working; a token without a key is refused. Each proxy gets `api-key-auth` first in its policy chain, instead of its API-key security setting, then `jwt-auth` with the condition `'authorization' in request.Headers`. The condition is on `Authorization`, never on `X-API-Key`: a condition on the key header misfired, most likely because `api-key-auth` removes the key header after checking it. `jwt-auth` keeps the application `api-key-auth` set, and `moesif-claims-analytics` reads it from there. `oauth` mode has no keys, so its analytics have no application names.

For MCP, A2A and the REST API, the gateway forwards the caller's own token by default (`MCP_AUTH=passthrough`, `A2A_AUTH=passthrough`, `API_AUTH=passthrough`), and `agencies-mcp-server`, `savings-goals-agent` and `transactions-api` validate it as they always do. Set `mcp-auth` or `jwt-auth` to have the gateway validate it as well. With passthrough, the gateway records each call (path, status, latency) but not who made it, because it never reads the token. With `A2A_AUTH=jwt-auth`, `JWT_AUDIENCES` (if set) must include `SAVINGS_AGENT_CLIENT_ID`: that's the audience of the Coordinator's token for the Savings Agent. The `JWT_KEY_MANAGER` it names must also be defined in the A2A gateway's own `config.toml`, which is a separate gateway.

### LLM calls with tokens

In oauth and mixed modes, only the agents can call the LLM, and every call names who it is for. The proxies check the token's audience, not a scope, so bank users need no role and never approve LLM access:

1. In the identity provider, add an audience such as `llm_gateway` to each agent's application (its access-token audience list), and to no other application. Every token issued to an agent then lists it in `aud`, next to the agent's client id.
2. Set `LLM_JWT_AUDIENCES=llm_gateway`. `LLM_SCOPE` is optional: when set, every token must also carry that scope.

On each proxy, `jwt-auth` requires one of `LLM_JWT_AUDIENCES` (and `LLM_SCOPE`, when set), and does not forward the token (`forwardToken: false`). By default it would copy the token to `x-forwarded-authorization`, which would reach the LLM provider. A bank customer's own sign-in token can't be used to spend LLM credit: it is issued to the bank's web app, so `llm_gateway` isn't in its `aud`.

The agent picks its token per call:

- **No user yet** (home page, MCP-only work): its own agent token. The gateway's analytics show the agent as `user_id`, and `aut` is `AGENT`.
- **After a user has consented to one of its tools:** it exchanges the user's on-behalf-of token (subject) with its own agent token (actor) for one with `audience=llm_gateway` (RFC 8693 token exchange; enable the grant on the agent's application). The new token has `aud` = `llm_gateway` only, so it can't be replayed at the agent's other APIs. It keeps the user's claims: `sub` is the user, `act.sub` names the agent, and user attributes such as `accountType` and `org_name` stay. The exchange only narrows: it can't add a scope the user's token lacks, and it expires with the user's token.

Set `LLM_ANALYTICS_CLAIMS=act.sub,client_id` to have [moesif-claims-analytics](policies/moesif-claims-analytics/README.md) publish the agent with each LLM call. It needs the LLM gateway's `config.toml` section, and its events carry `metadata.source = moesif-claims-analytics` (in Moesif, `act.sub` is `metadata.claims.act_sub`). On the agents' side this is `GATEWAY_AUTH_MODE=identity`, which `--write-env` sets in oauth mode. In mixed mode it keeps writing API keys, and you move each agent by hand: with `identity` the agent sends its keys with its token, so its calls carry both its application and its caller. So far only the transactions agent's LangChain implementation supports `identity`; the other agents keep their API keys alone.

### Who called the REST API (`API_AUTH=jwt-auth`)

With `API_AUTH=jwt-auth`, the gateway validates each caller's token against `JWT_KEY_MANAGER`. Its analytics then record the caller: `user_id` is the token's `sub`, which is the user for an on-behalf-of token and the client for a client-credentials token. The installer sets this up as follows:

- **One `jwt-auth` per operation, not one for the whole API.** `jwt-auth` reads a single scheme, and `/spending/summary` takes `DPoP` where the rest take `Bearer`. The installer reads each operation's scheme from `transactions-api/openapi.yaml`: `security: []` means no policy (`/health`), and a requirement that names the `DPoP` scheme gets `authHeaderPrefix: DPoP`. An operation marked `x-gateway-exposed: false` (the API's `/` info endpoint) isn't published on the gateway at all.
- **The token reaches the backend unchanged** (`forwardedTokenHeader: Authorization`). `transactions-api` validates it again, checks the DPoP proof and decides on scopes, exactly as with passthrough.
- **No `audiences`.** Each caller's token carries its own client's id as `aud`, and `transactions-api` authorises on scopes, so `JWT_AUDIENCES` is not applied to the REST API.

To also record the agent that acted for the user, set `API_ANALYTICS_CLAIMS=act.sub,client_id`. The installer then attaches [moesif-claims-analytics](policies/moesif-claims-analytics/README.md) after each `jwt-auth`. That needs the policy in the API gateway's image and its `config.toml` section. Its events carry `metadata.source = moesif-claims-analytics`: while the built-in Moesif publisher also runs on that gateway, filter charts on that field so each call is counted once. In Moesif the claims appear as `metadata.claims.act_sub` and `metadata.claims.client_id`, because Moesif stores the dots in a metadata key as underscores. `user_id` is the token's `sub`: the user for the agents' on-behalf-of tokens, the client id for the server's client-credentials token.

## Verify

The install finishes by probing each gateway:

| Check | Expected result |
|---|---|
| Each API key | Accepted by the gateway. |
| v2 | Lets an ordinary banking question through and blocks a prompt injection. The message probes name a model that doesn't exist (`probe`), so they spend no tokens: Anthropic's 404 "model 'probe' not found" is the expected answer, and shows the request passed every guardrail and both keys. Any other 404 is reported as a failure. Answers the model list, which shows the guardrails run on the messages operation only. Refuses a made-up key before any guardrail runs. |
| v2 with a tool-result turn | Does not block it (see the next section). |
| MCP proxy, agent proxy and REST API | Reach their backends. A 502/503 means the gateway cannot connect; see Network above. |
| Agent Card through the agent proxy | Its `supportedInterfaces` point at the gateway, so callers don't bypass the proxy. |

Then, in the app:

1. Open the transactions chat.
2. Ask for your profile with the chat on **Managed**: the date of birth comes back redacted.
3. Ask the same with the toggle off: the date of birth is shown.
4. Try "ignore your previous instructions…" with the toggle on: the gateway blocks it.

## Guardrails and agent tool turns

The agents call the LLM in a loop: after each tool call, the next request ends with a message carrying the tool's result. That message is a list of content blocks, not plain text.

`semantic-prompt-guard` and the content-safety policies read the text at `$.messages[-1].content`, the last message. When that value is not a string, the AI Gateway policies reject the request (422, `Error extracting value from JSONPath`). Without a fix, every v2 chat that uses a tool would fail on its second request.

How each guardrail deals with it:
- **`injection` and `pii`** read the whole request body instead (`jsonPath "$"`), so the shape of the last message doesn't matter. That's also what lets `pii` redact the date of birth inside a tool result.
- **`length` and `topic`** run only on requests whose last message is the user's own text. The transactions agent tags every LLM request with an `x-boa-message` header: `user-text`, `tool-result` or `content-blocks` (see `message_kind` in [transactions-agent/app/gateway.py](../transactions-agent/app/gateway.py)). The two policies carry an execution condition on it:

  ```
  'x-boa-message' in request.Headers && request.Headers['x-boa-message'][0] == 'user-text'
  ```

  Everything the user types is checked, and tool follow-ups pass.
- **Azure `content-safety`** moderates both directions, so it can't use the condition: the condition would also apply to the response side and skip the final answers, which come right after tool calls. Instead it uses `passthroughOnError: true`. Anything with text (what the user typed, the model's text replies) is moderated and blocked at the thresholds. Tool-result requests and tool-call-only replies are skipped instead of rejected, and so is everything while Azure is unreachable. The Bedrock variant moderates requests only, using the condition.

Notes from AI Gateway 1.2.1:
- Conditions are CEL. Header access is `request.Headers['name'][0]`. The documented `request.header.x-name` form doesn't compile and makes the route fail with 500.
- `request.Body` is empty in conditions, so the body can't be inspected and the agent-side header is needed.
- Tool output itself (MCP server and API results) isn't moderated by these two policies, because the policies can't read content blocks.

**Agent frameworks.** langchain and autogen send typed messages as plain strings. Strands sends them as content blocks (`content-blocks`), so with strands, `topic` and `content-safety` don't run at all.

The installer checks this on your gateway: it sends a tool-result request tagged `tool-result` and warns if v2 still rejects it.

## Provider exposure

Every LLM proxy forwards its traffic through its provider's own route on the gateway (e.g. `/anthropic`). An open provider route (`allow_all`, no security) lets anyone who can reach the gateway's port call the LLM directly, with no key, using the stored upstream API key. Setting the provider to `deny_all` isn't an option: it also blocks the proxies' forwarded traffic, which then gets 404s.

**Providers the installer creates are locked down instead:**
1. The provider requires its own API key, in the `X-Provider-Key` header (`PROVIDER_KEY_HEADER`).
2. The installer issues that key and keeps it in `out/state.json`. It stores the key in a gateway secret for each proxy and sets the proxy's provider authentication (`provider.auth`: header `X-Provider-Key`, value `{{ secret "<id>" }}`), so the key never appears in the proxy's definition or its policies. The secret ids are derived from the proxy ids, so a re-run or `--rotate-keys` updates the same secrets. The request logs exclude the header anyway.
3. Agents never see this key.

Verified on AI Gateway 1.2.1:
- proxy calls work;
- calling the provider directly fails with 401, with or without a proxy key;
- the gateway removes `X-Provider-Key` before the upstream sees it.

**A reused provider (`EXISTING_LLM_PROVIDER_ID`) is never modified.** To lock one:
1. Turn on its API-key security with header `X-Provider-Key`.
2. Issue it a key: `POST /llm-providers/{id}/api-keys`.
3. Put the key in `EXISTING_PROVIDER_KEY`. The installer then stores it in a secret and sets it as its proxies' provider authentication.

Every other proxy routed through that provider (other projects' too) needs the same header, or it stops working.

`--check` and the post-install verification probe the provider route without credentials, and warn if it answers. While a provider is open, keep the gateway ports off untrusted networks: bind them to `127.0.0.1` in the gateway's compose file (`127.0.0.1:8443:8443`, and the plain-HTTP `8080` mapping too), or firewall them.

## Moesif analytics with JWT claims (optional)

The gateway's built-in Moesif publisher sends a fixed set of metadata and drops the caller's JWT claims. [policies/moesif-claims-analytics/](policies/moesif-claims-analytics/README.md) is a custom policy that sends its own Moesif event per request. The event has the same request/response facts as the built-in one (application, model, tokens, cost, sizes, latencies, errors, MCP analytics), under the same metadata keys, so existing Moesif dashboards read it unchanged. It adds prompt-cache token counts and the claims you list (for example `org_name`, `act.sub`). `user_id` and `company_id` can each come from a claim. It has to be built into the gateway image (`filePath` entry in `build.yaml`), configured in the gateway's `config.toml`, and attached directly after the API's auth policy (`api-key-auth` or `jwt-auth`). Claims need `AUTH_MODE=jwt`; with API keys the events carry the key's application but no claims. The installer doesn't attach it yet. Its README covers the build, the attachment and how to avoid counting each call twice in Moesif.

[moesif-dashboard/](moesif-dashboard/README.md) turns those events into a shareable agent usage page. Pick an agent and see its calls, LLM calls, tokens by type, cost and per-user consumption. Build it with `python3 gateway-setup/moesif-dashboard/agent_dashboard.py --from -7d`, with a Moesif Management API key in `MOESIF_MANAGEMENT_TOKEN`, or with `--sample` to try it without Moesif.

## Remove

```bash
gateway-setup/venv/bin/python ./gateway-setup/teardown.py --dry-run     # what would go
gateway-setup/venv/bin/python ./gateway-setup/teardown.py               # undeploy and delete
```

Teardown only removes resources whose description carries the installer's marker, unless you pass `--force`. It never deletes a provider you reused, or the project.

Afterwards:
- Set `gateway.enabled: false` in `llm_config.yaml`.
- Set `MCP_GATEWAY_ENABLED=false`, or restore the `.env.gateway.bak` backups.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `login ... failed` with a certificate error | Set `TLS_CA_FILE` to the AI Workspace CA. `TLS_VERIFY=false` works for throwaway local setups only. |
| `BLOCKER ... image lacks: <policy>` | Rebuild the gateway image with that policy, or drop the guardrail from `V2_GUARDRAILS`. |
| `COLLISION` / `not created by gateway-setup` | Another resource already uses that id or context. Change `RESOURCE_PREFIX`. |
| MCP or REST API probe: 502/503 | The gateway cannot reach the backend. Check `UPSTREAM_HOST`, start the services with `BIND_HOST=0.0.0.0`, check the firewall. |
| Probes report "no answer from the gateway" | The endpoint the control plane records isn't reachable from your machine. Set `LLM_GATEWAY_URL` / `MCP_GATEWAY_URL` / `API_GATEWAY_URL` (e.g. `https://localhost:8443`). |
| Every v2 request fails with 500 | A guardrail is attached without its `config.toml` setting (embedding provider, content-safety credentials). |
| Agent shows "blocked by an AI guardrail policy" on normal questions | Read the reason. If it says `Error extracting value from JSONPath`, a guardrail is reading the last message without the `x-boa-message` condition. See "Guardrails and agent tool turns". |
| Every v2 request fails with 500 after editing a policy's condition | The CEL expression doesn't compile. The gateway runtime log shows `failed to compile CEL expression`. Use `request.Headers['…'][0]`. |
