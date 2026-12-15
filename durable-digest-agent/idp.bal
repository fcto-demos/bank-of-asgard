import ballerina/crypto;
import ballerina/http;
import ballerina/jwt;
import ballerina/lang.array;
import ballerina/mime;
import ballerina/url;
import ballerina/uuid;

// Calls to the identity provider. There is no Ballerina version of the asgardeo-ai SDK, so the
// three flows the Python agents get from it are written out here, as the SDK performs them:
//
// - the agent's own token: Native Auth (the agent ID and secret presented to the username and
//   password authenticator), then the authorization code it yields, redeemed with PKCE;
// - the customer's one-time consent: an authorization code request naming this agent as
//   `requested_actor`, redeemed with the agent's token as `actor_token`. The result is a
//   delegated token (`sub` = customer, `act.sub` = this agent) and, because the scope includes
//   `offline_access`, a refresh token;
// - each daily run: the refresh token exchanged for a fresh delegated token. Verified on IS:
//   the refreshed token keeps `act`, the refresh token rotates, and once revoked the next refresh
//   fails with `invalid_grant`.
//
// The digest app is confidential (see `clientAuthorization`): a refresh token alone, without the
// client secret, cannot mint a token.

const string OFFLINE_ACCESS = "offline_access";

final http:Client idpClient = check new (idpBaseUrl, timeout = 15);

// The digest app is a confidential client: it authenticates with HTTP Basic (client_secret_basic)
// on every token, refresh and revoke request. PKCE still protects the authorization codes.
final string & readonly clientAuthorization = string `Basic ${
    array:toBase64(string `${check url:encode(digestAppClientId, "UTF-8")}:${check url:encode(digestAppClientSecret, "UTF-8")}`.toBytes())}`;

# The refresh token no longer works: the customer or an administrator revoked it, or it expired.
# The subscription then needs the customer's consent again.
type ConsentRevokedError distinct error;

// A PKCE verifier and its S256 challenge.
type PkcePair record {|
    string verifier;
    string challenge;
|};

isolated function newPkcePair() returns PkcePair {
    // Two type-4 UUIDs (java.util.UUID, backed by SecureRandom): 64 characters from the
    // unreserved set, within PKCE's 43-128.
    string verifier = uuid:createType4AsString().concat(uuid:createType4AsString());
    verifier = re `-`.replaceAll(verifier, "");
    byte[] digest = crypto:hashSha256(verifier.toBytes());
    return {verifier, challenge: base64Url(digest)};
}

isolated function base64Url(byte[] input) returns string {
    string encoded = array:toBase64(input);
    encoded = re `\+`.replaceAll(encoded, "-");
    encoded = re `/`.replaceAll(encoded, "_");
    return re `=+$`.replaceAll(encoded, "");
}

# Builds the URL that asks the customer to let this agent read their spending summary, now and
# every day after (`offline_access`).
#
# + state - The single-use state that ties the answer to this request
# + codeChallenge - The PKCE challenge
# + return - The authorization URL, or an error
isolated function consentUrl(string state, string codeChallenge) returns string|error {
    string scope = string `openid ${summaryScope} ${OFFLINE_ACCESS}`;
    [string, string][] parameters = [
        ["client_id", digestAppClientId],
        ["redirect_uri", consentRedirectUri],
        ["response_type", "code"],
        ["scope", scope],
        ["state", state],
        ["code_challenge", codeChallenge],
        ["code_challenge_method", "S256"],
        ["requested_actor", digestAgentId],
        // Always show the consent screen: this is a standing permission, so the customer
        // should see what they are granting even if they consented before.
        ["prompt", "consent"]
    ];
    string[] encoded = [];
    foreach [string, string] [name, value] in parameters {
        string encodedValue = check url:encode(value, "UTF-8");
        encoded.push(string `${name}=${encodedValue}`);
    }
    return string `${idpBaseUrl}/oauth2/authorize?${string:'join("&", ...encoded)}`;
}

# Signs the agent in with its own credentials and returns its access token: the `actor_token`
# that turns the customer's authorization code into a token delegated to this agent.
#
# + transactionId - The consent the token is for, in the token audit trail
# + return - The agent's access token, or an error
isolated function agentToken(string transactionId) returns string|error {
    PkcePair pkce = newPkcePair();
    emitTokenEvent({event: "agent_native_auth_initiated", origin: DIGEST_ACTOR, destination: IDP_ACTOR,
        transactionId, sub: DIGEST_ACTOR});
    // App-native authentication on a confidential app must authenticate the client here too. As
    // the asgardeo SDK does, the secret goes in the form: this endpoint reads it there.
    map<string> initiation = {
        client_id: digestAppClientId,
        client_secret: digestAppClientSecret,
        response_type: "code",
        redirect_uri: consentRedirectUri,
        scope: "openid internal_login",
        response_mode: "direct",
        code_challenge: pkce.challenge,
        code_challenge_method: "S256"
    };
    NativeAuthResponse started = check idpClient->post("/oauth2/authorize", initiation,
            mediaType = mime:APPLICATION_FORM_URLENCODED);
    NativeAuthResponse finished = started;
    if started.flowStatus != "SUCCESS_COMPLETED" {
        string flowId = check started.flowId.ensureType();
        NativeAuthNextStep? nextStep = started.nextStep;
        if nextStep is () {
            return error("Agent sign-in: the identity provider offered no next step");
        }
        string? authenticatorId = ();
        foreach NativeAuthenticator authenticator in nextStep.authenticators {
            if authenticator.authenticator == "Username & Password" {
                authenticatorId = authenticator.authenticatorId;
            }
        }
        if authenticatorId is () {
            return error("Agent sign-in: no username and password authenticator offered");
        }
        AgentAuthStep step = {
            flowId,
            selectedAuthenticator: {
                authenticatorId,
                params: {username: digestAgentId, password: digestAgentSecret}
            }
        };
        finished = check idpClient->post("/oauth2/authn", step);
    }
    if finished.flowStatus != "SUCCESS_COMPLETED" {
        emitTokenEvent({event: "agent_native_auth_failed", origin: IDP_ACTOR, destination: DIGEST_ACTOR,
            transactionId, sub: DIGEST_ACTOR, success: false, 'error: finished.flowStatus ?: "no status"});
        // Agents are user-type identities on IS: their secret follows the password policy and
        // can expire, which is the usual cause here.
        return error(string `Agent sign-in failed (${finished.flowStatus ?: "no status"}): check digestAgentId and digestAgentSecret. The agent's secret follows the password policy and may have expired`);
    }
    NativeAuthData? authData = finished.authData;
    string? code = authData is NativeAuthData ? authData.code : ();
    if code is () {
        return error("Agent sign-in: no authorization code returned");
    }
    emitTokenEvent({event: "agent_native_auth_completed", origin: IDP_ACTOR, destination: DIGEST_ACTOR,
        transactionId, sub: DIGEST_ACTOR});
    emitTokenEvent({event: "agent_token_fetch", origin: DIGEST_ACTOR, destination: IDP_ACTOR, transactionId,
        tokenType: AGENT_TOKEN, grantType: "authorization_code", sub: DIGEST_ACTOR});
    TokenResponse token = check tokenRequest({
        grant_type: "authorization_code",
        client_id: digestAppClientId,
        code,
        redirect_uri: consentRedirectUri,
        code_verifier: pkce.verifier
    });
    emitTokenEvent({event: "token_issued", origin: IDP_ACTOR, destination: DIGEST_ACTOR, transactionId,
        token: token.access_token, tokenType: AGENT_TOKEN, binding: DPOP_BINDING, sub: DIGEST_ACTOR});
    return token.access_token;
}

type AgentAuthStep record {|
    string flowId;
    record {|
        string authenticatorId;
        record {|string username; string password;|} params;
    |} selectedAuthenticator;
|};

# Redeems the customer's authorization code for a token delegated to this agent, and its
# refresh token.
#
# + code - The authorization code from the consent callback
# + codeVerifier - The PKCE verifier the consent was started with
# + transactionId - The consent, in the token audit trail
# + return - The token response, or an error
isolated function redeemConsent(string code, string codeVerifier, string transactionId) returns TokenResponse|error {
    string actorToken = check agentToken(transactionId);
    emitTokenEvent({event: "obo_initiated", origin: DIGEST_ACTOR, destination: IDP_ACTOR, transactionId,
        token: actorToken, tokenType: OBO_TOKEN, grantType: "authorization_code",
        scopes: ["openid", summaryScope, OFFLINE_ACCESS], act: DIGEST_ACTOR});
    TokenResponse|error response = tokenRequest({
        grant_type: "authorization_code",
        client_id: digestAppClientId,
        code,
        redirect_uri: consentRedirectUri,
        code_verifier: codeVerifier,
        actor_token: actorToken
    });
    if response is error {
        emitTokenEvent({event: "obo_exchanged", origin: IDP_ACTOR, destination: DIGEST_ACTOR, transactionId,
            tokenType: OBO_TOKEN, success: false, 'error: oauthErrorOf(response)});
        return response;
    }
    emitDelegatedTokenIssued("obo_exchanged", transactionId, response.access_token);
    emitRefreshTokenIssued("refresh_token_issued", transactionId, response.refresh_token);
    return response;
}

isolated function emitRefreshTokenIssued(string event, string transactionId, string? refreshToken) {
    if refreshToken is string {
        emitTokenEvent({event, origin: IDP_ACTOR, destination: DIGEST_ACTOR, transactionId, token: refreshToken,
            tokenType: REFRESH_TOKEN, binding: DPOP_BINDING, scopes: [OFFLINE_ACCESS]});
    }
}

// What the audit trail says about a failed token request: the OAuth error code when the identity
// provider sent one, else the message. Never the response body.
isolated function oauthErrorOf(error failure) returns string {
    if failure is TokenRequestError {
        return failure.detail().oauthError ?: string `HTTP ${failure.detail().statusCode}`;
    }
    return failure.message();
}

# Exchanges a stored refresh token for a fresh delegated token. The response carries the rotated
# refresh token, which replaces the stored one.
#
# + refreshToken - The current refresh token
# + transactionId - The run, in the token audit trail
# + return - The token response, a `ConsentRevokedError` when the identity provider no longer
#            honours the refresh token, or another error
isolated function refreshDelegatedToken(string refreshToken, string transactionId) returns TokenResponse|error {
    emitTokenEvent({event: "refresh_initiated", origin: DIGEST_ACTOR, destination: IDP_ACTOR, transactionId,
        token: refreshToken, tokenType: REFRESH_TOKEN, binding: DPOP_BINDING, grantType: "refresh_token"});
    TokenResponse|error response = tokenRequest({
        grant_type: "refresh_token",
        client_id: digestAppClientId,
        refresh_token: refreshToken
    });
    if response is error {
        emitTokenEvent({event: "refresh_failed", origin: IDP_ACTOR, destination: DIGEST_ACTOR, transactionId,
            tokenType: REFRESH_TOKEN, success: false, 'error: oauthErrorOf(response)});
    } else {
        emitDelegatedTokenIssued("obo_refreshed", transactionId, response.access_token);
        emitRefreshTokenIssued("refresh_token_rotated", transactionId, response.refresh_token);
    }
    if response is TokenRequestError && response.detail().oauthError == "invalid_grant" {
        return error ConsentRevokedError("The customer's consent was revoked or has expired", response);
    }
    // The refresh token is bound to a different DPoP key (the agent's key was replaced or lost)
    // or predates DPoP binding. Retrying can't fix either: the customer must consent again.
    if response is TokenRequestError && response.detail().oauthError == "invalid_dpop_proof" {
        return error ConsentRevokedError("The refresh token is not bound to this agent's DPoP key", response);
    }
    return response;
}

# Revokes a refresh token at the identity provider, ending the agent's access at once.
#
# + refreshToken - The refresh token
# + transactionId - The consent, run or deletion, in the token audit trail
# + return - An error when the identity provider refused or could not be reached
isolated function revokeRefreshToken(string refreshToken, string transactionId) returns error? {
    error? revoked = postRevocation(refreshToken);
    emitTokenEvent({event: "refresh_token_revoked", origin: DIGEST_ACTOR, destination: IDP_ACTOR, transactionId,
        token: refreshToken, tokenType: REFRESH_TOKEN, binding: DPOP_BINDING, success: revoked is (),
        'error: revoked is error ? revoked.message() : ()});
    return revoked;
}

isolated function postRevocation(string refreshToken) returns error? {
    map<string> form = {token: refreshToken, token_type_hint: "refresh_token", client_id: digestAppClientId};
    http:Response response = check idpClient->post("/oauth2/revoke", form,
            {Authorization: clientAuthorization}, mime:APPLICATION_FORM_URLENCODED);
    if response.statusCode != 200 {
        return error(string `Revocation failed with HTTP ${response.statusCode}`);
    }
}

type TokenRequestErrorDetail record {|
    int statusCode;
    string? oauthError;
|};

type TokenRequestError distinct error<TokenRequestErrorDetail>;

type OAuthErrorBody record {
    string? 'error = ();
};

isolated function tokenRequest(map<string> form) returns TokenResponse|error {
    // Every token request proves possession of the agent's DPoP key (dpop.bal): the tokens IS
    // returns are bound to it, and a refresh token can only be refreshed with it.
    string proof = check dpopProof("POST", string `${idpBaseUrl}/oauth2/token`);
    http:Response response = check idpClient->post("/oauth2/token", form,
            {Authorization: clientAuthorization, DPoP: proof}, mime:APPLICATION_FORM_URLENCODED);
    json body = check response.getJsonPayload();
    if response.statusCode != 200 {
        OAuthErrorBody|error errorBody = body.cloneWithType();
        string? oauthError = errorBody is OAuthErrorBody ? errorBody.'error : ();
        // The body may describe the request; never include it (or the form) in the error.
        return error TokenRequestError(string `Token request failed with HTTP ${response.statusCode}`,
                statusCode = response.statusCode, oauthError = oauthError);
    }
    return body.cloneWithType();
}

# Reads the claims this service relies on from a token the identity provider just issued to it
# over TLS. Not a validation: tokens from callers are checked in `auth.bal`.
#
# + accessToken - The access token
# + return - Its claims, or an error
isolated function delegatedClaims(string accessToken) returns DelegatedClaims|error {
    [jwt:Header, jwt:Payload] [_, payload] = check jwt:decode(accessToken);
    return payload.cloneWithType();
}

# Whether a token is the delegation this agent needs: issued for the given customer, to this
# agent, with the summary scope.
#
# + claims - The token's claims
# + expectedSub - The customer the consent was started for
# + return - An error naming what is wrong, or nil
isolated function checkDelegation(DelegatedClaims claims, string expectedSub) returns error? {
    if claims.sub != expectedSub {
        return error("The consent was given by a different account than the one that started it");
    }
    ActorClaim? actor = claims.act;
    if actor is () || actor.sub != digestAgentId {
        return error("The token was not delegated to the Spending Digest agent");
    }
    // Bound to this agent's key, or the digest app is no longer set to DPoP binding.
    ConfirmationClaim? cnf = claims.cnf;
    if cnf is () || cnf.jkt != dpopKeyThumbprint {
        return error("The token is not bound to this agent's DPoP key: set the digest app's token binding to DPoP");
    }
    string grantedScopes = claims.scope ?: "";
    string[] scopes = re ` `.split(grantedScopes);
    if scopes.indexOf(summaryScope) is () {
        return error(string `The identity provider did not grant ${summaryScope}: check the role and app authorization`);
    }
}
