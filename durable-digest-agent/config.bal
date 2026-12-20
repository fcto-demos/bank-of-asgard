import ballerina/lang.array;

// --- Identity provider ---

# The identity provider, without a trailing slash. Its keys are read from `<idpBaseUrl>/oauth2/jwks`.
# Same value as `IDP_BASE_URL` in `transactions-agent/.env`.
configurable string idpBaseUrl = ?;

# The identity provider's issuer: the exact `iss` of its tokens, e.g.
# `https://idp.example.com/oauth2/token`. Saga's tokens must carry it. Same value as `JWT_ISSUER`
# in `transactions-api/.env`.
configurable string idpIssuer = ?;

# The client ID of the Spending Digest agent's OAuth app. It is the `aud` of every token issued
# through that app: the digest agent's own delegated tokens, and Saga's tokens for managing a
# subscription. Same value as `DIGEST_AGENT_APP_ID` in `transactions-api/.env`.
configurable string digestAppClientId = ?;

# The digest app's client secret: the app is confidential. Sent (HTTP Basic) on every token,
# refresh and revoke request, so a stored refresh token is useless without it.
configurable string digestAppClientSecret = ?;

# The Spending Digest agent's identity (an IS agent): the `act.sub` of the delegated tokens the
# daily run uses. Same value as `DIGEST_AGENT_ID` in `transactions-api/.env`.
configurable string digestAgentId = ?;

# The Spending Digest agent's secret, presented with `digestAgentId` to the native auth API.
configurable string digestAgentSecret = ?;

# Where the identity provider sends the customer back after the one-time consent: this service's
# `/digest-agent/callback`. Must be registered on the digest app.
configurable string consentRedirectUri = ?;

# The client ID of the bank's web app. A customer's own token from the app carries it as `aud`.
configurable string userAppClientId = ?;

# The Saga (transactions agent) identity: the `act.sub` of the delegated tokens Saga uses to
# manage a customer's subscription. Same value as `TRANSACTIONS_AGENT_ID` in `transactions-agent/.env`.
configurable string sagaAgentId = ?;

# The scope Saga's delegated token must carry to manage a subscription, for example
# `manage_spending_digest`. Must not be empty.
configurable string manageScope = ?;

# The scope the daily run asks for and the transactions API requires, for example
# `read_spending_summary`.
configurable string summaryScope = ?;

// --- Bank APIs and the model ---

# The transactions API, without a trailing slash, for example `http://localhost:8010`.
configurable string transactionsApiUrl = ?;

# The LLM gateway proxy that fronts Anthropic, without a trailing slash. Same as the tax agent's.
configurable string gatewayBaseUrl = ?;

# How the model call is authenticated at the gateway (llm_auth.bal): "apikey" sends
# `gatewayApiKey`; "identity" sends a token naming the customer and this agent, exchanged from the
# run's delegated token for `llmAudience` (this agent's own token if the exchange fails).
configurable string gatewayAuth = GATEWAY_AUTH_APIKEY;

# The API key the gateway issued for that proxy. Required when `gatewayAuth` is "apikey".
configurable string gatewayApiKey = "";

# The audience the LLM gateway's jwt-auth requires, for example `llm_gateway`. It must be one of
# the digest app's audiences in the identity provider. Used when `gatewayAuth` is "identity".
configurable string llmAudience = "llm_gateway";

# The Anthropic model name: the `model` from the repo's `llm_config.yaml`.
configurable string llmModel = ?;

// --- This service ---

# The web app's origin, for example `http://localhost:5173`: the only origin allowed by CORS and
# the only window the consent page reports back to.
configurable string appOrigin = ?;

# The H2 database file, without the `.mv.db` suffix, for example `./data/digest`.
configurable string databasePath = ?;

# The key H2 encrypts the whole database file with (`CIPHER=AES`): subscriptions, digests and
# pending consents are unreadable without it. At least 16 characters, with no spaces, for example
# from `openssl rand -hex 32`. Separate from the token keys: rotating those leaves the file as is.
# Changing it makes the existing file unreadable (delete `data/`; customers consent again).
configurable string databaseFileKey = ?;

# The AES-256 key that encrypts stored refresh tokens, base64-encoded (32 bytes), for example from
# `openssl rand -base64 32`. Keep it out of Temporal and out of the database.
configurable string tokenEncryptionKey = ?;

# A short label for `tokenEncryptionKey`, stored with every token it encrypts. Change it whenever
# the key changes.
configurable string tokenEncryptionKeyId = "1";

# During a key rotation only: the previous key and its label. Tokens it encrypted are still read,
# and re-encrypted with the current key at startup. Remove both once the log reports that no
# token is left under the previous key.
configurable string previousTokenEncryptionKey = "";
configurable string previousTokenEncryptionKeyId = "";

# How many days a digest covers. 7 for the product; kept configurable for demos.
configurable int digestDays = ?;

final byte[] & readonly encryptionKey = check decodeEncryptionKey(tokenEncryptionKey, "tokenEncryptionKey");

final byte[] & readonly previousEncryptionKey = previousTokenEncryptionKey == "" ? [] :
    check decodeEncryptionKey(previousTokenEncryptionKey, "previousTokenEncryptionKey");

isolated function decodeEncryptionKey(string encoded, string name) returns byte[] & readonly|error {
    byte[] keyBytes = check array:fromBase64(encoded);
    if keyBytes.length() != 32 {
        return error(string `${name} must be 32 bytes, base64-encoded (openssl rand -base64 32)`);
    }
    return keyBytes.cloneReadOnly();
}

function init() returns error? {
    if manageScope.trim() == "" || summaryScope.trim() == "" {
        return error("manageScope and summaryScope must be set");
    }
    if gatewayAuth != GATEWAY_AUTH_APIKEY && gatewayAuth != GATEWAY_AUTH_IDENTITY {
        return error("gatewayAuth must be \"apikey\" or \"identity\"");
    }
    if gatewayAuth == GATEWAY_AUTH_APIKEY && gatewayApiKey.trim() == "" {
        return error("gatewayApiKey must be set when gatewayAuth is \"apikey\"");
    }
    if gatewayAuth == GATEWAY_AUTH_IDENTITY && llmAudience.trim() == "" {
        return error("llmAudience must be set when gatewayAuth is \"identity\"");
    }
    if digestDays < 1 || digestDays > 31 {
        return error("digestDays must be between 1 and 31");
    }
    if databaseFileKey.length() < 16 || databaseFileKey.includes(" ") {
        return error("databaseFileKey must be at least 16 characters, with no spaces (openssl rand -hex 32)");
    }
    if !re `[A-Za-z0-9_-]{1,16}`.isFullMatch(tokenEncryptionKeyId) {
        return error("tokenEncryptionKeyId must be 1-16 letters, digits, '-' or '_'");
    }
    if (previousTokenEncryptionKey == "") != (previousTokenEncryptionKeyId == "")
            || (previousTokenEncryptionKeyId != "" && previousTokenEncryptionKeyId == tokenEncryptionKeyId) {
        return error("previousTokenEncryptionKey and previousTokenEncryptionKeyId go together, with a label different from tokenEncryptionKeyId");
    }
    check createTables();
    check resealStoredTokens();
    check startTicker();
    startTemporalWatchdog();
}
