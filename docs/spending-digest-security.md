# Daily Spending Digest: token flow and security review

Review date: 2026-12-04. Scope: `durable-digest-agent/`, the `/spending/summary` endpoint in `transactions-api/`, and the Daily digest page in `app/`. Saga's management tool is designed but not built yet; its flow is described as designed.

## 1. What the agent must be able to do

Read a customer's spending every day, **without the customer being present**, until they stop it. The design gives the agent a standing permission that the customer delegated to it, and limits that permission in every direction:

- **Who:** this one agent. The token says `act.sub` = the digest agent.
- **What:** one read-only scope that opens one endpoint, which returns category totals only.
- **How long:** each use is a 5-minute token. The standing part is a refresh token that the customer, or an administrator, can revoke at any time.

## 2. Actors and credentials

| Actor | Credential it holds | Format | Lifetime | Where it is kept |
|---|---|---|---|---|
| Customer's browser (web app) | Customer's access token (`aud` = web app) | **Opaque** (JWT also accepted; see F2) | 1 h (IS default) | Browser, managed by `@asgardeo/react` |
| Digest agent | The digest app's client secret (`digestAppClientSecret`); the app is confidential | Client secret | Until rotated | `durable-digest-agent/Config.toml` (gitignored) |
| Digest agent | Its own agent secret (`digestAgentSecret`) | Password-like secret, which **expires under the password policy** | Policy-defined | `durable-digest-agent/Config.toml` (gitignored) |
| Digest agent | Its agent token (`actor_token`), only while redeeming a consent | JWT | Seconds; not stored | Memory |
| Digest agent | One **refresh token per customer** | Opaque (36 characters) | 30 days, rotated on every use | H2 registry, **AES-256-GCM encrypted** with a labelled key, inside a file that is itself encrypted |
| Digest agent | A delegated access token per run (`sub` = customer, `act.sub` = agent, `read_spending_summary`) | JWT | 300 s | Memory of one activity; never in Temporal or the database |
| Digest agent | `tokenEncryptionKey` (+ `tokenEncryptionKeyId`; a previous key only during a rotation) | 32-byte AES key | Until rotated | `Config.toml` |
| Digest agent | DPoP key (`dpopKeyFile`): every token issued to the agent is bound to it (`cnf.jkt`) | P-256 private key | As long as customers' refresh tokens live; replacing it means re-consent | `durable-digest-agent/dpop-key.pem` (gitignored, owner-only) |
| Digest agent | `databaseFileKey` | H2 file key (`CIPHER=AES`) | Until the registry is recreated | `Config.toml` |
| Saga (planned) | Delegated management token (`sub` = customer, `act.sub` = Saga, `aud` = digest app, `manage_spending_digest`) | JWT | Short (300 s on the digest app) | Saga's in-memory token cache |
| Temporal | Nothing secret: only `subscriptionKey` (random per subscription; only the registry links it to a customer) and digest IDs | — | — | Temporal history |

## 3. Token flows

### 3.1 Setting up from the web app (one-time consent)

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer (browser)
    participant D as Digest agent :8015
    participant IS as Identity server
    participant DB as Registry (H2)

    C->>D: POST /subscription {runTime, timeZone}<br/>Bearer: customer's app token
    D->>IS: GET /oauth2/userinfo (Bearer: customer's token)
    IS-->>D: sub (only for an active token)
    D->>DB: Upsert subscription (pending_consent)<br/>+ pending consent {state, PKCE verifier}
    D-->>C: authorizeUrl
    C->>IS: Popup: /oauth2/authorize (client = digest app,<br/>requested_actor = digest agent,<br/>scope = openid read_spending_summary offline_access,<br/>PKCE, prompt = consent)
    IS-->>C: Sign-in (if needed) + consent screen
    IS->>D: Redirect /callback?code&state
    D->>DB: Take pending consent by state (single use, 10 min)
    D->>IS: Native auth with agent ID and secret → agent token
    D->>IS: /oauth2/token: code + verifier + actor_token<br/>+ client secret + DPoP proof (agent's key)
    IS-->>D: Access token (sub = customer, act = agent) + refresh token
    D->>D: Check sub = customer who started, act = digest agent,<br/>scope includes read_spending_summary
    D->>DB: Store refresh token (AES-GCM), status active
    D-->>C: Page: postMessage(result) to the app's origin only, then close
```

If any check in step 13 fails, the refresh token that was just issued is revoked at once and nothing is stored.

### 3.2 Each daily run (no customer present)

```mermaid
sequenceDiagram
    autonumber
    participant T as Ticker (every 60 s)
    participant W as Temporal workflow
    participant A as Activity collectSummary
    participant IS as Identity server
    participant API as Transactions API
    participant M as LLM (via AI gateway)

    T->>T: Customer's local time ≥ runTime and not run today?
    T->>W: runWithId("digest-<key>-<date>", {subscriptionKey})
    W->>A: collectSummary(subscriptionKey)
    A->>A: Decrypt refresh token
    A->>IS: /oauth2/token grant_type=refresh_token<br/>+ client secret + DPoP proof (same key)
    IS-->>A: New access token (300 s) + rotated refresh token
    A->>A: Store rotated refresh token (encrypted)<br/>Check sub / act / scope again
    A->>API: GET /spending/summary?days=7<br/>Authorization: DPoP token + DPoP proof (method, URL, token hash)
    API->>API: Proof signed by the key in cnf.jkt, fresh, single-use;<br/>scope read_spending_summary,<br/>act.sub = DIGEST_AGENT_ID, aud ∋ DIGEST_AGENT_APP_ID
    API-->>A: Category totals only
    A-->>W: digestId (the token never leaves the activity)
    W->>M: writeNarrative(digestId): totals only, no tools
    M-->>W: Summary text (checked for echoed instructions)
```

If the identity server answers `invalid_grant` (revoked or expired), the activity first checks whether another run rotated the token in the meantime. If not, it marks the subscription `needs_reconsent` and drops the stored token. The customer sees **Access expired** and a **Give access** button.

### 3.3 Managing from the chat (Saga, as designed)

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer (chat)
    participant S as Saga
    participant IS as Identity server
    participant D as Digest agent

    S->>IS: OBO through the digest app (requested_actor = Saga,<br/>scope = manage_spending_digest)
    IS-->>C: Consent popup in the chat
    IS-->>S: Token: sub = customer, act = Saga, aud = digest app
    S->>D: POST /subscription (or GET / PATCH / DELETE / run)
    D->>D: Validate locally (JWKS, aud = digest app),<br/>then act.sub = Saga and scope manage_spending_digest
    D-->>S: authorizeUrl (for subscribe)
    S-->>C: Second consent: for the DIGEST agent (flow 3.1, step 5 onwards)
```

Saga can manage the subscription but never receives the standing permission. That goes only to the digest agent, through the customer's second consent.

### 3.4 Stopping

`DELETE /subscription` deletes the subscription, its digests and any pending consent. It then revokes the refresh token at `/oauth2/revoke`. A later refresh fails with `invalid_grant` (verified). An administrator revoking the token in the identity server console has the same effect at the next run.

## 4. Verified behaviour (WSO2 IS, 2026-12-04)

- **Refresh token issued:** the actor-bound code grant (`requested_actor` + `actor_token`) returns a refresh token when `offline_access` is requested.
- **Delegation survives refresh:** the refreshed token keeps `sub`, `act.sub` and the scope, with or without `actor_token` on the refresh call.
- **Rotation:** the refresh token rotates on each use.
- **Revocation:** after `/oauth2/revoke`, the next refresh fails with `invalid_grant`.
- **DPoP (2026-12-05):** with the digest app's token binding set to DPoP, the consent exchange returns `token_type: DPoP` with `cnf.jkt` = the agent's key thumbprint. `sub`, `act` and scope are unchanged. The **refresh token is bound too**: a refresh without a proof (`DPoP proof is required`) or with another key (`Invalid DPoP Proof`) is refused, and the refreshed token keeps the same `cnf.jkt`. Revoking a DPoP-bound refresh token at `/oauth2/revoke` (client-authenticated) needs no proof.
- **Replay:** reusing a refresh token that has already been rotated fails with `invalid_grant`, but the newer token in the chain stays valid (no family revocation).
- **Audience:** `aud` is the client ID of the app the token was requested through, not the API resource. Hence the `aud` = digest app checks.
- **Scope depends on role audience:** the scope only appears in the token when the customer's role has the same audience as the app.
- **Agent secrets expire:** agents are user-type identities, and their secret follows the password policy, including expiry.

## 5. Findings

| ID | Severity | Finding | Recommendation | Status |
|---|---|---|---|---|
| F1 | **High** | **The digest app is a public client, so a refresh token can be redeemed by anyone who holds it.** Token, refresh and revoke requests carry only `client_id`. A leaked refresh token (database copy plus key, backups, logs) can mint delegated tokens for that customer for up to 30 days, or longer if rotation keeps extending it. | Make the digest app **confidential** and authenticate every token, refresh and revoke request: a client secret (`digestAppClientSecret`) or, better, `private_key_jwt`. A stolen refresh token is then useless without the client credential. | **Done** (verified 2026-12-04): the digest app is confidential; client secret sent as HTTP Basic on token, refresh and revoke, and in the form on the native-auth authorize request; PKCE kept. `private_key_jwt` later. |
| F2 | **Medium** | **Customer tokens were validated locally as JWTs.** This forced the web app's access token to be a JWT, which exposes its claims in the browser. A token revoked or logged out also kept working against the digest agent until it expired (1 h by default). | **Done:** the digest agent resolves customer tokens with `GET /oauth2/userinfo`, as the Node server does, so the web app is back on opaque tokens and revocation and logout apply at once. A JWT is still accepted; its `aud` must then be the web app. A JWT with an `act` claim is never resolved this way: it must be Saga's management token, validated locally, which also refuses the digest agent's own delegated tokens. **Residual:** for an opaque token, userinfo doesn't reveal which app it was issued to, so an opaque token of the same customer from another application in the organization that has `openid` would be accepted. Closing that needs **introspection** (RFC 7662: `client_id`, `active`), which needs a client allowed to introspect: do it with F1. | Done (residual open) |
| F3 | Low–Medium | **No issuer pinned.** The digest agent's validator for Saga's tokens (`sagaTokenValidator`) doesn't check `iss`. The tax agent doesn't either, and transactions-api checks it only when `JWT_ISSUER` is set. A token signed with any key the JWKS publishes is accepted, whatever its issuer (for example another tenant sharing keys). | Add an `issuer` setting and check it in every JWT validator. Make `JWT_ISSUER` mandatory in transactions-api. | **Done:** the digest agent checks `iss` = `idpIssuer` on Saga's tokens, and transactions-api requires `JWT_ISSUER` (it refuses to start without it). The tax agent still doesn't pin the issuer (outside this feature). |
| F4 | Low | **The key for encrypting refresh tokens can't be rotated.** All refresh tokens use one key from `Config.toml`. Changing it makes every stored token unreadable, so every customer would have to consent again. | Store a key ID with each ciphertext and support two keys during rotation. In production, load the key from a secret store (OpenBao is already used for the Helm deployment). | **Done:** each sealed token carries its key's label (`tokenEncryptionKeyId`). A previous key can be configured during a rotation, and startup re-encrypts every stored token with the current key, dropping (and asking to re-consent for) any it can't read. For deployments, keys come from the secret store as `BAL_CONFIG_VAR_*`. |
| F5 | Low | **Plain secrets in `Config.toml`:** the agent secret, gateway key and encryption key. The file is gitignored, the same pattern as the tax agent. | Acceptable for the local demo. For Helm or VM deployments, inject them from the secret store as environment variables (`BAL_CONFIG_VAR_*`). | Accepted (demo) |
| F6 | Low | **Unsalted hash in Temporal.** `subscriptionKey` = SHA-256(`sub`), truncated. Someone with Temporal access and a list of customer IDs could link runs to customers. | Use an HMAC with a server-side key, or a random key stored in the registry. | **Done:** `subscriptionKey` is random per subscription, stored only in the registry. |
| F7 | Low | **The registry file is not encrypted.** The H2 file holds digests (spending totals by category) in clear. Only refresh tokens are encrypted. | Restrict file permissions on `data/`. On Kubernetes, use an encrypted volume. | **Done:** the whole H2 file is encrypted (`CIPHER=AES`, `databaseFileKey`), and the start scripts make `data/` owner-only (700/600). On Kubernetes, still use an encrypted volume. |
| F8 | Low | **No refresh-token family revocation** (verified 2026-12-05). IS refuses a replayed, already-rotated refresh token (`invalid_grant`), but it doesn't revoke the newer token from the same chain. Someone who stole a refresh token and used it before the agent's next run would take over the chain. The agent's next refresh would then fail, the subscription would move to `needs_reconsent`, and the attacker's chain would keep working until it expired or was revoked. | **Mitigated by F1 and F11:** a stolen refresh token is useless without the digest app's client secret **and** the agent's DPoP key. Keep the refresh token's lifetime short (24 h in the demo). If an unexpected `invalid_grant` is ever suspicious, revoke the customer's consent for the digest app at the identity server, which ends every token in the chain. | Verified; residual accepted |
| F9 | Info | **Run now's rate limit is per process:** one call per minute per customer, kept in memory. Several replicas would each allow one. | Fine for one instance. Move it into the registry if the agent ever scales out. | Accepted |
| F10 | Info (pre-existing) | **transactions-api doesn't check `aud` on its other endpoints** (`verify_aud: False`). Only `/spending/summary` checks the audience (and `act`). | Track it in the existing hardening work (`docs/refactor-plan.md`). It is not introduced by this feature. | Pre-existing |
| F11 | Medium | **Access tokens were plain bearer tokens.** Each run's 5-minute access token could be replayed by anyone who saw it (a log, a proxy, a compromised transactions-api). | **Done (2026-12-05):** DPoP (RFC 9449). The digest app binds tokens to the agent's P-256 key (`cnf.jkt`). The agent signs a proof on every token request and every API call. transactions-api's `/spending/summary` accepts only `Authorization: DPoP` with a proof whose key matches `cnf.jkt`, for that method and URL (`htm`, `htu`), that token (`ath`), recent (`iat` ±60 s) and single-use (`jti`). Every endpoint refuses a DPoP-bound token sent as a bearer token. Changing or losing the key ends each subscription's access at its next run (`invalid_dpop_proof` → `needs_reconsent`), as does a refreshed token that isn't bound to the key. **Saga's management tokens** also come through the digest app, so they are DPoP-bound. The digest agent's management API refuses any key-bound token presented as a bearer token (401) until it verifies DPoP proofs, which comes with Saga's chat tool. transactions-api answers every 401 on `/spending/summary` with a `WWW-Authenticate: DPoP` challenge. Behind a proxy, `DPOP_PUBLIC_BASE_URL` gives it the public URL that proofs name. | Done |

## 6. What already holds

- **Least privilege:** the standing permission opens one endpoint that returns totals only, and only for this agent (`act` + `aud`). The scope is useless to any other agent or app, including Saga.
- **Fails closed:** without `DIGEST_AGENT_ID` and `DIGEST_AGENT_APP_ID`, `/spending/summary` returns 503.
- **Consent can't be hijacked:**
  - the `state` is single-use and expires after 10 minutes;
  - PKCE protects the code;
  - the token's `sub` must be the customer who started the consent: a link someone else started is rejected, and its token revoked;
  - `prompt=consent` always shows the screen.
- **No tokens or figures in Temporal:** inputs and results are opaque keys. The token is obtained, used and rotated inside one activity.
- **No double runs:**
  - a database claim plus a date-keyed workflow ID give at most one scheduled run per customer per day;
  - the rotation check avoids marking `needs_reconsent` because of a race between two runs.
- **The model is contained:** it receives totals only, has no tools and sees no token. Its output is stored as text, rendered escaped, and rejected if it echoes its instructions.
- **The browser boundary holds:**
  - CORS allows only the app's origin;
  - the consent page reflects nothing from the URL and posts only to the app's origin;
  - the page accepts messages only from the agent's origin.
- **Owner-only API:** the customer is always the `sub` the identity server vouches for (userinfo for the customer, a validated JWT for Saga); no request body names a customer.
- **Revocation works:** Stop revokes at the identity server; an `invalid_grant` pauses the subscription and asks for consent again.

## 7. Token formats and binding, decided

| Application in IS | Access token type | Token binding | Why |
|---|---|---|---|
| Web app (`APP_CLIENT_ID`) | **Opaque**, resolved with the identity server (userinfo) | **SSO session** | Nothing readable in the browser. The token ends with the customer's login session: logout or session expiry revokes it, and the Node server and the digest agent refuse it at once, because they ask the identity server on every call (F2). |
| Digest app (`digestAppClientId`) | **JWT** | **DPoP** | The agent works when the customer is not signed in, so session binding would end its access at the first logout. DPoP binds the access token and the refresh token to a key only the agent holds (F11). The app is also confidential (F1). |
| Saga and the other agent apps (`AGENT_APP_ID`, savings, tax, MCP) | **JWT**, validated locally (signature, `aud`, `act`, scope, `iss`) | None | Never in the browser, 300 s lifetime, audience- and actor-bound. Must be a JWT: IS parses the agent token passed as `actor_token` in the OBO exchange, and an opaque one fails with `invalid_grant: Error while parsing the JWT`. |

| Credential | Format | Why |
|---|---|---|
| Standing permission (refresh token) | **Opaque**, encrypted at rest, bound to the confidential client **and** to the agent's DPoP key | Can't be used without the client secret (F1) and the key (F11); revocable. |

## 8. Proposed order of work

1. ~~**F2:** userinfo validation for customer tokens in the digest agent, then switch the web app back to opaque.~~ Done; introspection to close the residual comes with F1.
2. ~~**F1:** make the digest app confidential and add `digestAppClientSecret`, sent on the token, refresh and revoke requests.~~ Done.
3. ~~**F3:** pin the issuer in the digest agent (and transactions-api's `JWT_ISSUER`).~~ Done.
4. ~~**F8:** test refresh-token replay.~~ Done: replay refused, no family revocation; mitigated by F1.
5. ~~F4, F6 and F7.~~ Done.
