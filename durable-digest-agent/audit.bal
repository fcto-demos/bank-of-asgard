import ballerina/crypto;
import ballerina/file;
import ballerina/io;
import ballerina/log;
import ballerina/time;

// Token-lifecycle events for the Token Flow viewer (animations/token-flow.html), in the record
// format of the Python services' audit_log.py: one JSON line per hop between two named actors,
// appended to the same shared file. Tokens are never written, only a 12-character SHA-256
// fingerprint, so the same token can be followed across lines.
//
// Hops are grouped by transaction: one per consent (both its requests carry the same state) and
// one per run. Writing is best effort: a failure is logged and never fails the flow it records.

# The shared token audit trail, relative to the working directory (start-demo.sh runs the agent
# from durable-digest-agent/). Empty turns the events off, for example in a container.
configurable string tokenAuditLogPath = "../.demo-logs/token-audit.jsonl";

// Rotated past this size, as the Python services do: the app server reads the file's tail on
// every request.
const int AUDIT_LOG_MAX_BYTES = 20 * 1024 * 1024;

const string SERVICE_NAME = "durable-digest-agent";

// Actor names, as the viewer shows them. IS is the identity provider in every service's events.
const string DIGEST_ACTOR = "Spending Digest Agent";
const string IDP_ACTOR = "IS";
const string TRANSACTIONS_API_ACTOR = "Transactions API";
const string LLM_GATEWAY_ACTOR = "LLM Gateway";

// Token types the viewer colours. The delegated token is an OBO token (`sub` the customer,
// `act` this agent); DPoP is its binding, recorded separately.
const string AGENT_TOKEN = "AGENT_TOKEN";
const string OBO_TOKEN = "OBO_TOKEN";
const string REFRESH_TOKEN = "REFRESH_TOKEN";
const string API_KEY = "API_KEY";
// The delegated token exchanged for the LLM gateway: still the customer and this agent, with the
// gateway as its only audience (llm_auth.bal).
const string EXCHANGED_TOKEN = "EXCHANGED_TOKEN";
const string DPOP_BINDING = "DPoP";

# One token-lifecycle hop.
type TokenEvent record {|
    # What happened, e.g. `refresh_initiated`
    string event;
    # The actor the hop starts from
    string origin;
    # The actor the hop goes to; the same actor for a local step
    string destination;
    # The consent or run the hop belongs to
    string? transactionId;
    # The token involved, fingerprinted before it is written
    string? token = ();
    # One of the token type constants
    string? tokenType = ();
    # `DPoP` when the token is bound to the agent's key
    string? binding = ();
    # The OAuth grant type, on token requests
    string? grantType = ();
    # The scopes requested or granted
    string[]? scopes = ();
    # The customer the token acts for
    string? sub = ();
    # The actor the token was delegated to
    string? act = ();
    # The token's audience
    string? aud = ();
    # The token's expiry, in seconds since the epoch
    int? exp = ();
    # Whether the step succeeded
    boolean success = true;
    # Why it failed, never a token or a response body
    string? 'error = ();
|};

isolated boolean auditWriting = false;

isolated function emitTokenEvent(TokenEvent e) {
    if tokenAuditLogPath == "" {
        return;
    }
    time:Utc now = time:utcNow();
    map<json> entry = {
        epoch: <float>now[0] + <float>now[1],
        transaction_id: e.transactionId,
        'service: SERVICE_NAME,
        event: e.event,
        origin: e.origin,
        destination: e.destination,
        token_hash: tokenFingerprint(e.token),
        grant_type: e.grantType,
        token_type: e.tokenType,
        binding: e.binding,
        client_id: e.tokenType is () ? () : digestAppClientId,
        scopes: e.scopes,
        sub: e.sub,
        act: e.act,
        aud: e.aud,
        exp: e.exp,
        success: e.success,
        'error: e.'error
    };
    map<json> line = entry.filter(value => value !is ());
    lock {
        error? written = appendAuditLine(line.toJsonString());
        if written is error {
            log:printWarn("Could not write a token audit event", event = e.event, 'error = written);
        }
    }
}

isolated function appendAuditLine(string line) returns error? {
    file:MetaData|error meta = file:getMetaData(tokenAuditLogPath);
    if meta is file:MetaData && meta.size > AUDIT_LOG_MAX_BYTES {
        check file:rename(tokenAuditLogPath, tokenAuditLogPath + ".1");
    }
    string directory = check file:parentPath(tokenAuditLogPath);
    if directory != "" && !check file:test(directory, file:EXISTS) {
        check file:createDir(directory, file:RECURSIVE);
    }
    check io:fileWriteString(tokenAuditLogPath, line + "\n", io:APPEND);
}

isolated function tokenFingerprint(string? token) returns string? =>
    token is () ? () : crypto:hashSha256(token.toBytes()).toBase16().substring(0, 12);

# The transaction a consent's hops share: derived from its single-use state, which both the
# request that starts it and the callback that ends it hold, without writing the state itself.
#
# + state - The consent's state
# + return - The transaction ID
isolated function consentTransaction(string state) returns string =>
    string `consent-${crypto:hashSha256(state.toBytes()).toBase16().substring(0, 16)}`;

// The run each digest belongs to, so writeNarrative's model call joins the hops of the
// collectSummary that created the digest. In memory only: after a restart between the two
// activities, the model call is recorded under the digest's own ID instead.
isolated map<string> runTransactions = {};

isolated function rememberRunTransaction(string digestId, string transactionId) {
    lock {
        runTransactions[digestId] = transactionId;
    }
}

isolated function takeRunTransaction(string digestId) returns string {
    lock {
        return runTransactions.removeIfHasKey(digestId) ?: digestId;
    }
}

# Records that a refresh token was stored encrypted (AES-GCM, `store.bal`): a step inside this
# agent, drawn as a badge on it.
#
# + transactionId - The consent or run
# + refreshToken - The refresh token that was sealed
isolated function emitRefreshTokenSealed(string transactionId, string refreshToken) {
    emitTokenEvent({event: "refresh_token_sealed", origin: DIGEST_ACTOR, destination: DIGEST_ACTOR, transactionId,
        token: refreshToken, tokenType: REFRESH_TOKEN, binding: DPOP_BINDING});
}

# Records the agent's own check of a delegated token it was issued: the customer, this agent as
# `act`, its DPoP key's thumbprint as `cnf.jkt`, and the summary scope (`checkDelegation`).
#
# + transactionId - The consent or run
# + accessToken - The delegated access token
# + result - The check's result
isolated function emitDelegationChecked(string transactionId, string accessToken, error? result) {
    emitTokenEvent({event: "delegation_checked", origin: DIGEST_ACTOR, destination: DIGEST_ACTOR, transactionId,
        token: accessToken, tokenType: OBO_TOKEN, binding: DPOP_BINDING, success: result is (),
        'error: result is error ? result.message() : ()});
}

# Records the claims of a delegated token this agent was issued, as one hop from the identity
# provider. Claims that can't be read are left out: this is a record, not a check.
#
# + event - The event name
# + transactionId - The consent or run
# + accessToken - The delegated access token
isolated function emitDelegatedTokenIssued(string event, string transactionId, string accessToken) {
    DelegatedClaims|error claims = delegatedClaims(accessToken);
    emitTokenEvent({
        event,
        origin: IDP_ACTOR,
        destination: DIGEST_ACTOR,
        transactionId,
        token: accessToken,
        tokenType: OBO_TOKEN,
        binding: DPOP_BINDING,
        scopes: claims is DelegatedClaims ? re ` `.split(claims.scope ?: "") : (),
        sub: claims is DelegatedClaims ? claims.sub : (),
        act: claims is DelegatedClaims && claims.act is ActorClaim ? DIGEST_ACTOR : ()
    });
}
