import ballerina/http;
import ballerina/jwt;
import ballerina/log;

// Who may manage a customer's subscription. There are two kinds of caller, and the customer is
// always the subject the identity provider vouches for. A request body never names a customer.
//
// - Saga, acting for the customer in the chat. It presents a JWT delegated by the customer
//   through the digest app: `aud` = digest app, `act.sub` = Saga, scope `manageScope`. The token
//   never reaches a browser and lives a few minutes, so it is validated here, locally (signature
//   against the JWKS, issuer, audience, expiry, then actor and scope). Saga can create, change or stop the
//   subscription. It never gets the standing permission itself: that is granted to this agent, in
//   a second consent.
//
// - The customer, with their own token from the bank's web app. It is normally opaque, so only
//   the identity provider can read it. This agent resolves it with `/oauth2/userinfo`, as the Node
//   server does, so a revoked or logged-out token is refused at once, whatever its format. When
//   the web app is configured for JWTs, the token's `aud` must also be the web app.
//
// Any other delegated token is refused, whatever it would get from userinfo: a JWT with an `act`
// claim that is not Saga's management token. That includes this agent's own daily tokens, which
// carry the customer's `sub` but act as this agent. For opaque tokens, userinfo cannot reveal the
// client or actor. Introspection would (see docs/spending-digest-security.md, F2).

final jwt:ValidatorConfig & readonly sagaTokenValidator = {
    issuer: idpIssuer,
    audience: digestAppClientId,
    clockSkew: 30,
    signatureConfig: {jwksConfig: {url: string `${idpBaseUrl}/oauth2/jwks`}}
};

type UserInfo record {
    string sub;
};

# Identifies the customer behind a management request.
#
# + authorization - The request's `Authorization` header
# + return - The customer and the channel, `401` when there is no valid token, or `403` when the
#            token is valid but may not manage subscriptions
isolated function authenticate(string? authorization) returns Caller|http:Unauthorized|http:Forbidden {
    if authorization is () || !authorization.startsWith("Bearer ") {
        return <http:Unauthorized>{body: {message: "A bearer token is required"}};
    }
    string token = authorization.substring(7).trim();
    if token == "" {
        return <http:Unauthorized>{body: {message: "A bearer token is required"}};
    }
    // Read without verifying, only to route: a JWT that acts for someone is checked locally as
    // Saga's token, and everything else goes to the identity provider.
    jwt:Payload? unverified = ();
    if re `[^.]+\.[^.]+\.[^.]+`.isFullMatch(token) {
        [jwt:Header, jwt:Payload]|jwt:Error decoded = jwt:decode(token);
        if decoded is [jwt:Header, jwt:Payload] {
            unverified = decoded[1];
        }
    }
    // A key-bound (DPoP) token sent as a bearer token: whoever sent it may not hold the key, so it
    // is refused, as transactions-api does (RFC 9449 §7.2). The digest app binds every token it
    // issues, Saga's management tokens included. Verifying DPoP proofs here comes with Saga's chat
    // tool; until then no key-bound token can manage a subscription.
    if unverified is jwt:Payload && unverified.hasKey("cnf") {
        log:printWarn("Refused a key-bound (DPoP) token presented as a bearer token");
        return <http:Unauthorized>{body: {message: "This token is bound to a key and needs a DPoP proof, which this API does not accept yet"}};
    }
    if unverified is jwt:Payload && unverified.hasKey("act") {
        return sagaCaller(token);
    }
    return customerCaller(token, unverified);
}

isolated function sagaCaller(string token) returns Caller|http:Unauthorized|http:Forbidden {
    jwt:Payload|jwt:Error payload = jwt:validate(token, sagaTokenValidator);
    if payload is jwt:Error {
        log:printWarn("Refused a delegated token", reason = payload.message());
        return <http:Unauthorized>{body: {message: "The token is not valid"}};
    }
    DelegatedClaims|error claims = payload.cloneWithType();
    if claims is error {
        return <http:Unauthorized>{body: {message: "The token is not valid"}};
    }
    ActorClaim? actor = claims.act;
    string[] scopes = re ` `.split(claims.scope ?: "");
    if actor is () || actor.sub != sagaAgentId || scopes.indexOf(manageScope) is () {
        log:printWarn("Refused a delegated token that is not Saga's management token");
        return <http:Forbidden>{body: {message: "Only Saga may manage a subscription on the customer's behalf"}};
    }
    return {sub: claims.sub, via: "chat"};
}

isolated function customerCaller(string token, jwt:Payload? unverified) returns Caller|http:Unauthorized|http:Forbidden {
    UserInfo|error userInfo = resolveUser(token);
    if userInfo is error {
        log:printWarn("Refused a customer token", reason = userInfo.message());
        return <http:Unauthorized>{body: {message: "The token is not valid"}};
    }
    // The identity provider just accepted the token as active, so claims read from a JWT form
    // of it are its own. Check the audience: the token must be the web app's.
    if unverified is jwt:Payload && audienceList(unverified.aud).indexOf(userAppClientId) is () {
        log:printWarn("Refused a customer JWT issued to another application");
        return <http:Forbidden>{body: {message: "The token was not issued to the bank's web app"}};
    }
    return {sub: userInfo.sub, via: "ui"};
}

# Asks the identity provider who the token belongs to. It answers only for an active token: it
# refuses an expired, revoked or logged-out token, whether opaque or JWT.
#
# + token - The customer's access token
# + return - The user's subject, or an error when the identity provider refused the token
isolated function resolveUser(string token) returns UserInfo|error {
    http:Response response = check idpClient->get("/oauth2/userinfo", {Authorization: string `Bearer ${token}`});
    if response.statusCode != 200 {
        return error(string `userinfo answered HTTP ${response.statusCode}`);
    }
    json body = check response.getJsonPayload();
    return body.cloneWithType();
}

isolated function audienceList(string|string[]? audience) returns string[] {
    if audience is string {
        return [audience];
    }
    return audience ?: [];
}
