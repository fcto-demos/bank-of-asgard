# Durable Tax Filing Agent

A durable AI agent for the Kingdom of Asgard's Ministry of Finance, written in Ballerina with `ballerina/workflow`'s `DurableAgent`. It prepares a citizen's 2026 income tax return, files it once the citizen signs, and sees any provisional relief through a ministry officer's evidence review, amending the return on its own when the evidence is rejected or nobody reviews it in time.

It replaces the Python `tax-agent/` in this repository, which is deprecated: the demo scripts start this agent instead (see [Run with the demo scripts](#run-with-the-demo-scripts)). The tax rules are the same: progressive brackets (0% to 12,000; 20% to 30,000; 35% to 60,000; 45% above) and four relief categories with fixed rates and annual caps.

| Category | Rate | Annual cap | Evidence reviewed |
| --- | --- | --- | --- |
| `medical` | 50% | 1,500 | no |
| `commuting` | 30% | 900 | no |
| `home_energy` | 20% | 600 | no |
| `professional_travel` | 25% | 1,200 | yes, by an officer |

Unknown categories are ignored. The model never handles a figure: every tool takes only the return's number, and reads the figures the bank sent from the run's recorded input. The model decides the steps and explains the outcome.

## Why durable

A request/response service could assess and file a return in one call. It couldn't do what happens next:

| What the return needs | What makes it durable |
| --- | --- |
| Wait for an officer for days, long after the citizen's chat has closed | The run lives in Temporal, not in a request, a session or a process |
| Keep going when the agent crashes or is redeployed while it waits | Finished steps are replayed from history, never run again: `fileReturn` runs exactly once |
| Withdraw the relief when nobody reviews it in time | The review deadline is a durable timer: it survives restarts too |
| Amend a return it already filed | `amendReturn` runs once, and only after a rejection or a missed deadline |
| Show who decided what, and when | The run's history records the citizen's signature, the officer's review and every step |

## How it works

1. The bank's Coordinator calls `POST /prepare-return`. The ministry assigns a return number, records the figures and the citizen as the run's input, and answers with the run's `instanceId` and the draft assessment.
2. The agent calls `assessReturn`, then proposes `fileReturn`. The run waits for the **citizen's signature**: their own token, through the Coordinator's chat.
3. `fileReturn` files the return, with a reference such as `ASG-2026-6A632338` derived from the return number. Reliefs that need evidence are granted **provisionally**.
4. If there are provisional reliefs, the agent opens an `evidenceReview` task for a **tax officer**, who accepts or rejects the evidence in the [Ministry inbox](#ministry-inbox). The task has a deadline (`reviewDeadlineMinutes`).
5. If the officer rejects the evidence, or the deadline passes, the agent calls `amendReturn`: the provisional reliefs are withdrawn and the tax recomputed. An expired review disappears from the inbox on its own.
6. The agent writes a short summary for the citizen.

## Tokens, step by step

**BOA-BackEnd-Tax** is the ministry backend's application in the identity provider (a *BackEnd* app in the [naming convention](../README.md#naming-convention)): it registers this service's API, not the AI agent. Its client ID (`expectedAudience`, `TAX_AGENT_CLIENT_ID` on the bank's side) is the audience of every token the API accepts. The bank's Coordinator and the browser obtain those tokens through it; this agent doesn't. The tax agent never obtains a token for its API: it only checks the ones it receives (signature against `idpBaseUrl`'s keys, audience, scope; see [Authentication](#authentication)). Its only credentials of its own are for its model calls: `gatewayApiKey`, or the client ID and secret of an app of its own (the `llmIdp*` settings).

1. **The citizen asks to prepare their tax return.** `SummarizeDeductibleExpenses` runs inside the bank, a secured tool with the session's on-behalf-of (OBO) token from the **BOA-Agent-Assistant** app (`read_transactions`, after the citizen's consent). It totals the relief categories from the citizen's transactions. Nothing leaves the bank yet.
2. **`PrepareTaxReturn`: the bank calls the ministry.** A secured tool of kind agent. Before it runs, the agent SDK gets an **agent token**: it signs the Transactions Agent identity (`TRANSACTIONS_AGENT_ID` and its secret) in through the **BOA-BackEnd-Tax** client, with native authentication. No user is involved. The token's audience is BOA-BackEnd-Tax, and its scope `coordinate_tax_returns` comes from the tax-coordinator role on that agent identity. The tool posts `/prepare-return` with the totals and the citizen's `sub`. The tax agent checks the token against `coordinatorScope` and starts the Temporal run, bound to that citizen.
3. **The ministry works on the return.** The durable agent assesses it and writes its messages with the model, through the LLM gateway. There is no citizen token on the ministry's side, so the gateway records these calls as the tax agent on its own: under the `boa-tax-agent` gateway application with `gatewayAuth = "apikey"`, or under the client ID of the tax agent's own app with `"identity"` (see [The model](#the-model)).
4. **The citizen signs the filing.** The Coordinator follows the run with its agent token from step 2. When the run waits for the signature, the chat shows a **Sign and file** panel. The citizen's first answer asks for a second consent: an **OBO token on BOA-BackEnd-Tax** with `file_tax_return`, by which the citizen authorises the ministry, not the bank. The tax agent accepts the signature only with that scope (`citizenScope`) and when the token's `sub` is the return's citizen; the bank's agent token is refused. `fileReturn` runs once.
5. **The officer reviews the evidence.** The officer signs in to the [Ministry inbox](#ministry-inbox) in the browser, through BOA-BackEnd-Tax with PKCE; their token needs `review_tax_claims` (`officerScope`). On a rejection or a missed deadline, the agent runs `amendReturn`, with another model call as itself.
6. **Later, `CheckMyTaxReturns`.** A secured tool with the citizen's BOA-BackEnd-Tax OBO token from step 4: only the citizen can read their own returns (`/my/tax-returns`).

| Token | Obtained by | With | Audience, scope | Checked by |
| --- | --- | --- | --- | --- |
| The citizen's bank token (OBO) | Coordinator, with the citizen's consent | BOA-Agent-Assistant app, Transactions Agent identity | Transactions API, `read_transactions` | Transactions API |
| The Coordinator's ministry token (agent) | Coordinator | BOA-BackEnd-Tax client, Transactions Agent identity | BOA-BackEnd-Tax, `coordinate_tax_returns` | Tax agent |
| The citizen's ministry token (OBO) | Coordinator, with the citizen's consent | BOA-BackEnd-Tax client | BOA-BackEnd-Tax, `file_tax_return` | Tax agent |
| The officer's token | The inbox page, in the browser | BOA-BackEnd-Tax client | BOA-BackEnd-Tax, `review_tax_claims` | Tax agent |
| The tax agent's model token (identity mode) | Tax agent | Its own app (`llmIdp*`), client credentials | `llm_gateway` | LLM gateway |

**Create an app for the model token, not an agent identity.** In the identity provider, an agent is an identity like a user: it has no audience. Audiences belong to applications. So the model token comes from an **application**, **BOA-Agent-Tax** (an *Agent* app in the [naming convention](../README.md#naming-convention)): an M2M application (client credentials only) with the `llm_gateway` audience, created in the bank's identity provider for now, or in the one inside Agent Manager later. Its client ID and secret are `llmIdpClientId` and `llmIdpClientSecret`. The token's `sub` is that client ID, so it names the app, not an agent identity, and add it to the tax agent's `clientIds` in `identities.local.json` at the repository root, so Moesif and the agent dashboard name it (see "Naming your agents and apps" in the root README). Don't reuse BOA-BackEnd-Tax: it is the ministry backend's app, the audience of the ministry's API, not the agent's. It is also a public client, so it can't use client credentials. And an audience added to an application goes into every token it issues, so adding `llm_gateway` to BOA-BackEnd-Tax would let any citizen's or officer's ministry token call the LLM gateway.

### Create BOA-Agent-Tax

Only needed with `gatewayAuth = "identity"`. In the bank's identity provider (in Agent Manager's later, with the same settings):

1. Create an **M2M Application** (Console → Applications → New Application → M2M Application) named **BOA-Agent-Tax**. An M2M app supports only the client credentials grant, with a client secret, and has no redirect URL: nobody signs in through it, and the agent holds the secret.
2. On its **Protocol** tab:
   - access token type: **JWT**;
   - access token audience: add `llm_gateway`, the audience the LLM gateway's `jwt-auth` checks (`LLM_JWT_AUDIENCES`).
3. Leave **API authorization** and **Roles** empty: the gateway checks the audience, not a scope.
4. Copy the client ID and secret into `llmIdpClientId` and `llmIdpClientSecret`, and set `llmIdpTokenUrl` to `<idpBaseUrl>/oauth2/token`. Leave `llmIdpAudience` empty: the identity provider adds the app's configured audience itself.
5. Check the first token: its `aud` must list `llm_gateway`, and its `sub` is the app's client ID.
6. Add that client ID to the tax agent's `clientIds` in `identities.local.json` at the repository root (see "Naming your agents and apps" in the root README), so Moesif and the agent dashboard name it, and restart the backend server.

## Configuration

The agent reads `Config.toml` in this folder (gitignored). Create it before the first run. Name it `Config.toml` with a capital C: macOS also finds `config.toml`, but Linux and containers don't, and the demo scripts check for `Config.toml`.

### Settings

| Setting | Required | Meaning | Where the value comes from |
| --- | --- | --- | --- |
| `gatewayBaseUrl` | yes | The LLM gateway's Anthropic proxy (`boa-llm-v1`), without a trailing slash. The agent calls `<gatewayBaseUrl>/v1/messages`. | `GATEWAY_BASE_URL` in `gateway-setup/out/tax-agent.env` |
| `gatewayAuth` | no, default `"apikey"` | How the agent authenticates at the gateway: `"apikey"` or `"identity"` (see [The model](#the-model)) | Your choice; must match the gateway's `AGENT_AUTH_MODE`: `"apikey"` for `apikey` or `mixed`, `"identity"` only for `oauth` (see [The model](#the-model)) |
| `gatewayApiKey` | with `"apikey"` | The `boa-tax-agent` application's API key for that proxy | `GATEWAY_API_KEY` in `gateway-setup/out/tax-agent.env` |
| `llmIdpTokenUrl` | with `"identity"` | The token endpoint of the identity provider where the tax agent's app is registered | That identity provider (the bank's for now, Agent Manager's later) |
| `llmIdpClientId` | with `"identity"` | The client ID of the tax agent's app, **BOA-Agent-Tax**: an M2M application (client credentials only) with the `llm_gateway` audience, not BOA-BackEnd-Tax (see [Create BOA-Agent-Tax](#create-boa-agent-tax)) | That app |
| `llmIdpClientSecret` | with `"identity"` | The app's client secret | That app; keep it out of the file in a deployment (see below) |
| `llmIdpAudience` | no | The audience to ask for, for example `llm_gateway`, for an identity provider that takes an `audience` parameter. Leave empty when the client's configured audience is used. | The gateway's `LLM_JWT_AUDIENCES` |
| `llmIdpScopes` | no | Scopes to ask for, separated by spaces, if the gateway requires any | The gateway's `LLM_SCOPE`, if set |
| `llmTokenPort` | no, default `18014` | The loopback port the agent serves its app's token on, in identity mode | Change it only if the port is taken |
| `llmModel` | yes | The Anthropic model name | `model` in the repository's `llm_config.yaml` (currently `claude-haiku-5-5`) |
| `idpBaseUrl` | yes | The identity provider that issues the Coordinator's, citizens' and officers' tokens, without a trailing slash. Keys are read from `<idpBaseUrl>/oauth2/jwks`. | `IDP_BASE_URL` in `transactions-agent/.env` |
| `expectedAudience` | yes | The audience every caller's token must carry: the client ID of **BOA-BackEnd-Tax**, the ministry backend's app | `TAX_AGENT_CLIENT_ID` in `transactions-agent/.env` |
| `coordinatorScope` | yes, not empty | The scope the Coordinator's agent token needs to start and follow returns | `coordinate_tax_returns`; `TAX_COORDINATOR_SCOPE` in `transactions-agent/.env` if you renamed it |
| `citizenScope` | yes | The scope the citizen's token needs to sign a filing. An empty string skips the scope check; the ownership check stays. | `file_tax_return`; `TAX_FILING_SCOPE` in `transactions-agent/.env` |
| `officerScope` | yes, not empty | The scope an officer's token needs to review evidence | `review_tax_claims` |
| `reviewDeadlineMinutes` | yes, at least 1 | How long an officer has to review the evidence. Days in real life, a few minutes in a demo. | Your choice, for example `3` |

Plus two sections:

| Section | Required | Contents |
| --- | --- | --- |
| `[ballerina.workflow]` | yes | Temporal: `mode = "LOCAL"` and `taskQueue = "durable-tax-agent"` for a local Temporal on `localhost:7233`. See [Deploy on WSO2 Agent Manager](#deploy-on-wso2-agent-manager) for a remote one. |
| `[ballerinax.amp]` | with `--amp` | Tracing to Agent Manager: `otelEndpoint` and the tax agent's own Agent Manager `apiKey` |

The identity provider setup behind `expectedAudience` and the three scopes (the **BOA-BackEnd-Tax** app, the ministry's API resource, the taxpayer, tax-officer and tax-coordinator roles) is in the repository README: [Tax Agent](../README.md#tax-agent--ministry-of-finance-langchain-only-optional), [The citizen's filing scope](../README.md#the-citizens-filing-scope), [The tax officer](../README.md#the-tax-officer) and [The Coordinator's scope](../README.md#the-coordinators-scope).

### Example: API key at the gateway

```toml
gatewayBaseUrl = "https://gateway.example.com/boa-llm-v1"
gatewayAuth = "apikey"
gatewayApiKey = "<the boa-tax-agent API key for boa-llm-v1>"
llmModel = "claude-haiku-5-5"
idpBaseUrl = "https://idp.example.com"
expectedAudience = "<TAX_AGENT_CLIENT_ID>"
coordinatorScope = "coordinate_tax_returns"
citizenScope = "file_tax_return"
officerScope = "review_tax_claims"
reviewDeadlineMinutes = 3

[ballerina.workflow]
mode = "LOCAL"
taskQueue = "durable-tax-agent"

# Only with start-demo.sh --amp
[ballerinax.amp]
otelEndpoint = "http://localhost:22893/otel"
apiKey = "<the tax agent's Agent Manager API key>"
```

### Example: a token from the tax agent's app at the gateway

Replace the two gateway lines with:

```toml
gatewayAuth = "identity"
llmIdpTokenUrl = "https://idp.example.com/oauth2/token"
llmIdpClientId = "<the client ID of the tax agent's app>"
llmIdpClientSecret = "<the app's client secret>"
llmIdpAudience = "llm_gateway"   # leave out if the identity provider sets the audience itself
```

The other settings stay as they are. In a deployment, set the secrets as environment variables rather than in the file: `BAL_CONFIG_VAR_<NAME>` with the setting's name in capitals, for example `BAL_CONFIG_VAR_LLMIDPCLIENTSECRET` or `BAL_CONFIG_VAR_GATEWAYAPIKEY`.

The agent checks its settings at start-up and stops with a message naming the one that is missing or wrong.

## The model

The model is Anthropic Claude, reached only through the WSO2 AI Gateway's `boa-llm-v1` LLM proxy (`connections.bal`), never Anthropic directly. The gateway swaps in its own Anthropic key. The agent sees structured figures, never raw user chat.

How the agent proves itself to the gateway (`gatewayAuth`), and so how the gateway's analytics record its calls:

- **`"apikey"`** (default): `gatewayApiKey`, sent as `x-api-key`. The gateway records the call under the `boa-tax-agent` application, with no user.
- **`"identity"`**: an access token of the tax agent's own app, from the identity provider in `llmIdpTokenUrl` with client credentials, sent as `Authorization: Bearer`. The gateway's `jwt-auth` checks it, and the call is recorded under the app's client ID, with no user: a return is worked on with no citizen token. The app can be registered in an identity provider other than the bank's, such as the one inside Agent Manager.

In identity mode the token is fetched again before it expires. The model connector (`ballerinax/ai.anthropic`) only refreshes tokens through its workload identity flow, so the agent serves its token to the connector on a loopback-only endpoint (`http://127.0.0.1:<llmTokenPort>/token`, `llm_token.bal`). The endpoint answers only the connector in the same process, which presents a random value made at start-up. If the identity provider can't be reached, the agent still starts; model calls fail until it is back, and the connector asks again after a few seconds.

For identity mode, the gateway needs:

- `AGENT_AUTH_MODE=oauth` on the LLM proxies (see [gateway-setup/README.md](../gateway-setup/README.md)), not `mixed` (see the note below);
- the issuer of the tax agent's tokens among the issuers `jwt-auth` trusts;
- those tokens carrying the audience it checks (`LLM_JWT_AUDIENCES`, for example `llm_gateway`).

> **Not usable with a `mixed` gateway yet.** In `mixed` mode the gateway requires the application's API key on every call and checks the token on top of it, so a call with a token and no key gets a 401 "Valid API key required" (the workflow fails at its first model call). The model connector, `ballerinax/ai.anthropic` 1.5.0, sends one credential per request and has no option for extra headers, so it can't send both. Keep `gatewayAuth = "apikey"` until the connector can add headers; calling the Messages API directly would lose the connector's OpenTelemetry spans.

For Moesif and the agent dashboard to name the tax agent, add the BOA-Agent-Tax client ID to the tax agent's `clientIds` in `identities.local.json` (see "Naming your agents and apps" in the root README).

## Run Temporal

The agent needs a Temporal server. For local development and demos, run the Temporal dev server in Docker:

```bash
docker run -d --name temporal \
  -p 7233:7233 -p 8233:8233 \
  -v temporal-data:/data \
  temporalio/temporal:latest \
  server start-dev --ip 0.0.0.0 --db-filename /data/temporal.db
```

- `7233` is the gRPC endpoint the agent connects to; `8233` is the Temporal UI (http://localhost:8233).
- `--db-filename` keeps runs in a volume, so they survive a restart of the container.

Or, with the [Temporal CLI](https://docs.temporal.io/cli) installed: `temporal server start-dev --db-filename ./temporal.db`.

For production, use Temporal Cloud or a self-hosted Temporal cluster with a persistent database.

If the agent loses Temporal while it runs, it checks every 30 seconds and, after about a minute without an answer, logs why and exits (`temporal_watchdog.bal`), so the demo scripts or a supervisor can restart it once Temporal is back.

## Run locally

1. Start Temporal (above).
2. Create `Config.toml` (see [Configuration](#configuration)).
3. Run the agent:

   ```bash
   cd durable-tax-agent
   bal run --sticky
   ```

   `--sticky` keeps the dependency versions in `Dependencies.toml`. The first run compiles for a minute or two.

## Run with the demo scripts

With Ballerina installed, the [Temporal CLI](https://docs.temporal.io/cli) installed (or a Temporal server already on port `7233`) and `Config.toml` in place, `demo_scripts/start-demo.sh langchain` starts this agent along with the rest of the demo, and `demo_scripts/restart.sh tax` restarts it. Only the langchain coordinator has the tax tools, so the agent is skipped for the other coordinators, and also when any of the three is missing.

- **Temporal.** A Temporal already listening on `7233` is reused and left running by `stop-demo.sh`. Otherwise the scripts start the dev server from this folder, keeping its runs in `temporal.db`, and `stop-demo.sh` stops it. Waiting returns survive both a restart of the agent and a restart of Temporal. The Temporal UI is at http://localhost:8233.
- **Startup.** `bal run` compiles before it starts, so the first start can take a minute or two. The log is `.demo-logs/tax.log` (and `.demo-logs/temporal.log` when the scripts started Temporal).
- **Tracing.** With `--amp`, the scripts turn on the agent's tracing (`ballerinax/amp`) and run `bal run --observability-included`, with the endpoint and API key from the `[ballerinax.amp]` section. To trace a run you start yourself, pass that flag too: if tracing is on without it, every outgoing call fails with "the tracer store is not initialized because observability has not been enabled", starting with the first model call.
- **Dependencies.** The scripts run `bal run --sticky`. After a Ballerina upgrade, if the agent fails with "failed to load the module … from its BIR", re-resolve once with `bal build --observability-included` (no `--sticky`) and keep the new `Dependencies.toml`.

## API

The service listens on port `8014` under `/tax-agent`.

| Method | Path | Caller | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | anyone | Health check |
| `POST` | `/prepare-return` | Coordinator | Start a return; returns the `instanceId` and the draft assessment |
| `GET` | `/tax-returns/{instanceId}` | Coordinator | Status (`in progress` or `completed`), the filing and the amendment as soon as they happen, and the final summary |
| `GET` | `/tax-returns/{instanceId}/tasks` | Coordinator | The signature step waiting for the citizen, with the assessment of exactly what will be filed |
| `POST` | `/approvals/{taskId}` | Citizen | Sign (`proceed`) or decline (`reject`) the filing |
| `GET` | `/my/tax-returns` | Citizen | The caller's own returns and their status |
| `GET` | `/officer/claims` | Officer | Evidence reviews waiting for an officer, with their deadline |
| `POST` | `/officer/claims/{taskId}` | Officer | Accept or reject the evidence: `{"accepted": false, "note": "..."}` |
| `GET` | `/inbox` | anyone | The Ministry of Finance home page, with the officer workspace (signs the officer in) |

### Authentication

Every endpoint except `/health` and the inbox page requires `Authorization: Bearer <token>`: a JWT signed by the identity provider at `idpBaseUrl` (keys from `<idpBaseUrl>/oauth2/jwks`) whose audience is `expectedAudience`. Expiry is checked; the issuer is not. A missing or invalid token gets `401`, and a token without the operation's scope `403`. Every caller's token has the same audience, so the scope is what tells them apart; `openapi.yaml` documents each operation's scope (`ministryAuth`).

| Caller | Token | Checks |
| --- | --- | --- |
| Coordinator | Its agent token | `coordinatorScope` (required), granted only to the Coordinator's agent identity |
| Citizen | Their own token (OBO), obtained by the Coordinator with their consent | `citizenScope` (when set), and its `sub` must be the citizen the return was started for |
| Officer | Their own token, from signing in to the inbox | `officerScope` (required), and they can't review their own return |

A return belongs to the citizen it was started for: `user_sub` in `POST /prepare-return` (required). It is passed to the run as its input with the figures, so Temporal records it in the run's start event, which can never change and survives restarts (`ownership.bal`). Any other caller gets `403` on the signature, including the Coordinator with its own agent token. The workflow roles the steps are declared for (`citizen`, `tax-officer`) are granted by this service after those checks, never taken from the request, and the decider's `sub` is recorded in the run's history.

In Bank of Asgard, `expectedAudience` is `TAX_AGENT_CLIENT_ID`. The Coordinator (`transactions-agent/langchain-agent/tax_followup.py`) shows the signature step in the chat as a panel. On the citizen's first signature it asks for their consent and gets their OBO token for BOA-BackEnd-Tax, the ministry backend's app; the same token reads `/my/tax-returns` when the citizen asks about their return later.

`tax_id` is optional in `POST /prepare-return`: the bank has no tax ID for its users and leaves it out.

## Ministry inbox

`http://localhost:8014/tax-agent/inbox` is where a tax officer reviews the evidence for provisional reliefs. It belongs to the ministry, so this agent serves it, not the bank's app. The officer signs in at the identity provider (authorization code with PKCE, client `expectedAudience`, scope `officerScope`) and the page calls the officer API with their own token. Its public sections (tax year, filing deadline, published reliefs, review window) come from `/inbox/config`, so they always match the rules the agent applies. Its **Evidence review** section lists the open claims, built from each run's recorded input. Each claim shows the return's filing reference, a live countdown to the deadline, the relief under review (spend declared, rate, cap, relief claimed), and what the decision changes: the tax due if the officer accepts, and the tax due and increase if they reject or the deadline passes. The officer ticks a declaration in their own name before **Accept** or **Reject** is enabled, and can add a note for the record. A claim disappears once it is decided or its deadline passes. The identity provider setup for officers is in the repository README ([The tax officer](../README.md#the-tax-officer)).

## Sample requests

The examples use a local run (`http://localhost:8014`). `$TOKEN` is an agent token, `$CITIZEN_TOKEN` the citizen's own token and `$OFFICER_TOKEN` an officer's, all for `expectedAudience` (see [Authentication](#authentication)). On Agent Manager, use the agent's URL from the console without `/tax-agent`, and add `-H 'X-API-Key: <key>'`.

**1. Start a return**

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" http://localhost:8014/tax-agent/prepare-return \
  -H 'Content-Type: application/json' \
  -d '{
    "gross_income": 52000,
    "qualifying_spend": {"medical": 900, "commuting": 1400, "professional_travel": 2000},
    "user_sub": "<citizen sub>"
  }'
```

The response holds the `instanceId` and the draft assessment: total deductions 1370, taxable income 50630, tax before reliefs 11300, tax after reliefs 10820.5, a saving of 479.5, and `"evidenceNeeded": ["Professional travel"]`.

**2. Find the signature step**

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:8014/tax-agent/tax-returns/<instanceId>/tasks
```

`steps[0].taskId` is the signature, titled "Sign and file your tax return", with the assessment that will be filed.

**3. Sign the filing**

```bash
curl -X POST -H "Authorization: Bearer $CITIZEN_TOKEN" http://localhost:8014/tax-agent/approvals/<taskId> \
  -H 'Content-Type: application/json' -d '{"action": "proceed"}'
```

`{"action": "reject"}` declines, and the return is not filed. Once filed, `GET /tax-returns/<instanceId>` shows `filing`, with `provisionalReliefs: ["Professional travel"]`.

**4. Review the evidence, as an officer**

```bash
curl -H "Authorization: Bearer $OFFICER_TOKEN" http://localhost:8014/tax-agent/officer/claims
curl -X POST -H "Authorization: Bearer $OFFICER_TOKEN" http://localhost:8014/tax-agent/officer/claims/<claimTaskId> \
  -H 'Content-Type: application/json' -d '{"accepted": false, "note": "No receipts for the March trip"}'
```

Or do nothing: when `reviewDeadlineMinutes` pass, the review ends unanswered.

**5. Read the outcome**

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:8014/tax-agent/tax-returns/<instanceId>
```

After a rejection or a missed deadline, `amendment` shows `withdrawnReliefs: ["Professional travel"]`, tax due 10995.5 and an additional tax of 175, and the summary explains why.

## Deploy on WSO2 Agent Manager

### 1. Create the agent

In the console, create a **platform-hosted** agent with these settings:

| Field | Value |
| --- | --- |
| Repository | Your copy of this repository, path `/durable-tax-agent` |
| Build type | Ballerina |
| Interface type | Custom API |
| Port | `8014` |
| Base path | `/tax-agent` |
| OpenAPI spec | `/openapi.yaml` |

Or with `amctl` and a manifest:

```yaml
apiVersion: agent-manager.wso2.com/v1alpha1
kind: Agent
spec:
  name: durable-tax-agent
  displayName: Durable Tax Filing Agent
  agentType: {type: agent-api, subType: custom-api}
  provisioning:
    type: internal
    repository: {url: "<your repository URL>", branch: main, appPath: /durable-tax-agent}
  build: {type: buildpack, buildpack: {language: ballerina}}
  inputInterface: {type: HTTP, port: 8014, basePath: /tax-agent, schema: {path: /openapi.yaml}}
  configurations:
    enableAutoInstrumentation: true
    env:
      - {key: BAL_CONFIG_VAR_BALLERINA_WORKFLOW_URL, value: "<temporal-host>:7233"}
      - {key: BAL_CONFIG_VAR_BALLERINA_WORKFLOW_TASKQUEUE, value: durable-tax-agent-amp}
      - {key: BAL_CONFIG_VAR_GATEWAYBASEURL, value: "<LLM proxy URL>"}
      - {key: BAL_CONFIG_VAR_GATEWAYAUTH, value: identity}
      - {key: BAL_CONFIG_VAR_LLMIDPTOKENURL, value: "<token endpoint of the identity provider holding the tax agent's app>"}
      - {key: BAL_CONFIG_VAR_LLMIDPCLIENTID, value: "<the client ID of the tax agent's app>"}
      - {key: BAL_CONFIG_VAR_LLMIDPCLIENTSECRET, value: "<the app's client secret>", isSensitive: true}
      - {key: BAL_CONFIG_VAR_LLMIDPAUDIENCE, value: llm_gateway}
      - {key: BAL_CONFIG_VAR_LLMMODEL, value: claude-haiku-5-5}
      - {key: BAL_CONFIG_VAR_IDPBASEURL, value: "<identity provider URL>"}
      - {key: BAL_CONFIG_VAR_EXPECTEDAUDIENCE, value: "<TAX_AGENT_CLIENT_ID>"}
      - {key: BAL_CONFIG_VAR_COORDINATORSCOPE, value: coordinate_tax_returns}
      - {key: BAL_CONFIG_VAR_CITIZENSCOPE, value: file_tax_return}
      - {key: BAL_CONFIG_VAR_OFFICERSCOPE, value: review_tax_claims}
      - {key: BAL_CONFIG_VAR_REVIEWDEADLINEMINUTES, value: "3"}
```

For the API key instead, replace the five identity lines with `BAL_CONFIG_VAR_GATEWAYAUTH` = `apikey` and `BAL_CONFIG_VAR_GATEWAYAPIKEY` (sensitive).

```bash
amctl agent create -f agent.yaml --project default
```

### 2. Environment variables

Ballerina reads configuration on Agent Manager only from `BAL_CONFIG_VAR_<NAME>` environment variables: each [setting](#settings), in capitals. A `BAL_CONFIG_VAR_*` variable that nothing reads stops the program at startup, so set only the settings you use, plus Temporal's:

| Variable | Value |
| --- | --- |
| `BAL_CONFIG_VAR_BALLERINA_WORKFLOW_URL` | Temporal's gRPC address, `<host>:<port>` |
| `BAL_CONFIG_VAR_BALLERINA_WORKFLOW_TASKQUEUE` | A task queue used only by this deployment, for example `durable-tax-agent-amp` |

`LOCAL` mode is the default and connects without TLS, which suits a Temporal dev server. For a server with TLS, also set:

| Variable | Value |
| --- | --- |
| `BAL_CONFIG_VAR_BALLERINA_WORKFLOW_MODE` | `SELF_HOSTED` (or `CLOUD` for Temporal Cloud) |
| `BAL_CONFIG_VAR_BALLERINA_WORKFLOW_NAMESPACE` | The Temporal namespace |
| `BAL_CONFIG_VAR_BALLERINA_WORKFLOW_AUTHAPIKEY` | An API key, as a secret |

TLS is used only when an API key, an mTLS certificate or a CA certificate is set. mTLS certificate files can be added as file mounts. Each mount's `mountPath` is a folder, the file appears at `<mountPath>/<key>`, and each folder holds one file.

Use a separate task queue for each deployment. Two deployments that share a task queue on the same Temporal namespace take each other's work.

### 3. Let Agent Manager reach Temporal and the gateway

Agent pods can only make outbound calls to public hosts on ports 80 and 443 and to the platform gateway. Port `7233` is blocked, and so is a laptop LLM gateway on `8443`: on Agent Manager, `BAL_CONFIG_VAR_GATEWAYBASEURL` must be an LLM gateway the pod can reach on 443, or it needs an egress rule like the one below. The same goes for `llmIdpTokenUrl` in identity mode. For Temporal, choose one:

**A. Temporal behind TLS on port 443 at a public address.** Put Temporal behind a TLS proxy (for example Caddy with `reverse_proxy h2c://127.0.0.1:7233`, or nginx with `grpc_pass`) on a host with a public IP, and set `BAL_CONFIG_VAR_BALLERINA_WORKFLOW_URL` to `<hostname>:443` in `SELF_HOSTED` mode. Protect it with mTLS or an API key: an open Temporal server exposes every run's history and lets anyone start or stop runs.

**B. Allow egress to Temporal (local k3d install).** When Temporal runs on the same machine as a local Agent Manager, add a NetworkPolicy that lets the agent's pod reach it on `7233`.

1. Find the address the cluster uses to reach the Docker host:

   ```bash
   docker network inspect k3d-amp-local --format '{{(index .IPAM.Config 0).Gateway}}'
   ```

   This is the address for Temporal running as a Docker container with `-p 7233:7233`. For Temporal running directly on a macOS host under Rancher Desktop, use `192.168.5.2`.

2. Find the agent's data-plane namespace:

   ```bash
   docker exec k3d-amp-local-server-0 kubectl get ns | grep '^dp-'
   ```

3. Apply the policy, replacing `<namespace>` and `<temporal-ip>`:

   ```yaml
   apiVersion: networking.k8s.io/v1
   kind: NetworkPolicy
   metadata:
     name: allow-temporal-egress
     namespace: <namespace>
   spec:
     podSelector:
       matchLabels:
         openchoreo.dev/component: durable-tax-agent
     policyTypes: [Egress]
     egress:
       - to:
           - ipBlock:
               cidr: <temporal-ip>/32
         ports:
           - port: 7233
             protocol: TCP
   ```

   ```bash
   docker cp allow-temporal-egress.yaml k3d-amp-local-server-0:/tmp/
   docker exec k3d-amp-local-server-0 kubectl apply -f /tmp/allow-temporal-egress.yaml
   ```

   Select the pod by `openchoreo.dev/component`. Agent pods do not carry the `amp.wso2.com/workload=agent` label.

4. Set `BAL_CONFIG_VAR_BALLERINA_WORKFLOW_URL` to `<temporal-ip>:7233`.

When the pod starts, its log shows `Registered the WorkflowKind search attribute`, and Temporal lists the pod as a poller on the task queue:

```bash
temporal task-queue describe --task-queue durable-tax-agent-amp
```

### 4. Tokens for Try It

The console's **Try It** page needs a token for every endpoint except `/health` and the inbox (see [Authentication](#authentication)). `openapi.yaml` declares them as the OAuth2 scheme `ministryAuth`, with the scope each operation needs: `coordinate_tax_returns` for the Coordinator's operations (an agent token), `file_tax_return` to sign a return or read your own (the citizen's token, for the `user_sub` the return was started with), and `review_tax_claims` for the officer's. `authorization` is already among the agent's default allowed CORS headers, so no CORS change is needed.

### 5. Try the durability

1. From the bank's chat, prepare a return that includes professional travel and sign it. The chat reports it filed, with the travel relief provisional.
2. Close the chat. In the Temporal UI the run is still `Running`, waiting on the officer's review and its deadline.
3. Click **Suspend** on the agent's Deploy page, then **Re-deploy** (locally: stop `bal run` and start it again). The new process picks the run up where it was.
4. In the Ministry inbox, reject the evidence, or let the deadline pass. The agent amends the return.
5. Open a new chat and ask how the tax return is going. The run's history shows one `fileReturn`, the officer's review and one `amendReturn`.

## Project layout

| File | Contents |
| --- | --- |
| `workflows.bal` | The `taxAgent` durable agent: prompt, tools, the citizen's signature on `fileReturn`, the officer's `evidenceReview` task and its deadline |
| `functions.bal` | The tax rules, the `assessReturn` tool and the `fileReturn` and `amendReturn` activities |
| `main.bal` | The HTTP service |
| `auth.bal` | JWT validation for the Coordinator's agent token, the citizen's token and the officer's token |
| `ownership.bal` | A return's recorded input (citizen, figures, return number), read from the run's start event |
| `returns.bal` | What the Coordinator, the citizen and the officer read: status, signature step, open claims |
| `decisions.bal` | Recording the citizen's signature and the officer's review, one at a time |
| `inbox_page.bal` | The Ministry of Finance home page and officer workspace |
| `types.bal` | Request, assessment and response types |
| `connections.bal` | The model provider (Anthropic through the LLM gateway), with the API key or a token from the tax agent's app |
| `llm_token.bal` | Identity mode: the app's token from the identity provider, served to the model provider on the loopback interface |
| `temporal_watchdog.bal` | Exits the agent when it loses Temporal, so it can be restarted |
| `config.bal` | Configurable values, checked at startup |
| `openapi.yaml` | The API spec Agent Manager uses for Try It |
