# moesif-claims-analytics

A custom AI Gateway policy that sends one Moesif event per request. The event carries the request/response facts the built-in Moesif publisher sends, plus a configurable list of claims from the caller's JWT.

## Why a policy that publishes on its own

The gateway's built-in Moesif publisher (policy-engine `analytics/publishers/moesif.go`) builds each event's `metadata` from a fixed list of keys: API identity, `aiMetadata`, `aiTokenUsage`, sizes, latencies, `llmCost`, guardrail and application fields. The collector does gather the JWT's claims (`x-wso2-auth-properties`), and policies can add `AnalyticsMetadata`, but the publisher copies neither into the Moesif event. The only identity that gets through is `x-wso2-user-id`, as `user_id`. No policy can change what the built-in publisher sends, so this one sends its own events straight to the Moesif Collector API (`POST /v1/events/batch`).

## What an event contains

The metadata uses the **same keys and nesting as the built-in event** (`aiMetadata`, `aiTokenUsage`, `applicationName`, `mcpAnalytics`, `error*`, …), so Moesif's default dashboards and any chart built on the built-in event read these events unchanged. What the built-in event doesn't have is added under new keys only. An LLM call:

```json
{
  "request":  { "time": "…", "uri": "/boa-llm-v2/v1/messages", "verb": "POST", "api_version": "v1",
                "ip_address": "203.0.113.9", "headers": { "User-Agent": "…" } },
  "response": { "time": "…", "status": 200, "headers": { "Content-Type": "application/json" } },
  "user_id": "<userIdClaim, default sub; \"anonymous\" when there is none>",
  "company_id": "<companyIdClaim, if set>",
  "transaction_id": "<gateway request id>",
  "direction": "Incoming",
  "metadata": {
    "correlationId": "…", "apiId": "…", "apiName": "Bank of Asgard - LLM v2 (guardrails)",
    "apiVersion": "v1", "apiContext": "/boa-llm-v2", "apiType": "LlmProxy", "subType": "LlmProxy",
    "projectId": "", "commonName": "N/A", "isEgress": true,
    "applicationId": "…", "applicationName": "Bank of Asgard - Transactions Agent",
    "aiMetadata": { "model": "claude-haiku-5-5", "vendorName": "anthropic", "vendorVersion": "v1",
                    "llmCost": 0.0004231, "requestedModel": "claude-haiku-5-5" },
    "aiTokenUsage": { "promptTokens": 2, "completionTokens": 316, "totalTokens": 4318, "hour": 12,
                      "cacheReadTokens": 4000, "cacheCreationTokens": 0, "inputTokensTotal": 4002 },
    "requestSize": 11149, "responseSize": 1955, "responseContentType": "application/json",
    "backendLatency": 2480,
    "source": "moesif-claims-analytics", "routeName": "…", "stream": false,
    "duration": 2830, "timeToFirstByte": 2475,
    "auth": { "authenticated": true, "type": "jwt", "credentialId": "<client_id>" },
    "claims": { "org_name": "…", "act.sub": "…", "scope": "openid profile" }
  }
}
```

An MCP call carries `mcpAnalytics` instead of `aiMetadata`/`aiTokenUsage`, with the built-in keys: `sessionId`, `jsonRpcMethod`, `jsonRpcId`, `capability` (`TOOL`, `RESOURCE`, `PROMPT`), `capabilityName` (or `resourceUri` for resources), `clientInfo`, `serverInfo`, `isError` and `errorCode`. They are read from the JSON-RPC request and response, buffered or streamed (SSE). A response with status 400 or above adds `errorType`, `errorCode`, `errorMessage` and `error`, as the built-in event does.

**Added keys** (not in the built-in event): `source`, `routeName`, `stream`, `duration`, `timeToFirstByte`, `auth`, `claims`, `aiMetadata.requestedModel`, and the cache fields in `aiTokenUsage`.

How some fields differ from the built-in event:

- **Application.** `applicationName` and `applicationId` come from the auth policy, as for the built-in event. `api-key-auth` provides both, for a key bound to an application. `jwt-auth` provides only an id, and only when the key manager sets `applicationIdClaim`.
- **Tokens.** The token fields are sent together whenever the response reports usage, zeros included. A `0` means "none", and a missing field means "not reported"; `hour` is always there.
- `promptTokens` is the provider's own figure, so its meaning depends on the vendor, as in the built-in event. Anthropic and Bedrock leave cached input out of it. OpenAI-compatible APIs and Gemini include it, so for them `cacheReadTokens` is part of `promptTokens`. For charts across vendors, use **`aiTokenUsage.inputTokensTotal`**: every input token the model processed, cached or not, for every vendor.
- `cacheReadTokens` is input read from the prompt cache. `cacheCreationTokens` is input written to it (Anthropic, Bedrock; OpenAI and Gemini don't report writes, so it is 0 for them). `totalTokens` is the provider's own total, or else `inputTokensTotal` + `completionTokens`.
- `aiMetadata.vendorName` is inferred from the response's usage block (`anthropic`, `openai-compatible`, `gemini`, `bedrock`) unless the `vendorName` parameter sets it, so it can differ from the built-in event's provider name (for Mistral, for example). `vendorVersion` is the API version, as in the built-in event.
- **Errors.** The built-in event sorts gateway faults into categories (`AUTH`, `THROTTLED`, `TARGET_CONNECTIVITY`) using Envoy's response flags, which a policy can't see. The errors that reach this policy are the upstream's own responses. The built-in event files those as `errorType` `OTHER` and `errorMessage` `UNCLASSIFIED`, and so does this policy.
- **Latencies.** They are measured where the policy sits in the chain, not from Envoy's timestamps. `backendLatency` runs from the moment the request leaves this policy to the end of the response body, so it includes any request policies listed after this one (guardrails, for instance). `duration` covers the whole exchange as this policy sees it. `requestMediationLatency`, `responseMediationLatency` and `responseLatency` are not sent, because a policy can't measure them.
- `llmCost` comes from the `llm-cost` policy, when the route has it. Token usage is read from the response itself: Anthropic, OpenAI-compatible (Mistral included), Gemini and Bedrock Converse, buffered or streamed (SSE). Gzip-encoded bodies are decoded. The body's own gzip magic bytes decide, not the `content-encoding` header, because the gateway can hand policies an already-decompressed body under a `gzip` header (clients that send `Accept-Encoding: gzip`, such as httpx). Before v0.2.1 such calls arrived in Moesif with no token counts. The counts (`promptTokens`, `completionTokens`, `totalTokens`, `cacheReadTokens`, `cacheCreationTokens`, `inputTokensTotal`) are Anthropic's own `usage` figures, not derived.
- `isGuardrailHit` and `guardrailName` are not sent. A guardrail that blocks a request ends it before this policy's response phase (see [Limits](#limits)). Report blocks from the built-in event, which has them, with the guardrail's reason and direction under `metadata.error`; the [agent dashboard](../../moesif-dashboard/README.md) does.
- No other headers, no bodies and no `Authorization` value are ever sent. Query strings are removed from `uri`.

## Configuration

API-level parameters, set when attaching the policy:

| Parameter | Default | Meaning |
|---|---|---|
| `claims` | `[]` | Claims to publish under `metadata.claims`. Dotted names reach into object claims (`act.sub`). The policy sends the key as configured, but Moesif stores the dots in a metadata key as underscores, so `act.sub` is `metadata.claims.act_sub` in searches and charts. `sub`, `iss`, `aud`, `scope`/`scp` and `jti` come from the AuthContext's typed fields. `exp`, `nbf` and `iat` are not available, because `jwt-auth` doesn't keep them. A claim the token doesn't carry is left out. |
| `userIdClaim` | `sub` | Claim used as Moesif `user_id`. If the token doesn't carry it, the AuthContext subject is used instead. With neither (an API key, or no auth at all), `user_id` is `anonymous`, as in the built-in event. |
| `companyIdClaim` | none | Claim used as Moesif `company_id`, e.g. an organisation id. |
| `vendorName` | inferred | Overrides `metadata.aiMetadata.vendorName`. |

Gateway-wide settings live in the gateway's `config.toml`:

```toml
[policy_configurations.moesif_claims_analytics_v0]
application_id = '{{ env "MOESIF_CLAIMS_APPLICATION_ID" "" }}'
base_url = "https://api.moesif.net"
batch_size = 50
flush_interval_seconds = 5
queue_size = 10000                     # events held while waiting; beyond it new events are dropped (logged once a minute)
max_buffered_response_bytes = 1048576  # non-streamed bodies above this report no tokens
```

If `application_id` is empty, the policy logs a warning and does nothing. Pass the ID through the gateway runtime's environment, so it never sits in API definitions or in a tracked file.

To send the events to the same Moesif application as the built-in publisher, reuse the variable the gateway already reads for it instead of a second one holding the same value:

```toml
[policy_configurations.moesif_claims_analytics_v0]
application_id = '{{ env "APIP_GW_ANALYTICS_PUBLISHERS_MOESIF_APPLICATION_ID" "" }}'
```

The gateway runtime container must have that variable in its environment. When the built-in publisher's id is written in `config.toml` instead, set the variable as well, or use a separate variable as above.

## Build it into the gateway image

Add the policy to the `build.yaml` used for your gateway image. `filePath` is relative to that `build.yaml`, so copy or symlink this directory next to it:

```yaml
policies:
  # …existing entries…
  - name: moesif-claims-analytics
    filePath: ./policies/moesif-claims-analytics
```

```bash
ap gateway image build --config build.yaml --name <your-image-prefix>
```

Point `docker-compose.yaml` at the new runtime and controller images and restart the gateway. The policy then shows up in the gateway's policy list in AI Workspace (`provision.py --check` lists the installed policies).

## Attach it

The policy goes **directly after the API's auth policy** (`api-key-auth` or `jwt-auth`):

- It needs the AuthContext that the auth policy leaves behind: claims and the user from `jwt-auth`, the application from `api-key-auth`.
- Response policies run in reverse order, so on the way back it runs after `llm-cost` and the response guardrails, and sees the cost and the final status.

Example for the v2 LLM proxy's `globalPolicies`:

```json
[
  { "name": "jwt-auth", "version": "v1", "params": { "issuers": ["<key manager>"] } },
  { "name": "moesif-claims-analytics", "version": "v0", "params": {
      "claims": ["org_name", "act.sub", "scope", "client_id"],
      "userIdClaim": "sub",
      "companyIdClaim": "org_id" } },
  "…guardrails…",
  { "name": "llm-cost", "version": "v1", "params": {} }
]
```

With API-key authentication there is no JWT. Events still carry the application the key belongs to, but no claims, and `user_id` is `anonymous`.

## Duplicate events

The built-in publisher keeps sending its own event for the same request. Choose one of these:

- **Separate Moesif application (recommended).** Give this policy its own `application_id`. Because the field names match, a dashboard built on the built-in event works there too: copy it to the new application.
- **Same application.** Filter on `metadata.source = moesif-claims-analytics` (or its absence) in every chart, otherwise each call is counted twice. Bank of Asgard's local gateways do this, with the `application_id` read from the built-in publisher's variable (see "Configuration").
- **Suppress the built-in event for these APIs** by adding their contexts to `[collector] ignore_path_prefixes` in `config.toml`. Note that this also removes their traffic-log lines.

## Limits

- A request that a later policy short-circuits never reaches this policy's response phase, so it produces no event. Examples: a guardrail's 422 in the request phase, or a response guardrail that replaces the response. The built-in event still records it (`isGuardrailHit`).
- Bedrock's binary event-stream responses report no tokens.
- Sending is best effort: one attempt per batch, no retry. Events still queued when the gateway stops are lost.
- Claims can be personal data (`email`, `name`). Publish only what your Moesif retention and privacy terms allow.

## Develop

```bash
cd gateway-setup/policies/moesif-claims-analytics
go vet ./... && go test -race ./...
```

The module targets `github.com/wso2/api-platform/sdk/core v0.3.4`, the SDK the AI Gateway 1.2.x custom-policy builds use.
