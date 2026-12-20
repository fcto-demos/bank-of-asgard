# Daily Spending Digest agent

An autonomous agent that writes each subscribed customer a summary of their last 7 days of spending, by category, every day at the time they choose. Ballerina on Temporal, like the tax agent (`durable-tax-agent/`). It listens on port `8015`, under `/digest-agent`.

Customers set it up from the web app's **Daily digest** page or by asking Saga in the chat. They consent once. After that the agent reads their spending summary every day without them being there, until they stop it.

The token flows, step by step, and the security review are in [docs/spending-digest-security.md](../docs/spending-digest-security.md).

## How it gets access to a customer's spending

The agent never holds the customer's password or session. It holds a **standing permission that the customer delegated to it**, and that permission is limited in every direction:

- **One consent.** The customer approves the digest agent once, on the identity provider's consent screen. The flow is the authorization code grant with `requested_actor` = this agent, and the scopes are `read_spending_summary offline_access`. The resulting token has `sub` = the customer and `act.sub` = the digest agent.
- **A refresh token, encrypted at rest and bound to the app.** `offline_access` yields a refresh token. The agent stores it in its registry, encrypted with AES-256-GCM. The key is in `Config.toml` and never reaches Temporal or the database. The digest app is a confidential client, so the refresh token is useless without the app's client secret.
- **A fresh short-lived token per run.** Each daily run exchanges the refresh token for an access token valid for about 5 minutes, and stores the rotated refresh token. The refreshed token keeps `sub`, `act` and the scope. This was verified on WSO2 IS.
- **Totals only.** `read_spending_summary` opens a single endpoint, `GET /spending/summary` on the transactions API, which returns category totals and nothing else: no transactions, merchants or balances. That endpoint also requires `act.sub` = this agent and `aud` = this agent's app, so the scope is useless to any other agent or app.
- **Bound to the agent's key (DPoP).** The digest app's tokens are DPoP-bound: the identity provider puts the thumbprint of the agent's key in each token (`cnf.jkt`). Every token request and every call to the transactions API carries a fresh proof signed with that key, for that method and URL. A copied access token or refresh token is useless without the key (verified on IS: a refresh without a proof, or with another key, is refused). The transactions API accepts the summary only as `Authorization: DPoP` with a valid proof.
- **Revocable at once.** Stopping the digest (in the app or through Saga) deletes the subscription and revokes the refresh token at the identity provider. If the token is revoked or expires on the identity provider's side, the next run gets `invalid_grant`. The subscription then moves to `needs_reconsent`, and the customer is asked to consent again. Runs stop until they do; the time, time zone and past digests are kept. The web app tells them in three places: a banner on every page ("Your Daily spending digest has stopped…", dismissable for the session), a red "Access expired" line with a **Renew access** button on the profile page's digest section, and the **Access expired** status with **Give access** on the Daily digest page.

Saga, the chat assistant, can set up, change or stop a customer's subscription with a separate scope, `manage_spending_digest`. It never gets the standing permission itself: only the digest agent does, through its own consent.

## How it runs

- **The registry is the source of truth.** It is an H2 database file under `data/`, encrypted as a whole (`databaseFileKey`) and readable only by its owner, that records who subscribed, at what time and in which time zone, the encrypted refresh token, and their recent digests. There is one row per customer, keyed by the `sub` of a verified token.
- **A ticker checks it every minute.** When a customer's local time passes their chosen time, the ticker starts that day's run as a Temporal workflow with the ID `digest-<key>-<date>`. A run starts at most once per customer per day: the registry claims the day, and Temporal refuses a duplicate ID. A service that was down at run time catches up the same day. **Run now** starts an extra run immediately.
- **Each run is a short workflow with two activities.**
  1. Collect the summary: refresh the token, call the transactions API, and store the totals.
  2. Write the summary text with the model (through the AI gateway, with no tools). If the model can't be reached, a plain listing is used instead.
- **Temporal's history holds only opaque keys:** a random key per subscription, which only the registry links to a customer, and the digest ID. It never holds a token, a figure or a customer identifier.

## Identity provider setup

1. **Create the agent.** Create an agent named *Spending Digest Agent*. Its ID and secret become `digestAgentId` and `digestAgentSecret`. Agents are user-type identities, so their secret follows the password policy, **expiry included**. When it expires, the agent can no longer sign in, and new consents fail ("Agent sign-in failed … may have expired" in its log). Rotate the secret, update `digestAgentSecret`, and run `./demo_scripts/restart.sh digest`.
2. **Create the digest app.** Create a **Traditional Web Application** (OpenID Connect) for it, named **BOA-Agent-Digest** (an *Agent* app in the [naming convention](../README.md#naming-convention)), as a **confidential** client (not public): it runs on a server and holds refresh tokens, so every token, refresh and revoke request must authenticate the app. Its client ID and secret become `digestAppClientId` and `digestAppClientSecret`. PKCE is still used on every authorization code. Configure it with:
   - grant types: authorization code, plus **refresh token**, with refresh tokens rotated on use (30-day expiry);
   - access token lifetime: about 5 minutes;
   - redirect URIs: `http://localhost:8015/digest-agent/callback` (the customer's consent) and `http://localhost:8011/callback` (Saga's);
   - only with `gatewayAuth = "identity"`: the **token exchange** grant too, and `llm_gateway` in the access token audience (see "Who the model call is recorded as").
3. **Transactions API resource.** Add the scope `read_spending_summary`.
4. **New API resource.** Create *Spending Digest API*, with identifier `digest_service`, and add the scope `manage_spending_digest`.
5. **API authorization on the digest app.** Authorize both resources: the Transactions API with `read_spending_summary`, and the Spending Digest API with `manage_spending_digest`.
6. **DPoP.** On the digest app's **Protocol** tab, set **Access Token → Token binding type** to **DPoP**. The agent refuses a consent whose token isn't bound to its key.
7. **Customer role.** Create a role whose **audience is the digest app**, holding both scopes, and assign it to customers. If the role's audience doesn't match the app's, the scopes are silently left out of the token.
8. **transactions-api.** In `transactions-api/.env`, set `DIGEST_AGENT_ID` and `DIGEST_AGENT_APP_ID`. Without them, `/spending/summary` answers 503.

## Configuration

Create `Config.toml` in this folder. It is gitignored. Every value is required:

```toml
idpBaseUrl = "https://idp.example.com"
idpIssuer = "https://idp.example.com/oauth2/token"
digestAppClientId = "<digest app client ID>"
digestAppClientSecret = "<digest app client secret>"
digestAgentId = "<digest agent ID>"
digestAgentSecret = "<digest agent secret>"
consentRedirectUri = "http://localhost:8015/digest-agent/callback"
userAppClientId = "<the web app's client ID: APP_CLIENT_ID in app/public/config.js>"
sagaAgentId = "<TRANSACTIONS_AGENT_ID from transactions-agent/.env>"
manageScope = "manage_spending_digest"
summaryScope = "read_spending_summary"
transactionsApiUrl = "http://localhost:8010"
gatewayBaseUrl = "https://gateway.example.com/boa-llm-v1"
gatewayAuth = "apikey"            # or "identity": see "Who the model call is recorded as"
gatewayApiKey = "<the gateway API key, as for the tax agent>"   # apikey mode only
# llmAudience = "llm_gateway"     # identity mode: the LLM gateway's audience
llmModel = "claude-haiku-5-5"
appOrigin = "http://localhost:5173"
databasePath = "./data/digest"
databaseFileKey = "<openssl rand -hex 32>"
tokenEncryptionKey = "<openssl rand -base64 32>"
tokenEncryptionKeyId = "1"
dpopKeyFile = "./dpop-key.pem"
digestDays = 7

[ballerina.workflow]
mode = "LOCAL"
taskQueue = "durable-digest-agent"
```

Two keys protect the registry, and both stay out of Temporal and the database:

- **`databaseFileKey`** encrypts the whole H2 file (`CIPHER=AES`). Without it, the file can't be read. If you change or lose it, delete `data/`: every customer has to consent again. A registry created before this setting existed can't be opened either. The agent says so at startup; delete `data/`.
- **`tokenEncryptionKey`** encrypts each stored refresh token (AES-256-GCM), labelled with `tokenEncryptionKeyId`. If it leaks, revoke the tokens at the identity provider and rotate it.

**DPoP key.** The agent proves possession of a P-256 key on every token request and API call. Generate it once, next to `Config.toml`. It is gitignored:

```bash
cd durable-digest-agent
(umask 077 && openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out dpop-key.pem)
```

Customers' refresh tokens are bound to this key. If you replace or lose it, every customer has to consent again: at each subscription's next run, the identity provider refuses the refresh, and the subscription moves to **Access expired** with a **Give access** button. The same happens to a subscription whose token predates DPoP binding.

**Rotating the token key:**
1. Move the current values to `previousTokenEncryptionKey` and `previousTokenEncryptionKeyId`.
2. Set a new `tokenEncryptionKey` and a new `tokenEncryptionKeyId`.
3. Run `./demo_scripts/restart.sh digest`. At startup, the agent re-encrypts every stored token with the new key and logs how many it re-encrypted. A token it can't read is dropped, and that customer is asked to consent again.
4. Once the log reports none left, remove both `previous…` settings.

For a deployment, inject these keys and the other secrets from a secret store as environment variables (`BAL_CONFIG_VAR_<NAME>`, for example `BAL_CONFIG_VAR_TOKENENCRYPTIONKEY`), not in `Config.toml`. The demo scripts make `data/` owner-only (`chmod 700`).

**Who the model call is recorded as.** With `gatewayAuth = "apikey"`, the gateway sees the API key's application and no user. With `gatewayAuth = "identity"`, each run exchanges the customer's delegated token at the identity provider (RFC 8693: that token as subject, the agent's own token as actor) for one whose only audience is `llmAudience`. The model call then carries the customer as `sub` and the digest agent as `act.sub`, and the gateway's analytics record it as the agent working for that customer. The exchanged token is held in memory for the run only, never in Temporal's history or the database. If the exchange fails, or the agent restarted between the run's two activities, the call carries the agent's own token and is recorded as the agent alone. The token audit shows `token_exchange_initiated`, `token_exchanged` (or `token_exchange_failed`) and the `llm_call` with the token type it used. The digest app needs the **token exchange** grant and the `llm_gateway` audience in the identity provider, and the gateway needs `jwt-auth` on the LLM proxy (see [gateway-setup/README.md](../gateway-setup/README.md)). **Not usable with a `mixed` gateway yet:** that mode requires the application's API key on every call as well as the token, and the model connector (`ballerinax/ai.anthropic` 1.5.0) sends only one credential and can't add headers, so the call gets a 401 "Valid API key required". Keep `gatewayAuth = "apikey"` until the connector can add headers. Open point for then: the exchange request carries a DPoP proof, like all of the agent's token requests, so the identity provider may bind the exchanged token to the agent's key (`cnf.jkt`), yet the model call sends it as a plain bearer token. A gateway that enforces the binding would refuse it (every digest would then fall back to its plain text); one that doesn't gets no protection from the binding. Sending a proof needs a new header on every call, which also needs the connector change, so check the gateway's handling of `cnf` when this mode is turned on, and ask for an unbound token for the LLM audience if it enforces it.

## Run

A Temporal server must be listening on `localhost:7233`. It is the same one the tax agent uses (`temporal server start-dev`). Then:

```bash
cd durable-digest-agent
bal run
```

The Temporal UI (`http://localhost:8233`) shows each run (`digest-…`) and its two activities.

If Temporal stops while the agent runs (a reboot, a closed terminal), the agent exits after about a minute with `Lost the connection to Temporal: exiting` in its log, instead of polling the dead server forever. Every 30 seconds it asks Temporal for an instance that never exists: "not found" means Temporal is up, and any other error, which comes only after the client's own retries, means it is gone. Start Temporal again, then the agent (`./demo_scripts/restart.sh tax` starts Temporal if needed, then `./demo_scripts/restart.sh digest`). The durable tax agent does the same.

## Token Flow page

The agent appends its token events to the demo's shared audit trail, `.demo-logs/token-audit.jsonl` at the repo root, in the same format as the Python services, so the **Token Flow** page shows them. Each consent is one transaction (`consent-…`) and each run another (`run-…`):

- **Consent:** the consent request, the authorization code, the agent's own sign-in (native auth, then its token), the OBO exchange that returns the delegated token and its refresh token, both DPoP-bound, the delegation check, and the refresh token sealed with AES-GCM.
- **Run:** the refresh token unsealed, refreshed with a DPoP proof, the rotated refresh token sealed again, the delegation check, the DPoP-bound call to the transactions API, and the model call.
- **Revocation:** when the customer unsubscribes (`unsubscribe-…`), or when a consent or run is refused.

Tokens are never written, only a 12-character SHA-256 fingerprint. The file path is the optional `tokenAuditLogPath` setting, relative to this folder. It defaults to `../.demo-logs/token-audit.jsonl`; set it to `""` to turn the events off, for example in a container.

## API

All routes are under `/digest-agent`. Management routes accept two kinds of bearer token, and the customer is always the token's `sub`:

- **The customer's own token from the web app**, opaque or JWT. The agent resolves it with the identity provider's `/oauth2/userinfo`, so an expired, revoked or logged-out token is refused at once. A JWT must also have `aud` = `userAppClientId`.
- **Saga's delegated token** (designed, not yet in use): a JWT validated locally against the identity provider's JWKS, with `iss` = `idpIssuer`, `aud` = the digest app, `act.sub` = `sagaAgentId` and the scope `manage_spending_digest`. Since the digest app binds its tokens with DPoP, Saga's tokens will be key-bound, and this API doesn't verify DPoP proofs yet. Until Saga's chat tool adds that, any key-bound token is refused (401), so it can't be replayed as a bearer token. Any other token with an `act` claim, including this agent's own, is refused (403).

A missing or invalid token gets 401.

| Method and path | Purpose |
|---|---|
| `GET /health` | Liveness |
| `GET /subscription` | The caller's subscription: status, time, time zone, last run |
| `POST /subscription` `{runTime, timeZone}` | Ask for the digest or renew consent. Returns the consent URL to open. |
| `PATCH /subscription` `{runTime?, timeZone?, paused?}` | Change the time or pause/resume |
| `DELETE /subscription` | Stop: delete everything and revoke the agent's permission |
| `POST /subscription/run` | Run now and wait for the digest (once a minute at most) |
| `GET /digests` | The caller's last 14 digests |
| `GET /callback` | The identity provider's redirect after consent (public) |
