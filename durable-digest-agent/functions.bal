import ballerina/http;
import ballerina/log;
import ballerina/uuid;
import ballerina/workflow;

// One digest run: a short, durable workflow started by the ticker (scheduler.bal) once a day per
// customer, or by Run now. Unlike the tax agent, no model drives it: the steps are fixed, and the
// model only writes the summary text, with no tools.
//
// The run's input, its activities' arguments and their results are all written to Temporal's
// history, which is not encrypted. So they carry only opaque handles: the subscription key (a hash
// of the customer's `sub`) and the digest ID. The token is obtained, used and rotated inside one
// activity and never leaves it; the figures go straight from the transactions API to the database.

const string OUTCOME_OK = "ok";
const string OUTCOME_FALLBACK = "ok_without_model";
const string OUTCOME_NEEDS_RECONSENT = "needs_reconsent";
const string OUTCOME_NOT_ACTIVE = "not_active";

// Transient failures (the identity provider, the transactions API, the model) are retried
// durably. collectSummary reports a revoked consent as an outcome, not an error, so it is never
// retried.
final readonly & workflow:AutoRetry COLLECT_RETRIES = {maxRetries: 4, retryDelay: 5, retryBackoff: 2.0};
final readonly & workflow:AutoRetry NARRATIVE_RETRIES = {maxRetries: 2, retryDelay: 5, retryBackoff: 2.0};

// HTTP/1.1: Ballerina's default (HTTP/2) sends `Upgrade: h2c` on plain HTTP, which uvicorn
// doesn't support. It answers over HTTP/1.1 anyway, but logs a warning for every call.
final http:Client transactionsApi = check new (transactionsApiUrl, timeout = 20, httpVersion = http:HTTP_1_1);

// Subscriptions whose token is being refreshed in this process, so a scheduled run and Run now
// never present the same refresh token twice (the second would look like a revocation).
isolated map<boolean> collecting = {};

type CollectResult record {|
    string outcome;
    string? digestId;
|};

@workflow:Workflow
isolated function digestRun(workflow:Context ctx, DigestRunInput input) returns DigestRunResult|error {
    CollectResult collected = check ctx->callActivity(collectSummary, {"subscriptionKey": input.subscriptionKey},
            retryPolicy = COLLECT_RETRIES);
    string? digestId = collected.digestId;
    if digestId is () {
        return {outcome: collected.outcome, digestId: ()};
    }
    string outcome = check ctx->callActivity(writeNarrative, {"digestId": digestId},
            retryPolicy = NARRATIVE_RETRIES);
    return {outcome, digestId};
}

# Reads the customer's spending summary with their standing permission, and stores it as a new
# digest. Refreshes the delegated token, rotates the stored refresh token, calls the transactions
# API. The token never leaves this activity.
#
# + subscriptionKey - The subscription's opaque key
# + return - The new digest's ID, or why there is none
@workflow:Activity
isolated function collectSummary(string subscriptionKey) returns CollectResult|error {
    lock {
        if collecting.hasKey(subscriptionKey) {
            return error("Another run of this subscription is collecting; retrying");
        }
        collecting[subscriptionKey] = true;
    }
    CollectResult|error result = collectWithToken(subscriptionKey);
    lock {
        _ = collecting.removeIfHasKey(subscriptionKey);
    }
    return result;
}

isolated function askForConsentAgain(string sub) returns CollectResult|error {
    check requireReconsent(sub);
    check recordRunOutcome(sub, OUTCOME_NEEDS_RECONSENT);
    return {outcome: OUTCOME_NEEDS_RECONSENT, digestId: ()};
}

isolated function collectWithToken(string subscriptionKey) returns CollectResult|error {
    Subscription? subscription = check subscriptionByKey(subscriptionKey);
    if subscription is () || subscription.status != ACTIVE {
        return {outcome: OUTCOME_NOT_ACTIVE, digestId: ()};
    }
    string? sealedToken = subscription.encryptedRefreshToken;
    if sealedToken is () {
        return {outcome: OUTCOME_NEEDS_RECONSENT, digestId: ()};
    }
    // The run's hops in the token audit trail (audit.bal). Not written to Temporal's history.
    string transactionId = string `run-${uuid:createType4AsString()}`;
    string storedToken = check openToken(sealedToken);
    emitTokenEvent({event: "refresh_token_unsealed", origin: DIGEST_ACTOR, destination: DIGEST_ACTOR,
        transactionId, token: storedToken, tokenType: REFRESH_TOKEN, binding: DPOP_BINDING,
        sub: subscription.sub});
    TokenResponse|error refreshed = refreshDelegatedToken(storedToken, transactionId);
    if refreshed is ConsentRevokedError {
        // Another replica may have rotated the token since it was read: only a token that is
        // still the stored one proves the consent is gone.
        Subscription? current = check subscriptionByKey(subscriptionKey);
        if current is Subscription && current.encryptedRefreshToken != sealedToken {
            return error("The refresh token was rotated by another run; retrying");
        }
        log:printWarn("The customer's consent no longer works; asking for it again", subscriptionKey = subscriptionKey,
                reason = refreshed.message());
        return askForConsentAgain(subscription.sub);
    }
    TokenResponse token = check refreshed;
    string? rotated = token.refresh_token;
    if rotated is string {
        check replaceRefreshToken(subscription.sub, rotated);
        emitRefreshTokenSealed(transactionId, rotated);
    }
    // The identity provider must have kept the delegation: same customer, this agent, the scope,
    // bound to this agent's DPoP key. If not (an older subscription, or the binding was switched
    // off), retrying won't change it: end this permission and ask the customer again.
    error? delegation = checkDelegation(check delegatedClaims(token.access_token), subscription.sub);
    emitDelegationChecked(transactionId, token.access_token, delegation);
    if delegation is error {
        log:printWarn("The refreshed token is not the delegation this agent needs; asking for consent again",
                subscriptionKey = subscriptionKey, reason = delegation.message());
        string? stored = rotated ?: storedToken;
        error? revoked = stored is string ? revokeRefreshToken(stored, transactionId) : ();
        if revoked is error {
            log:printError("Could not revoke the digest agent's refresh token", 'error = revoked);
        }
        return askForConsentAgain(subscription.sub);
    }

    // DPoP: the token is bound to the agent's key, so the call proves possession of it (dpop.bal).
    string proof = check dpopProof("GET", string `${transactionsApiUrl}/spending/summary`, token.access_token);
    SpendingSummary|error fetched = transactionsApi->/spending/summary(
            {Authorization: string `DPoP ${token.access_token}`, DPoP: proof}, days = digestDays);
    emitTokenEvent({event: "api_call", origin: DIGEST_ACTOR, destination: TRANSACTIONS_API_ACTOR, transactionId,
        token: token.access_token, tokenType: OBO_TOKEN, binding: DPOP_BINDING, scopes: [summaryScope],
        sub: subscription.sub, act: DIGEST_ACTOR, success: fetched !is error,
        'error: fetched is error ? fetched.message() : ()});
    SpendingSummary summary = check fetched;
    string digestId = check insertDigest(subscription.sub, summary);
    rememberRunTransaction(digestId, transactionId);
    if gatewayAuth == GATEWAY_AUTH_IDENTITY {
        // The model call (writeNarrative) is made for this customer too. The exchanged token is
        // held in memory for it; on failure that call carries the agent's own token.
        string|error llmToken = exchangeForLlm(token.access_token, subscription.sub, transactionId);
        if llmToken is string {
            rememberLlmToken(digestId, llmToken);
        } else {
            log:printWarn("Could not get a token for the LLM gateway for this customer", digestId = digestId,
                    'error = llmToken);
        }
    }
    log:printInfo("Spending summary collected", subscriptionKey = subscriptionKey, digestId = digestId,
            categories = summary.categories.length());
    return {outcome: OUTCOME_OK, digestId};
}

# Writes the digest's summary text from its stored totals, and marks it ready. Falls back to a
# plain listing when the model cannot be reached, so a digest is never lost to the model.
#
# + digestId - The digest
# + return - The run's outcome
@workflow:Activity
isolated function writeNarrative(string digestId) returns string|error {
    Digest digest = check digestById(digestId);
    CategorySpend[] categories = check digest.categoriesJson.fromJsonStringWithType();
    string transactionId = takeRunTransaction(digestId);
    LlmCredential|error credential = llmCredential(digestId, transactionId);
    string|error narrative = credential is LlmCredential ? modelNarrative(digest, categories, credential.auth)
        : credential;
    boolean forCustomer = credential is LlmCredential && credential.forCustomer;
    emitTokenEvent({event: "llm_call", origin: DIGEST_ACTOR, destination: LLM_GATEWAY_ACTOR, transactionId,
        token: credential is LlmCredential ? credential.token : (),
        tokenType: credential is LlmCredential ? credential.tokenType : (),
        sub: forCustomer ? digest.sub : (), act: forCustomer ? DIGEST_ACTOR : (),
        success: narrative is string, 'error: narrative is error ? narrative.message() : ()});
    string outcome = OUTCOME_OK;
    string text;
    if narrative is string {
        text = narrative;
    } else {
        log:printWarn("The model could not write the digest; using the plain summary", digestId = digestId,
                'error = narrative);
        text = plainNarrative(digest, categories);
        outcome = OUTCOME_FALLBACK;
    }
    check completeDigest(digestId, text);
    // Kept until the digest is stored, so a retried activity can use it again.
    forgetLlmToken(digestId);
    check recordRunOutcome(digest.sub, outcome);
    return outcome;
}
