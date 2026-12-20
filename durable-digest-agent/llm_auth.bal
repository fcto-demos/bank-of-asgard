import ballerina/http;
import ballerina/jwt;
import ballerina/log;
import ballerinax/ai.anthropic;

// How the digest's model call is authenticated at the LLM gateway (`gatewayAuth`):
// - "apikey": the gateway application's API key (`gatewayApiKey`). The gateway records the call
//   under the application, with no user.
// - "identity": a token that names the customer and this agent. Each run exchanges its delegated
//   token (sub = the customer, act.sub = this agent) at the identity provider (RFC 8693) for one
//   whose only audience is the LLM gateway (`llmAudience`). The gateway's jwt-auth checks that
//   audience, and its analytics record the customer as the user and this agent as the actor. If
//   the exchange fails, or the narrative is written after a restart, the call carries this
//   agent's own token instead: recorded as the agent alone.
const string GATEWAY_AUTH_APIKEY = "apikey";
const string GATEWAY_AUTH_IDENTITY = "identity";

const string TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const string ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

// The exchanged token, from collectSummary (which holds the delegated token) to writeNarrative
// (which calls the model). In memory only, keyed by digest: never in Temporal's history or the
// database. It lives for one run, and expires with the delegated token it came from.
isolated map<string> llmTokens = {};

isolated function rememberLlmToken(string digestId, string token) {
    lock {
        llmTokens[digestId] = token;
    }
}

isolated function peekLlmToken(string digestId) returns string? {
    lock {
        return llmTokens[digestId];
    }
}

isolated function forgetLlmToken(string digestId) {
    lock {
        _ = llmTokens.removeIfHasKey(digestId);
    }
}

# The claims of an exchanged token this agent checks before using it.
type ExchangedClaims record {
    # The customer
    string sub;
    # The agent acting for the customer
    ActorClaim? act = ();
    # The audience: the LLM gateway
    string|string[]? aud = ();
    # Expiry, in seconds since the epoch
    int? exp = ();
    # The DPoP key binding, when the identity provider kept it
    ConfirmationClaim? cnf = ();
};

# Exchanges the run's delegated token for a token for the LLM gateway, presenting this agent's own
# token as the actor. The identity provider keeps the customer as `sub` and this agent as
# `act.sub`, and narrows `aud` to `llmAudience` (an audience configured on the digest app). No
# scope is asked for: the identity provider only narrows scopes, and the gateway checks the
# audience.
#
# + delegatedToken - The run's delegated access token
# + sub - The customer it acts for
# + transactionId - The run, in the token audit trail
# + return - The exchanged access token, or an error (logged and audited)
isolated function exchangeForLlm(string delegatedToken, string sub, string transactionId) returns string|error {
    string actorToken = check agentToken(transactionId);
    emitTokenEvent({event: "token_exchange_initiated", origin: DIGEST_ACTOR, destination: IDP_ACTOR,
        transactionId, token: delegatedToken, tokenType: OBO_TOKEN, binding: DPOP_BINDING,
        grantType: TOKEN_EXCHANGE_GRANT, sub, act: DIGEST_ACTOR, aud: llmAudience});
    TokenResponse|error exchanged = tokenRequest({
        grant_type: TOKEN_EXCHANGE_GRANT,
        client_id: digestAppClientId,
        subject_token: delegatedToken,
        subject_token_type: ACCESS_TOKEN_TYPE,
        actor_token: actorToken,
        actor_token_type: ACCESS_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        audience: llmAudience
    });
    ExchangedClaims|error claims = exchanged is TokenResponse ? exchangedClaims(exchanged.access_token) : exchanged;
    // The identity provider must have kept the delegation: the same customer, this agent.
    error? kept = claims is ExchangedClaims ? checkExchangedDelegation(claims, sub) : claims;
    if exchanged is error || kept is error {
        string reason = exchanged is error ? oauthErrorOf(exchanged) : (<error>kept).message();
        emitTokenEvent({event: "token_exchange_failed", origin: IDP_ACTOR, destination: DIGEST_ACTOR,
            transactionId, tokenType: OBO_TOKEN, grantType: TOKEN_EXCHANGE_GRANT, success: false, 'error: reason});
        return error(string `Token exchange for the LLM gateway failed: ${reason}`);
    }
    ExchangedClaims checked = check claims;
    string|string[]? aud = checked.aud;
    emitTokenEvent({event: "token_exchanged", origin: IDP_ACTOR, destination: DIGEST_ACTOR, transactionId,
        token: exchanged.access_token, tokenType: EXCHANGED_TOKEN,
        binding: checked.cnf is ConfirmationClaim ? DPOP_BINDING : (), grantType: TOKEN_EXCHANGE_GRANT,
        sub: checked.sub, act: DIGEST_ACTOR, aud: aud is string[] ? string:'join(" ", ...aud) : aud,
        exp: checked.exp});
    return exchanged.access_token;
}

isolated function exchangedClaims(string accessToken) returns ExchangedClaims|error {
    [jwt:Header, jwt:Payload] [_, payload] = check jwt:decode(accessToken);
    return payload.cloneWithType();
}

isolated function checkExchangedDelegation(ExchangedClaims claims, string expectedSub) returns error? {
    ActorClaim? act = claims.act;
    if claims.sub != expectedSub || act is () || act.sub != digestAgentId {
        return error("the exchanged token does not name this customer and this agent");
    }
}

# The credential a run's model call is sent with, and how the call is recorded.
type LlmCredential record {|
    # What the model provider authenticates with
    anthropic:AuthConfig auth;
    # The key or token, fingerprinted in the token audit trail
    string token;
    # One of the token type constants
    string tokenType;
    # Whether the call carries the customer (an exchanged token)
    boolean forCustomer;
|};

# The credential for a digest's model call: the API key, the run's exchanged token, or, when there
# is none, this agent's own token.
#
# + digestId - The digest
# + transactionId - The run, in the token audit trail
# + return - The credential, or an error when none could be obtained
isolated function llmCredential(string digestId, string transactionId) returns LlmCredential|error {
    if gatewayAuth == GATEWAY_AUTH_APIKEY {
        return {auth: gatewayApiKey, token: gatewayApiKey, tokenType: API_KEY, forCustomer: false};
    }
    string? exchanged = peekLlmToken(digestId);
    if exchanged is string {
        return {auth: <http:BearerTokenConfig>{token: exchanged}, token: exchanged, tokenType: EXCHANGED_TOKEN,
            forCustomer: true};
    }
    log:printWarn("No exchanged token for this digest; the model call carries the agent's own token",
            digestId = digestId);
    string own = check agentToken(transactionId);
    return {auth: <http:BearerTokenConfig>{token: own}, token: own, tokenType: AGENT_TOKEN, forCustomer: false};
}
