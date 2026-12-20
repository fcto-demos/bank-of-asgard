# The LLM gateway proxy that fronts Anthropic, without a trailing slash, for example
configurable string gatewayBaseUrl = ?;

# How the model call is authenticated at the gateway (llm_token.bal): "apikey" sends
# `gatewayApiKey`; "identity" sends this agent's own access token, from the `llmIdp*` settings.
configurable string gatewayAuth = GATEWAY_AUTH_APIKEY;

# The API key the gateway issued to the `boa-tax-agent` application for that proxy.
# Same value as `GATEWAY_API_KEY` in `tax-agent/.env`. Required when `gatewayAuth` is "apikey".
configurable string gatewayApiKey = "";

// The tax agent's app at an identity provider (the bank's for now, Agent Manager's later): a
// confidential app with the client credentials grant and the LLM gateway's audience. An agent
// identity has no audience; the app does. Used when `gatewayAuth` is "identity".
// Plain strings, so Agent Manager can set each as a `BAL_CONFIG_VAR_<NAME>` environment variable.

# The identity provider's token endpoint.
configurable string llmIdpTokenUrl = "";

# The client ID of the tax agent's app.
configurable string llmIdpClientId = "";

# The app's client secret.
configurable string llmIdpClientSecret = "";

# Scopes to ask for, separated by spaces, if the gateway requires any.
configurable string llmIdpScopes = "";

# The audience to ask for, for example `llm_gateway`, for an identity provider that takes an
# `audience` parameter. Leave empty when the client's configured audience is used instead.
configurable string llmIdpAudience = "";

# The loopback port where the model provider gets this agent's token in identity mode. Only
# 127.0.0.1 listens on it.
configurable int llmTokenPort = 18014;

# The Anthropic model name: the `model` from the repo's `llm_config.yaml` (currently `claude-haiku-4-5`).
configurable string llmModel = ?;

# The identity provider that issues the Coordinator's agent token, without a trailing slash.
# Its keys are read from `<idpBaseUrl>/oauth2/jwks`. Same value as `IDP_BASE_URL` in `tax-agent/.env`.
configurable string idpBaseUrl = ?;

# The audience the Coordinator's token must carry: this agent's client ID.
# Same value as `EXPECTED_AUDIENCE` in `tax-agent/.env` and `TAX_AGENT_CLIENT_ID` in `transactions-agent/.env`.
configurable string expectedAudience = ?;

# The scope the bank Coordinator's agent token must carry to start and follow returns, for example
# `coordinate_tax_returns`. Grant it only to the Coordinator's agent identity. Must not be empty:
# without it, any token issued for this agent's client could start and read returns.
configurable string coordinatorScope = ?;

# The scope an officer's token must carry to review evidence for provisional reliefs, for example
# `review_tax_claims`. Only the tax-officer role should hold it. Must not be empty: it is what tells
# an officer from a citizen.
configurable string officerScope = ?;

# How long an officer has to review the evidence for a provisional relief, in minutes. When it
# passes, the review ends unanswered and the agent withdraws the relief. Days in real life; a few
# minutes in a demo.
configurable int reviewDeadlineMinutes = ?;

# The scope the citizen's own token must carry to sign a filing, for example
# `file_tax_return`. Same value as `TAX_FILING_SCOPE` in `transactions-agent/.env`. An empty string
# skips the scope check; the token must still belong to the citizen the return was started for.
configurable string citizenScope = ?;

function init() returns error? {
    if coordinatorScope.trim() == "" {
        return error("coordinatorScope must be set: it is what limits starting and reading returns to the Coordinator");
    }
    if officerScope.trim() == "" {
        return error("officerScope must be set: it is the only thing that tells a tax officer from a citizen");
    }
    if reviewDeadlineMinutes < 1 {
        return error("reviewDeadlineMinutes must be at least 1");
    }
    check validateGatewayAuth();
    check startLlmTokenEndpoint();
    startTemporalWatchdog();
}

function validateGatewayAuth() returns error? {
    if gatewayAuth == GATEWAY_AUTH_APIKEY {
        if gatewayApiKey.trim() == "" {
            return error("gatewayApiKey must be set when gatewayAuth is \"apikey\"");
        }
        return;
    }
    if gatewayAuth != GATEWAY_AUTH_IDENTITY {
        return error("gatewayAuth must be \"apikey\" or \"identity\"");
    }
    if llmIdpTokenUrl.trim() == "" || llmIdpClientId.trim() == "" || llmIdpClientSecret.trim() == "" {
        return error("llmIdpTokenUrl, llmIdpClientId and llmIdpClientSecret must be set when gatewayAuth is \"identity\"");
    }
    if llmTokenPort < 1 || llmTokenPort > 65535 {
        return error("llmTokenPort must be a port number");
    }
}
