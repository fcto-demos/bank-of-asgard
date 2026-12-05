// --- Subscription registry ---

// Where a subscription stands.
enum SubscriptionStatus {
    PENDING_CONSENT = "pending_consent",
    ACTIVE = "active",
    PAUSED = "paused",
    NEEDS_RECONSENT = "needs_reconsent"
}

// A customer's daily digest subscription, as stored. One row per customer, keyed by their `sub`.
type Subscription record {|
    string sub;
    // An opaque handle derived from `sub`: the only thing Temporal ever sees of the customer
    string subscriptionKey;
    string runTime;
    string timeZone;
    string status;
    string createdVia;
    // AES-GCM ciphertext of the refresh token (iv + ciphertext, base64); nil until consent completes
    string? encryptedRefreshToken;
    // The day (in the customer's time zone) of the last scheduled run, `yyyy-mm-dd`
    string? lastRunDate;
    string? lastRunAt;
    string? lastRunStatus;
    string createdAt;
    string updatedAt;
|};

// A consent the customer has started but not yet completed. Single use, 10 minutes.
type PendingConsent record {|
    string state;
    string sub;
    string codeVerifier;
    string expiresAt;
|};

// One stored digest.
type Digest record {|
    string digestId;
    string sub;
    string createdAt;
    string periodStart;
    string periodEnd;
    string currency;
    decimal total;
    int transactionCount;
    // The category totals, as the transactions API returned them (JSON text)
    string categoriesJson;
    string? narrative;
    string status;
|};

// --- Transactions API ---

type CategorySpend record {|
    string category;
    decimal total;
    int count;
|};

type SpendingSummary record {|
    string period_start;
    string period_end;
    int days;
    string currency;
    decimal total;
    int transaction_count;
    CategorySpend[] categories;
|};

// --- Identity provider ---

// The token endpoint's answer.
type TokenResponse record {
    string access_token;
    string? refresh_token = ();
    int? expires_in = ();
    string? scope = ();
};

// The native auth API's answer: either the next step, or the authorization code.
type NativeAuthResponse record {
    string? flowId = ();
    string? flowStatus = ();
    NativeAuthNextStep? nextStep = ();
    NativeAuthData? authData = ();
};

type NativeAuthNextStep record {
    NativeAuthenticator[] authenticators = [];
};

type NativeAuthenticator record {
    string authenticatorId;
    string authenticator;
};

type NativeAuthData record {
    string? code = ();
};

// The parts of a JWT payload this service reads.
type DelegatedClaims record {
    string sub;
    ActorClaim? act = ();
    string? scope = ();
    // DPoP binding: the thumbprint of the key the token is bound to.
    ConfirmationClaim? cnf = ();
};

type ConfirmationClaim record {
    string jkt?;
};

type ActorClaim record {
    string sub;
};

// --- HTTP API ---

type SubscribeRequest record {|
    // Local time of day, `HH:MM`
    string runTime;
    // IANA time zone, for example `Europe/Paris`
    string timeZone;
|};

type SubscriptionUpdate record {|
    string? runTime = ();
    string? timeZone = ();
    boolean? paused = ();
|};

type ConsentLink record {|
    string authorizeUrl;
    string status;
|};

// What the customer (or Saga) sees of a subscription. Never the refresh token.
type SubscriptionView record {|
    string status;
    string runTime;
    string timeZone;
    string createdVia;
    string? lastRunAt;
    string? lastRunStatus;
    string createdAt;
|};

type DigestView record {|
    string digestId;
    string createdAt;
    string periodStart;
    string periodEnd;
    string currency;
    decimal total;
    int transactionCount;
    CategorySpend[] categories;
    string? narrative;
    string status;
|};

// Who is calling the management API, after their token was checked.
type Caller record {|
    string sub;
    // `ui` for the customer's own app token, `chat` for Saga acting for the customer
    string via;
|};

// --- Workflow ---

type DigestRunInput record {|
    string subscriptionKey;
    // `scheduled` or `manual`
    string trigger;
|};

type DigestRunResult record {|
    string outcome;
    string? digestId;
|};
