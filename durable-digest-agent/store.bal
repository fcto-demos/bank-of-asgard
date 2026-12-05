import ballerina/crypto;
import ballerina/lang.array;
import ballerina/log;
import ballerina/sql;
import ballerina/time;
import ballerina/uuid;
import ballerinax/h2.driver as _;
import ballerinax/java.jdbc;

// The subscription registry: who asked for a daily digest, when, and the agent's (encrypted)
// standing permission to read their spending summary. It is the source of truth for scheduling:
// the ticker (scheduler.bal) reads it every minute, and Temporal only ever runs the individual
// digests. One row per customer, keyed by the `sub` from a verified token, never from a body.

// The digests kept per customer; older ones are deleted as new ones arrive.
const int DIGESTS_KEPT = 14;

// How long a started consent stays redeemable.
const decimal CONSENT_TTL_SECONDS = 600;

// The whole file is encrypted (AES) with `databaseFileKey`. H2 takes the file key and the user's
// password together, separated by a space; the user's password is empty.
final jdbc:Client registry = check openRegistry();

function openRegistry() returns jdbc:Client|error {
    jdbc:Client|error opened = new (string `jdbc:h2:file:${databasePath};CIPHER=AES`, "sa", string `${databaseFileKey} `);
    if opened is error {
        return error(string `Cannot open the registry at ${databasePath}: wrong databaseFileKey, or a file `
            + "created before encryption was enabled. Stop the agent and delete data/ (customers consent again)", opened);
    }
    return opened;
}

function createTables() returns error? {
    _ = check registry->execute(`CREATE TABLE IF NOT EXISTS subscriptions (
            sub VARCHAR(255) PRIMARY KEY,
            subscriptionKey VARCHAR(64) NOT NULL UNIQUE,
            runTime VARCHAR(5) NOT NULL,
            timeZone VARCHAR(64) NOT NULL,
            status VARCHAR(32) NOT NULL,
            createdVia VARCHAR(8) NOT NULL,
            encryptedRefreshToken VARCHAR(2048),
            lastRunDate VARCHAR(10),
            lastRunAt VARCHAR(40),
            lastRunStatus VARCHAR(64),
            createdAt VARCHAR(40) NOT NULL,
            updatedAt VARCHAR(40) NOT NULL)`);
    _ = check registry->execute(`CREATE TABLE IF NOT EXISTS pendingConsents (
            state VARCHAR(64) PRIMARY KEY,
            sub VARCHAR(255) NOT NULL,
            codeVerifier VARCHAR(128) NOT NULL,
            expiresAt VARCHAR(40) NOT NULL)`);
    _ = check registry->execute(`CREATE TABLE IF NOT EXISTS digests (
            digestId VARCHAR(64) PRIMARY KEY,
            sub VARCHAR(255) NOT NULL,
            createdAt VARCHAR(40) NOT NULL,
            periodStart VARCHAR(10) NOT NULL,
            periodEnd VARCHAR(10) NOT NULL,
            currency VARCHAR(8) NOT NULL,
            total DECIMAL(14, 2) NOT NULL,
            transactionCount INT NOT NULL,
            categoriesJson VARCHAR(8000) NOT NULL,
            narrative VARCHAR(4000),
            status VARCHAR(16) NOT NULL)`);
}

isolated function nowText() returns string => time:utcToString(time:utcNow());

# The opaque handle Temporal sees instead of the customer's `sub`: random, and stored only in the
# registry, so nobody can link a run in Temporal to a customer without the registry (a hash of
# `sub` could be matched against a list of customer IDs).
#
# + return - 32 random hex characters
isolated function newSubscriptionKey() returns string =>
    re `-`.replaceAll(uuid:createType4AsString(), "");

// --- Subscriptions ---

isolated function subscriptionOf(string sub) returns Subscription?|error {
    Subscription|sql:Error row = registry->queryRow(`SELECT * FROM subscriptions WHERE sub = ${sub}`);
    if row is sql:NoRowsError {
        return ();
    }
    return row;
}

isolated function subscriptionByKey(string subscriptionKey) returns Subscription?|error {
    Subscription|sql:Error row = registry->queryRow(
            `SELECT * FROM subscriptions WHERE subscriptionKey = ${subscriptionKey}`);
    if row is sql:NoRowsError {
        return ();
    }
    return row;
}

# Records that a customer asked for the digest. A new request keeps the stored permission (if
# any) until the new consent replaces it.
#
# + sub - The customer
# + request - When to run
# + createdVia - `ui` or `chat`
# + return - An error, or nil
isolated function saveSubscriptionRequest(string sub, SubscribeRequest request, string createdVia) returns error? {
    string now = nowText();
    Subscription? existing = check subscriptionOf(sub);
    if existing is () {
        _ = check registry->execute(`INSERT INTO subscriptions
                (sub, subscriptionKey, runTime, timeZone, status, createdVia, createdAt, updatedAt)
                VALUES (${sub}, ${newSubscriptionKey()}, ${request.runTime}, ${request.timeZone},
                        ${PENDING_CONSENT}, ${createdVia}, ${now}, ${now})`);
        return;
    }
    _ = check registry->execute(`UPDATE subscriptions SET runTime = ${request.runTime},
            timeZone = ${request.timeZone}, updatedAt = ${now} WHERE sub = ${sub}`);
}

# Stores the customer's standing permission (encrypted) and makes the subscription active.
#
# + sub - The customer
# + refreshToken - The refresh token from the consent
# + return - An error, or nil
isolated function activateSubscription(string sub, string refreshToken) returns error? {
    string sealed = check sealToken(refreshToken);
    _ = check registry->execute(`UPDATE subscriptions SET encryptedRefreshToken = ${sealed},
            status = ${ACTIVE}, updatedAt = ${nowText()} WHERE sub = ${sub}`);
}

isolated function replaceRefreshToken(string sub, string refreshToken) returns error? {
    string sealed = check sealToken(refreshToken);
    _ = check registry->execute(`UPDATE subscriptions SET encryptedRefreshToken = ${sealed},
            updatedAt = ${nowText()} WHERE sub = ${sub}`);
}

# Drops the stored permission and asks for consent again: the identity provider no longer
# honours it. Paused until the customer renews, so the ticker stops trying.
#
# + sub - The customer
# + return - An error, or nil
isolated function requireReconsent(string sub) returns error? {
    _ = check registry->execute(`UPDATE subscriptions SET encryptedRefreshToken = NULL,
            status = ${NEEDS_RECONSENT}, updatedAt = ${nowText()} WHERE sub = ${sub}`);
}

isolated function updateSchedule(string sub, string runTime, string timeZone, string status) returns error? {
    _ = check registry->execute(`UPDATE subscriptions SET runTime = ${runTime}, timeZone = ${timeZone},
            status = ${status}, updatedAt = ${nowText()} WHERE sub = ${sub}`);
}

# Claims today's scheduled run for a customer: true only for the first caller of the day, so a
# run is started at most once per day even with several replicas or a restart mid-minute.
#
# + sub - The customer
# + runDate - The customer's local date, `yyyy-mm-dd`
# + return - Whether this caller claimed the run
isolated function claimScheduledRun(string sub, string runDate) returns boolean|error {
    sql:ExecutionResult result = check registry->execute(`UPDATE subscriptions SET lastRunDate = ${runDate}
            WHERE sub = ${sub} AND status = ${ACTIVE}
            AND (lastRunDate IS NULL OR lastRunDate <> ${runDate})`);
    return result.affectedRowCount == 1;
}

isolated function recordRunOutcome(string sub, string outcome) returns error? {
    _ = check registry->execute(`UPDATE subscriptions SET lastRunAt = ${nowText()},
            lastRunStatus = ${outcome} WHERE sub = ${sub}`);
}

isolated function activeSubscriptions() returns Subscription[]|error {
    stream<Subscription, sql:Error?> rows = registry->query(
            `SELECT * FROM subscriptions WHERE status = ${ACTIVE}`);
    return from Subscription row in rows select row;
}

# Deletes a customer's subscription and digests.
#
# + sub - The customer
# + return - The stored refresh token (decrypted) so the caller can revoke it, or an error
isolated function deleteSubscription(string sub) returns string?|error {
    Subscription? existing = check subscriptionOf(sub);
    string? refreshToken = ();
    if existing is Subscription {
        string? sealed = existing.encryptedRefreshToken;
        if sealed is string {
            refreshToken = check openToken(sealed);
        }
    }
    _ = check registry->execute(`DELETE FROM digests WHERE sub = ${sub}`);
    _ = check registry->execute(`DELETE FROM pendingConsents WHERE sub = ${sub}`);
    _ = check registry->execute(`DELETE FROM subscriptions WHERE sub = ${sub}`);
    return refreshToken;
}

// --- Pending consents ---

isolated function savePendingConsent(string state, string sub, string codeVerifier) returns error? {
    string expiresAt = time:utcToString(time:utcAddSeconds(time:utcNow(), CONSENT_TTL_SECONDS));
    // One outstanding consent per customer: starting again replaces the previous one.
    _ = check registry->execute(`DELETE FROM pendingConsents WHERE sub = ${sub} OR expiresAt < ${nowText()}`);
    _ = check registry->execute(`INSERT INTO pendingConsents (state, sub, codeVerifier, expiresAt)
            VALUES (${state}, ${sub}, ${codeVerifier}, ${expiresAt})`);
}

# Takes a pending consent by its state, once: it is deleted whatever happens next.
#
# + state - The `state` the identity provider sent back
# + return - The consent, nil if unknown or expired, or an error
isolated function takePendingConsent(string state) returns PendingConsent?|error {
    PendingConsent|sql:Error row = registry->queryRow(`SELECT * FROM pendingConsents WHERE state = ${state}`);
    if row is sql:NoRowsError {
        return ();
    }
    PendingConsent consent = check row;
    sql:ExecutionResult deleted = check registry->execute(`DELETE FROM pendingConsents WHERE state = ${state}`);
    if deleted.affectedRowCount != 1 || consent.expiresAt < nowText() {
        return ();
    }
    return consent;
}

// --- Digests ---

# Stores the totals of a new digest, before its summary is written.
#
# + sub - The customer
# + summary - The totals from the transactions API
# + return - The new digest's ID, or an error
isolated function insertDigest(string sub, SpendingSummary summary) returns string|error {
    string digestId = uuid:createType4AsString();
    string categoriesJson = summary.categories.toJsonString();
    _ = check registry->execute(`INSERT INTO digests (digestId, sub, createdAt, periodStart, periodEnd,
            currency, total, transactionCount, categoriesJson, status)
            VALUES (${digestId}, ${sub}, ${nowText()}, ${summary.period_start}, ${summary.period_end},
                    ${summary.currency}, ${summary.total}, ${summary.transaction_count}, ${categoriesJson},
                    'collecting')`);
    // Keep the newest DIGESTS_KEPT.
    _ = check registry->execute(`DELETE FROM digests WHERE sub = ${sub} AND digestId NOT IN (
            SELECT digestId FROM digests WHERE sub = ${sub} ORDER BY createdAt DESC LIMIT ${DIGESTS_KEPT})`);
    return digestId;
}

isolated function digestById(string digestId) returns Digest|error {
    return registry->queryRow(`SELECT * FROM digests WHERE digestId = ${digestId}`);
}

isolated function completeDigest(string digestId, string narrative) returns error? {
    _ = check registry->execute(`UPDATE digests SET narrative = ${narrative}, status = 'ready'
            WHERE digestId = ${digestId}`);
}

isolated function digestsOf(string sub) returns Digest[]|error {
    stream<Digest, sql:Error?> rows = registry->query(
            `SELECT * FROM digests WHERE sub = ${sub} ORDER BY createdAt DESC`);
    return from Digest row in rows select row;
}

// --- Refresh token encryption (AES-256-GCM) ---
//
// A sealed token is `<key label>:<base64 of IV, ciphertext and tag>`. The label names the key
// that encrypted it, so the key can be rotated: set the new key and label, keep the old ones as
// `previousTokenEncryptionKey(Id)`, restart. Startup re-encrypts every stored token with the new
// key (`resealStoredTokens`), and each daily run stores its rotated token under it anyway.

# Encrypts a refresh token for storage with the current key: a fresh 12-byte IV, then the
# ciphertext and tag, base64, behind the key's label.
#
# + token - The refresh token
# + return - The sealed token, or an error
isolated function sealToken(string token) returns string|error {
    byte[] iv = randomIv();
    byte[] sealed = check crypto:encryptAesGcm(token.toBytes(), encryptionKey, iv, padding = crypto:NONE);
    return string `${tokenEncryptionKeyId}:${array:toBase64([...iv, ...sealed])}`;
}

isolated function openToken(string sealedToken) returns string|error {
    int? separator = sealedToken.indexOf(":");
    if separator is () {
        return error("Stored token has no key label");
    }
    string label = sealedToken.substring(0, separator);
    byte[] key;
    if label == tokenEncryptionKeyId {
        key = encryptionKey;
    } else if label == previousTokenEncryptionKeyId && previousEncryptionKey.length() > 0 {
        key = previousEncryptionKey;
    } else {
        return error(string `Stored token was encrypted with key '${label}', which is not configured`);
    }
    byte[] combined = check array:fromBase64(sealedToken.substring(separator + 1));
    if combined.length() <= 12 {
        return error("Stored token is malformed");
    }
    byte[] plain = check crypto:decryptAesGcm(combined.slice(12), key, combined.slice(0, 12),
            padding = crypto:NONE);
    return string:fromBytes(plain);
}

# Re-encrypts with the current key every stored token sealed under another key. A token that
# can't be read (its key is no longer configured) is dropped, and that customer asked to consent
# again.
#
# + return - An error if the registry could not be read
function resealStoredTokens() returns error? {
    stream<record {|string sub; string encryptedRefreshToken;|}, sql:Error?> rows = registry->query(
            `SELECT sub, encryptedRefreshToken FROM subscriptions WHERE encryptedRefreshToken IS NOT NULL`);
    record {|string sub; string encryptedRefreshToken;|}[] stored = check from var row in rows select row;
    int resealed = 0;
    int dropped = 0;
    foreach var row in stored {
        if row.encryptedRefreshToken.startsWith(tokenEncryptionKeyId + ":") {
            continue;
        }
        string|error token = openToken(row.encryptedRefreshToken);
        if token is error {
            check requireReconsent(row.sub);
            dropped += 1;
        } else {
            check replaceRefreshToken(row.sub, token);
            resealed += 1;
        }
    }
    if resealed > 0 || dropped > 0 || previousTokenEncryptionKeyId != "" {
        log:printInfo("Refresh tokens re-encrypted with the current key", keyId = tokenEncryptionKeyId,
                resealed = resealed, unreadableAndDropped = dropped,
                note = "once this reports 0 and 0, remove previousTokenEncryptionKey(Id)");
    }
}

// 12 bytes from a type-4 UUID (java.util.UUID, backed by SecureRandom). A GCM IV must be unique
// per key, not secret; 12 bytes of a fresh UUID carry over 90 random bits.
isolated function randomIv() returns byte[] {
    string hex = re `-`.replaceAll(uuid:createType4AsString(), "");
    byte[]|error bytes = array:fromBase16(hex);
    return bytes is byte[] ? bytes.slice(0, 12) : [];
}
