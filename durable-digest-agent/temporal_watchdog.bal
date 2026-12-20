import ballerina/jballerina.java;
import ballerina/lang.runtime;
import ballerina/log;
import ballerina/workflow;

// Exits the agent when it loses Temporal. The workflow worker does not give up on its own: once
// the server is gone, its pollers retry forever and log a warning every second, while the agent
// still looks healthy on its port. Every WATCHDOG_INTERVAL_SECONDS the watchdog asks Temporal for
// the status of an instance that never exists. A reachable server answers "not found" at once;
// an unreachable one surfaces as a different error, after the client's own retries (about a
// minute), so a quick Temporal restart does not trip it. Then the agent logs why and exits
// with status 1, for the demo scripts or a supervisor to restart it once Temporal is back.

const decimal WATCHDOG_INTERVAL_SECONDS = 30;
const string WATCHDOG_PROBE_ID = "temporal-watchdog-probe";

function startTemporalWatchdog() {
    _ = start watchTemporal();
}

isolated function watchTemporal() {
    while true {
        runtime:sleep(WATCHDOG_INTERVAL_SECONDS);
        workflow:InstanceStatus|error probe = workflow:getStatus(WATCHDOG_PROBE_ID);
        if probe is error && probe !is workflow:InstanceNotFoundError {
            log:printError("Lost the connection to Temporal: exiting. Start Temporal, then restart this agent.",
                    'error = probe);
            exitProcess(1);
        }
    }
}

isolated function exitProcess(int status) = @java:Method {
    'class: "java.lang.System",
    name: "exit",
    paramTypes: ["int"]
} external;
