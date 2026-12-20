import ballerina/http;
import ballerina/jwt;
import ballerina/lang.runtime;
import ballerina/log;
import ballerina/oauth2;
import ballerina/time;
import ballerina/uuid;

// How the model call is authenticated at the LLM gateway (`gatewayAuth`):
// - "apikey": the `boa-tax-agent` application's API key (`gatewayApiKey`), in `x-api-key`.
// - "identity": an access token of the tax agent's own app (`llmIdp*` settings, client
//   credentials), in `Authorization: Bearer`. The gateway's jwt-auth checks it, and its analytics
//   record the call under the app's client ID, with no user: a return is worked on with no
//   citizen token.
//
// The model provider (ballerinax/ai.anthropic) refreshes a token only through its Workload
// Identity Federation flow, which posts `{grant_type: jwt-bearer, assertion}` as JSON and expects
// `{access_token, expires_in}`. A plain bearer token would be fixed for the provider's life. So in
// identity mode the provider's token URL is this agent's own endpoint on the loopback interface,
// which gets the token from the identity provider with client credentials and hands it over. The
// `assertion` is a random value made at start-up and known only to this process.
const string GATEWAY_AUTH_APIKEY = "apikey";
const string GATEWAY_AUTH_IDENTITY = "identity";

// Placeholders: the provider requires them, and the loopback endpoint ignores them.
const string LOOPBACK_FEDERATION_RULE = "boa-loopback";
const string LOOPBACK_ORGANIZATION = "boa-loopback";

// Used when the access token is not a JWT, so its expiry cannot be read. The provider then asks
// again sooner; the client-credentials provider still returns its cached token until it expires.
const int OPAQUE_TOKEN_LIFETIME_SECONDS = 300;

// Seconds before expiry at which the client-credentials provider gets a new token. Larger than the
// model provider's own margin (120 s), so a refresh by the model provider gets a fresh token.
const decimal IDP_CLOCK_SKEW_SECONDS = 180;

final string llmTokenSecret = uuid:createType4AsString();

# The loopback token URL the model provider uses in identity mode.
#
# + return - The URL
isolated function llmTokenUrl() returns string => string `http://127.0.0.1:${llmTokenPort}/token`;

# Starts the loopback token endpoint, in identity mode only. Called from `init()`: a listener
# registered there is started and stopped with the agent.
#
# + return - An error if the endpoint could not be started
function startLlmTokenEndpoint() returns error? {
    if gatewayAuth != GATEWAY_AUTH_IDENTITY {
        return;
    }
    map<string>? optionalParams = llmIdpAudience.trim() == "" ? () : {audience: llmIdpAudience.trim()};
    string[] scopes = from string scope in re `\s+`.split(llmIdpScopes.trim()) where scope != "" select scope;
    oauth2:ClientCredentialsGrantConfig grant = {
        tokenUrl: llmIdpTokenUrl,
        clientId: llmIdpClientId,
        clientSecret: llmIdpClientSecret,
        scopes,
        optionalParams,
        clockSkew: IDP_CLOCK_SKEW_SECONDS
    };
    http:Listener loopback = check new (llmTokenPort, host = "127.0.0.1");
    check loopback.attach(new LlmTokenService(grant.cloneReadOnly()), "/");
    // A listener made in init() is not started by the runtime: start it here, and register it so
    // it is stopped with the agent.
    check loopback.'start();
    runtime:registerListener(loopback);
    log:printInfo("LLM gateway calls carry a token from the tax agent's app", tokenUrl = llmIdpTokenUrl,
            clientId = llmIdpClientId);
}

# The token exchange response the model provider expects.
type LlmTokenResponse record {|
    # The access token for the LLM gateway
    string access_token;
    # Seconds until it expires
    int expires_in;
|};

# A 200 response with the token, as a token endpoint answers.
type LlmTokenOk record {|
    *http:Ok;
    # The token
    LlmTokenResponse body;
|};

isolated service class LlmTokenService {
    *http:Service;

    private final oauth2:ClientCredentialsGrantConfig & readonly grant;
    // Made on the first request: the provider gets a token as it is made, and panics if the
    // identity provider cannot be reached, which must not stop the agent from starting.
    private oauth2:ClientOAuth2Provider? idp = ();

    isolated function init(oauth2:ClientCredentialsGrantConfig & readonly grant) {
        self.grant = grant;
    }

    # Returns this agent's access token to the model provider in this process.
    #
    # + request - The model provider's token exchange request
    # + return - The token; 401 for any other caller (the model provider then stops asking); 503 when
    # the identity provider fails (the model provider asks again after a short pause)
    isolated resource function post token(@http:Payload map<json> request)
            returns LlmTokenOk|http:Unauthorized|http:ServiceUnavailable {
        if request["assertion"] != llmTokenSecret {
            return http:UNAUTHORIZED;
        }
        string|error token = self.agentToken();
        if token is error {
            log:printError("Could not get this agent's token for the LLM gateway", 'error = token);
            return http:SERVICE_UNAVAILABLE;
        }
        LlmTokenOk ok = {body: {access_token: token, expires_in: secondsLeft(token)}};
        return ok;
    }

    isolated function agentToken() returns string|error {
        lock {
            oauth2:ClientOAuth2Provider? idp = self.idp;
            if idp is oauth2:ClientOAuth2Provider {
                return idp.generateToken();
            }
            oauth2:ClientOAuth2Provider|error created = trap new (self.grant);
            if created is error {
                return created;
            }
            self.idp = created;
            // The first token, which the provider got as it was made, comes from its cache.
            return created.generateToken();
        }
    }
}

isolated function secondsLeft(string token) returns int {
    [jwt:Header, jwt:Payload]|error decoded = jwt:decode(token);
    int? exp = decoded is error ? () : decoded[1].exp;
    if exp is () {
        return OPAQUE_TOKEN_LIFETIME_SECONDS;
    }
    return int:max(1, exp - time:utcNow()[0]);
}
