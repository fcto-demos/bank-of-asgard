# moesif-claims-analytics

A custom AI Gateway policy that sends one Moesif event per request. The event carries the request/response facts the built-in Moesif publisher sends, plus a configurable list of claims from the caller's JWT.

## Why a policy that publishes on its own

The gateway's built-in Moesif publisher (policy-engine `analytics/publishers/moesif.go`) builds each event's `metadata` from a fixed list of keys: API identity, `aiMetadata`, `aiTokenUsage`, sizes, latencies, `llmCost`, guardrail and application fields. The collector does gather the JWT's claims (`x-wso2-auth-properties`), and policies can add `AnalyticsMetadata`, but the publisher copies neither into the Moesif event. The only identity that gets through is `x-wso2-user-id`, as `user_id`. No policy can change what the built-in publisher sends, so this one sends its own events straight to the Moesif Collector API (`POST /v1/events/batch`).

## What an event contains

```json
{
  "request":  { "time": "…", "uri": "/boa-llm-v2/v1/messages", "verb": "POST", "api_version": "v1",
                "ip_address": "203.0.113.9", "headers": { "User-Agent": "…" } },
  "response": { "time": "…", "status": 200, "headers": { "Content-Type": "application/json" } },
  "user_id": "<userIdClaim, default sub>",
  "company_id": "<companyIdClaim, if set>",
  "transaction_id": "<gateway request id>",
  "direction": "Incoming",
  "metadata": {
    "source": "moesif-claims-analytics",
    "correlationId": "…", "apiId": "…", "apiName": "Bank of Asgard - LLM v2 (guardrails)",
    "apiVersion": "v1", "apiContext": "/boa-llm-v2", "apiType": "LlmProxy", "subType": "LlmProxy",
    "projectId": "", "routeName": "…", "hour": 12, "stream": false, "isEgress": true,
    "model": "claude-haiku-5-5", "requestedModel": "claude-haiku-5-5", "vendorName": "anthropic",
    "promptTokens": 2, "completionTokens": 316, "totalTokens": 4318,
    "cacheReadTokens": 4000, "cacheCreationTokens": 0, "inputTokensTotal": 4002,
    "llmCost": 0.0004231,
    "requestSize": 11149, "responseSize": 1955, "responseContentType": "application/json",
    "duration": 2830, "backendLatency": 2480, "timeToFirstByte": 2475,
    "auth": { "authenticated": true, "type": "jwt", "credentialId": "<client_id>" },
    "claims": { "org_name": "…", "act.sub": "…", "scope": "openid profile" }
  }
}
```

How some fields differ from the built-in event:

- Token fields are sent together whenever the response reports usage, zeros included. A `0` means "none", and a missing field means "not reported".
- `promptTokens` is the provider's own figure, so its meaning depends on the vendor. Anthropic and Bedrock leave cached input out of it. OpenAI-compatible APIs and Gemini include it, so for them `cacheReadTokens` is part of `promptTokens`. For charts across vendors, use **`inputTokensTotal`**: every input token the model processed, cached or not, for every vendor.
- `cacheReadTokens` is input read from the prompt cache. `cacheCreationTokens` is input written to it (Anthropic, Bedrock; OpenAI and Gemini don't report writes, so it is 0 for them).
- `totalTokens` is the provider's own total, or else `inputTokensTotal` + `completionTokens`. The built-in event reports 0 for Anthropic.
- The latencies are measured where the policy sits in the chain, not from Envoy's timestamps. `backendLatency` runs from the moment the request leaves this policy to the end of the response body, so it includes any request policies listed after this one (guardrails, for instance). `duration` covers the whole exchange as this policy sees it. `requestMediationLatency` and `responseMediationLatency` are not reported, because a policy cannot measure them.
- `llmCost` comes from the `llm-cost` policy, when the route has it. Token usage is read from the response itself: Anthropic, OpenAI-compatible (Mistral included), Gemini and Bedrock Converse, buffered or streamed (SSE). Gzip-encoded bodies are decoded.
- No other headers, no bodies and no `Authorization` value are ever sent. Query strings are removed from `uri`.

## Configuration

API-level parameters, set when attaching the policy:

| Parameter | Default | Meaning |
|---|---|---|
| `claims` | `[]` | Claims to publish under `metadata.claims`. Dotted names reach into object claims (`act.sub`). `sub`, `iss`, `aud`, `scope`/`scp` and `jti` come from the AuthContext's typed fields. `exp`, `nbf` and `iat` are not available, because `jwt-auth` doesn't keep them. A claim the token doesn't carry is left out. |
| `userIdClaim` | `sub` | Claim used as Moesif `user_id`. If the token doesn't carry it, the AuthContext subject is used instead. |
| `companyIdClaim` | none | Claim used as Moesif `company_id`, e.g. an organisation id. |
| `vendorName` | inferred | Overrides `metadata.vendorName`. |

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

The policy goes **directly after `jwt-auth`**:

- In the request phase it needs the AuthContext that `jwt-auth` leaves behind.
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

With API-key authentication there is no JWT. Events are still sent, but without claims and with no `user_id`.

## Duplicate events

The built-in publisher keeps sending its own event for the same request. Choose one of these:

- **Separate Moesif application (recommended).** Give this policy its own `application_id`. The built-in dashboards stay as they are, and the claims events land in their own app.
- **Same application.** Filter on `metadata.source = moesif-claims-analytics` (or its absence) in every chart, otherwise each call is counted twice.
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
