import ballerina/http;
import ballerina/log;
import ballerina/time;
import ballerina/uuid;
import ballerina/workflow;
import ballerinax/amp as _;

// How often a customer may ask for a run now. The model call goes through the gateway, which
// enforces its own limits; this keeps a public demo from being used to start runs in a loop.
const int RUN_NOW_INTERVAL_SECONDS = 60;

// How long Run now waits for the digest before answering.
const decimal RUN_NOW_WAIT_SECONDS = 60;

isolated map<int> lastRunNow = {};

listener http:Listener digestListener = new (8015);

@http:ServiceConfig {
    cors: {
        allowOrigins: [appOrigin],
        allowHeaders: ["Authorization", "Content-Type"],
        allowMethods: ["GET", "POST", "PATCH", "DELETE"]
    }
}
service /digest\-agent on digestListener {

    resource function get health() returns HealthStatus {
        return {status: "healthy"};
    }

    // --- The customer (web app) or Saga (chat), for the customer in the token ---

    resource function get subscription(@http:Header {name: "Authorization"} string? authorization)
            returns SubscriptionView|http:NotFound|http:Unauthorized|http:Forbidden|error {
        Caller|http:Unauthorized|http:Forbidden caller = authenticate(authorization);
        if caller !is Caller {
            return caller;
        }
        Subscription? subscription = check subscriptionOf(caller.sub);
        if subscription is () {
            return http:NOT_FOUND;
        }
        return toView(subscription);
    }

    # Asks for the digest, or renews the agent's permission. Answers with the consent URL the
    # customer must open: nothing runs until they consent.
    # + return - The consent URL and the subscription's current status
    resource function post subscription(@http:Header {name: "Authorization"} string? authorization,
            @http:Payload SubscribeRequest request) returns ConsentLink|http:BadRequest|http:Unauthorized|http:Forbidden|error {
        Caller|http:Unauthorized|http:Forbidden caller = authenticate(authorization);
        if caller !is Caller {
            return caller;
        }
        string? invalid = scheduleProblem(request.runTime, request.timeZone);
        if invalid is string {
            return <http:BadRequest>{body: {message: invalid}};
        }
        check saveSubscriptionRequest(caller.sub, request, caller.via);
        PkcePair pkce = newPkcePair();
        string state = uuid:createType4AsString();
        check savePendingConsent(state, caller.sub, pkce.verifier);
        emitTokenEvent({event: "consent_initiated", origin: DIGEST_ACTOR, destination: IDP_ACTOR,
            transactionId: consentTransaction(state), grantType: "authorization_code",
            scopes: ["openid", summaryScope, OFFLINE_ACCESS], sub: caller.sub, act: DIGEST_ACTOR});
        Subscription current = check (check subscriptionOf(caller.sub)).ensureType();
        log:printInfo("Digest consent started", via = caller.via, subscriptionKey = current.subscriptionKey);
        return {authorizeUrl: check consentUrl(state, pkce.challenge), status: current.status};
    }

    resource function patch subscription(@http:Header {name: "Authorization"} string? authorization,
            @http:Payload SubscriptionUpdate update)
            returns SubscriptionView|http:NotFound|http:BadRequest|http:Conflict|http:Unauthorized|http:Forbidden|error {
        Caller|http:Unauthorized|http:Forbidden caller = authenticate(authorization);
        if caller !is Caller {
            return caller;
        }
        Subscription? subscription = check subscriptionOf(caller.sub);
        if subscription is () {
            return http:NOT_FOUND;
        }
        string runTime = update.runTime ?: subscription.runTime;
        string timeZone = update.timeZone ?: subscription.timeZone;
        string? invalid = scheduleProblem(runTime, timeZone);
        if invalid is string {
            return <http:BadRequest>{body: {message: invalid}};
        }
        string status = subscription.status;
        boolean? paused = update.paused;
        if paused is boolean {
            if status == PENDING_CONSENT || status == NEEDS_RECONSENT {
                return <http:Conflict>{body: {message: "The agent needs your consent first: set up the digest again"}};
            }
            status = paused ? PAUSED : ACTIVE;
        }
        check updateSchedule(caller.sub, runTime, timeZone, status);
        return toView(check (check subscriptionOf(caller.sub)).ensureType());
    }

    # Stops the digest: deletes the subscription and its digests, and revokes the agent's
    # standing permission at the identity provider, so it ends at once.
    # + return - 204 once deleted
    resource function delete subscription(@http:Header {name: "Authorization"} string? authorization)
            returns http:NoContent|http:Unauthorized|http:Forbidden|error {
        Caller|http:Unauthorized|http:Forbidden caller = authenticate(authorization);
        if caller !is Caller {
            return caller;
        }
        string? refreshToken = check deleteSubscription(caller.sub);
        if refreshToken is string {
            error? revoked = revokeRefreshToken(refreshToken, string `unsubscribe-${uuid:createType4AsString()}`);
            if revoked is error {
                // The row is gone, so the token is unusable here; the identity provider still
                // lets it expire. Logged so an operator can revoke it by hand.
                log:printError("Could not revoke the digest agent's refresh token", 'error = revoked);
            }
        }
        log:printInfo("Digest subscription deleted", via = caller.via);
        return http:NO_CONTENT;
    }

    # Runs the digest now and waits for it (up to a minute).
    # + return - The run's outcome and, when there is one, the new digest
    resource function post subscription/run(@http:Header {name: "Authorization"} string? authorization)
            returns RunNowResult|http:NotFound|http:Conflict|http:TooManyRequests|http:Unauthorized|http:Forbidden|error {
        Caller|http:Unauthorized|http:Forbidden caller = authenticate(authorization);
        if caller !is Caller {
            return caller;
        }
        Subscription? subscription = check subscriptionOf(caller.sub);
        if subscription is () {
            return http:NOT_FOUND;
        }
        if subscription.status != ACTIVE && subscription.status != PAUSED {
            return <http:Conflict>{body: {message: "The agent needs your consent first"}};
        }
        int now = time:utcNow()[0];
        lock {
            int? previous = lastRunNow[caller.sub];
            if previous is int && now - previous < RUN_NOW_INTERVAL_SECONDS {
                int retryAfter = RUN_NOW_INTERVAL_SECONDS - (now - previous);
                return <http:TooManyRequests>{
                    headers: {"Retry-After": retryAfter},
                    body: {message: string `Run now works once a minute. Try again in ${retryAfter} s.`}
                };
            }
            lastRunNow[caller.sub] = now;
        }
        // A paused subscription may still be run by hand: pausing stops the daily schedule only.
        string runId = string `digest-${subscription.subscriptionKey}-manual-${now}`;
        DigestRunInput input = {subscriptionKey: subscription.subscriptionKey, trigger: "manual"};
        _ = check workflow:runWithId(digestRun, runId, input);
        DigestRunResult result = check workflow:waitForResult(runId, timeout = {seconds: RUN_NOW_WAIT_SECONDS});
        string? digestId = result.digestId;
        if digestId is () {
            return {outcome: result.outcome, digest: ()};
        }
        return {outcome: result.outcome, digest: check toDigestView(check digestById(digestId))};
    }

    resource function get digests(@http:Header {name: "Authorization"} string? authorization)
            returns DigestView[]|http:Unauthorized|http:Forbidden|error {
        Caller|http:Unauthorized|http:Forbidden caller = authenticate(authorization);
        if caller !is Caller {
            return caller;
        }
        Digest[] digests = check digestsOf(caller.sub);
        DigestView[] views = [];
        foreach Digest digest in digests {
            views.push(check toDigestView(digest));
        }
        return views;
    }

    // --- The consent callback (public: the identity provider redirects the customer here) ---

    # Completes the one-time consent: redeems the code for the agent's delegated token, checks it
    # was given by the customer who started it, to this agent, with the summary scope, and stores
    # the refresh token, encrypted. Answers with a page that tells the web app and closes itself.
    # + return - The HTML page
    resource function get callback(string? code, string? state, string? 'error) returns http:Response {
        ConsentPageResult result = completeConsent(code, state, 'error);
        http:Response response = new;
        response.setTextPayload(consentPage(result), contentType = "text/html; charset=utf-8");
        return response;
    }
}

type HealthStatus record {|
    string status;
|};

type RunNowResult record {|
    string outcome;
    DigestView? digest;
|};

type ConsentPageResult record {|
    boolean ok;
    string message;
|};

isolated function completeConsent(string? code, string? state, string? idpError) returns ConsentPageResult {
    if state is () {
        return {ok: false, message: "This consent link is not valid."};
    }
    PendingConsent?|error consent = takePendingConsent(state);
    if consent is error {
        log:printError("Could not read the pending consent", 'error = consent);
        return {ok: false, message: "Something went wrong. Please try again."};
    }
    if consent is () {
        return {ok: false, message: "This consent has expired or was already used. Please start again."};
    }
    string transactionId = consentTransaction(state);
    if idpError is string || code is () {
        emitTokenEvent({event: "consent_granted", origin: IDP_ACTOR, destination: DIGEST_ACTOR, transactionId,
            sub: consent.sub, success: false, 'error: idpError ?: "no authorization code"});
        return {ok: false, message: "You did not give the Daily Digest agent access. Nothing was set up."};
    }
    emitTokenEvent({event: "consent_granted", origin: IDP_ACTOR, destination: DIGEST_ACTOR, transactionId,
        grantType: "authorization_code", sub: consent.sub});
    TokenResponse|error token = redeemConsent(code, consent.codeVerifier, transactionId);
    if token is error {
        log:printError("Could not redeem the consent", 'error = token);
        return {ok: false, message: "The bank could not complete the consent. Please try again."};
    }
    string? refreshToken = token.refresh_token;
    error? accepted = acceptDelegation(token, consent.sub, transactionId);
    if accepted is error || refreshToken is () {
        log:printWarn("Refused a consent", reason = accepted is error ? accepted.message() : "no refresh token");
        if refreshToken is string {
            error? revoked = revokeRefreshToken(refreshToken, transactionId);
            if revoked is error {
                log:printError("Could not revoke a refused consent's refresh token", 'error = revoked);
            }
        }
        return {ok: false, message: accepted is error ? accepted.message()
            : "The bank did not grant lasting access (offline_access). Nothing was set up."};
    }
    error? stored = activateSubscription(consent.sub, refreshToken);
    if stored is error {
        log:printError("Could not store the consent", 'error = stored);
        return {ok: false, message: "Something went wrong. Please try again."};
    }
    emitRefreshTokenSealed(transactionId, refreshToken);
    Subscription|error? activated = subscriptionOf(consent.sub);
    log:printInfo("Digest consent completed",
            subscriptionKey = activated is Subscription ? activated.subscriptionKey : "unknown");
    return {ok: true, message: "Done. The Daily Digest agent will summarise your spending every day."};
}

isolated function acceptDelegation(TokenResponse token, string expectedSub, string transactionId) returns error? {
    DelegatedClaims claims = check delegatedClaims(token.access_token);
    error? delegation = checkDelegation(claims, expectedSub);
    emitDelegationChecked(transactionId, token.access_token, delegation);
    return delegation;
}

isolated function scheduleProblem(string runTime, string timeZone) returns string? {
    if !re `([01][0-9]|2[0-3]):[0-5][0-9]`.isFullMatch(runTime) {
        return "runTime must be HH:MM (24-hour)";
    }
    if timeZone.length() > 64 || time:getZone(timeZone) is () {
        return "timeZone must be an IANA time zone, for example Europe/Paris";
    }
    return ();
}

isolated function toView(Subscription subscription) returns SubscriptionView => {
    status: subscription.status,
    runTime: subscription.runTime,
    timeZone: subscription.timeZone,
    createdVia: subscription.createdVia,
    lastRunAt: subscription.lastRunAt,
    lastRunStatus: subscription.lastRunStatus,
    createdAt: subscription.createdAt
};

isolated function toDigestView(Digest digest) returns DigestView|error => {
    digestId: digest.digestId,
    createdAt: digest.createdAt,
    periodStart: digest.periodStart,
    periodEnd: digest.periodEnd,
    currency: digest.currency,
    total: digest.total,
    transactionCount: digest.transactionCount,
    categories: check digest.categoriesJson.fromJsonStringWithType(),
    narrative: digest.narrative,
    status: digest.status
};
