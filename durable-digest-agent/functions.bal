import ballerina/http;
import ballerina/log;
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

final http:Client transactionsApi = check new (transactionsApiUrl, timeout = 20);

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

isolated function collectWithToken(string subscriptionKey) returns CollectResult|error {
    Subscription? subscription = check subscriptionByKey(subscriptionKey);
    if subscription is () || subscription.status != ACTIVE {
        return {outcome: OUTCOME_NOT_ACTIVE, digestId: ()};
    }
    string? sealedToken = subscription.encryptedRefreshToken;
    if sealedToken is () {
        return {outcome: OUTCOME_NEEDS_RECONSENT, digestId: ()};
    }
    TokenResponse|error refreshed = refreshDelegatedToken(check openToken(sealedToken));
    if refreshed is ConsentRevokedError {
        // Another replica may have rotated the token since it was read: only a token that is
        // still the stored one proves the consent is gone.
        Subscription? current = check subscriptionByKey(subscriptionKey);
        if current is Subscription && current.encryptedRefreshToken != sealedToken {
            return error("The refresh token was rotated by another run; retrying");
        }
        log:printWarn("The customer's consent no longer works; asking for it again", subscriptionKey = subscriptionKey);
        check requireReconsent(subscription.sub);
        check recordRunOutcome(subscription.sub, OUTCOME_NEEDS_RECONSENT);
        return {outcome: OUTCOME_NEEDS_RECONSENT, digestId: ()};
    }
    TokenResponse token = check refreshed;
    string? rotated = token.refresh_token;
    if rotated is string {
        check replaceRefreshToken(subscription.sub, rotated);
    }
    // The identity provider must have kept the delegation: same customer, this agent, the scope.
    check checkDelegation(check delegatedClaims(token.access_token), subscription.sub);

    SpendingSummary summary = check transactionsApi->/spending/summary(
            {Authorization: string `Bearer ${token.access_token}`}, days = digestDays);
    string digestId = check insertDigest(subscription.sub, summary);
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
    string|error narrative = modelNarrative(digest, categories);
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
    check recordRunOutcome(digest.sub, outcome);
    return outcome;
}
