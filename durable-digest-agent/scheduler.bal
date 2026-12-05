import ballerina/log;
import ballerina/task;
import ballerina/time;
import ballerina/workflow;

// The daily schedule. ballerina/workflow has no Temporal Schedules, so a one-minute ticker reads
// the registry and starts each customer's run once their local time passes their chosen time.
// The registry is the source of truth: changing the time or pausing is a row update, and a
// service that was down at run time catches up when it comes back, the same day.
//
// A run is started at most once per customer per day, twice guarded: claimScheduledRun only
// succeeds for the first caller of the day, and the run's ID carries the date, so Temporal
// refuses a duplicate as well.

const decimal TICK_SECONDS = 60;

isolated class DigestTicker {
    *task:Job;

    public isolated function execute() {
        Subscription[]|error subscriptions = activeSubscriptions();
        if subscriptions is error {
            log:printError("Could not read the subscriptions", 'error = subscriptions);
            return;
        }
        time:Utc now = time:utcNow();
        foreach Subscription subscription in subscriptions {
            error? started = startIfDue(subscription, now);
            if started is error {
                log:printError("Could not start a digest run", subscriptionKey = subscription.subscriptionKey,
                        'error = started);
            }
        }
    }
}

isolated function startIfDue(Subscription subscription, time:Utc now) returns error? {
    time:Civil localNow = check localTime(subscription.timeZone, now);
    string localDate = string `${localNow.year}-${twoDigits(localNow.month)}-${twoDigits(localNow.day)}`;
    string localClock = string `${twoDigits(localNow.hour)}:${twoDigits(localNow.minute)}`;
    if localClock < subscription.runTime || subscription.lastRunDate == localDate {
        return;
    }
    if !check claimScheduledRun(subscription.sub, localDate) {
        return;
    }
    string runId = string `digest-${subscription.subscriptionKey}-${localDate}`;
    DigestRunInput input = {subscriptionKey: subscription.subscriptionKey, trigger: "scheduled"};
    string|error instanceId = workflow:runWithId(digestRun, runId, input,
            ifRunning = workflow:USE_EXISTING, ifClosed = workflow:REJECT_DUPLICATE);
    if instanceId is workflow:InstanceAlreadyExistsError {
        return;
    }
    _ = check instanceId;
    log:printInfo("Daily digest started", runId = runId);
}

isolated function localTime(string timeZone, time:Utc now) returns time:Civil|error {
    time:Zone? zone = time:getZone(timeZone);
    if zone is () {
        return error(string `Unknown time zone ${timeZone}`);
    }
    return zone.utcToCivil(now);
}

isolated function twoDigits(int value) returns string => value < 10 ? string `0${value}` : value.toString();

function startTicker() returns error? {
    _ = check task:scheduleJobRecurByFrequency(new DigestTicker(), TICK_SECONDS,
            taskPolicy = {errorPolicy: task:LOG_AND_CONTINUE, waitingPolicy: task:IGNORE});
}
