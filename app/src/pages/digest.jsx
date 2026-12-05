import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useAsgardeo } from "@asgardeo/react";
import { useSnackbar } from "notistack";
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  Container,
  Divider,
  MenuItem,
  Paper,
  TextField,
  Typography,
} from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import LockIcon from "@mui/icons-material/Lock";
import { ROUTES } from "../constants/app-constants";
import {
  DIGEST_AGENT_ORIGIN,
  getDigests,
  getSubscription,
  runNow,
  subscribe,
  unsubscribe,
  updateSubscription,
} from "../api/digest";
import DigestCard from "../components/digest/digest-card";

const GOLD = "#997029";

const PAPER_SX = {
  p: 3,
  mb: 2,
  borderRadius: 0,
  border: "1px solid rgba(0,0,0,.07)",
  borderLeft: `3px solid ${GOLD}`,
  boxShadow: "0 1px 3px rgba(0,0,0,.05), 0 4px 20px rgba(0,0,0,.06)",
};

const BUTTON_SX = { bgcolor: GOLD, "&:hover": { bgcolor: "#7d5c21" }, textTransform: "none" };
const OUTLINE_SX = { color: GOLD, borderColor: GOLD, textTransform: "none" };

/** @type {Record<string, { label: string, color: string, background: string }>} */
const STATUS = {
  active: { label: "Active", color: "#2e7d32", background: "#e8f5e9" },
  paused: { label: "Paused", color: "#8a6d00", background: "#fff8e1" },
  pending_consent: { label: "Waiting for your consent", color: "#555", background: "#f5f5f5" },
  needs_reconsent: { label: "Access expired", color: "#c62828", background: "#ffebee" },
};

const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const TIME_ZONES = /** @type {string[]} */ ((() => {
  try {
    // ES2022 API; the project's type lib targets ES2020.
    return /** @type {any} */ (Intl).supportedValuesOf("timeZone");
  } catch {
    return [localTimeZone];
  }
})());

const DigestPage = () => {
  const navigate = useNavigate();
  const { getAccessToken } = useAsgardeo();
  const { enqueueSnackbar } = useSnackbar();

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(/** @type {string | null} */ (null));
  const [subscription, setSubscription] = useState(
    /** @type {import("../api/digest").Subscription | null} */ (null)
  );
  const [digests, setDigests] = useState(/** @type {import("../api/digest").Digest[]} */ ([]));
  const [runTime, setRunTime] = useState("07:30");
  const [timeZone, setTimeZone] = useState(localTimeZone);
  const popupRef = useRef(/** @type {Window | null} */ (null));

  const showError = useCallback(
    (/** @type {unknown} */ error) => enqueueSnackbar(error instanceof Error ? error.message : String(error), { variant: "error" }),
    [enqueueSnackbar]
  );

  const load = useCallback(async () => {
    try {
      const token = await getAccessToken();
      const current = await getSubscription(token);
      setSubscription(current);
      if (current) {
        setRunTime(current.runTime);
        setTimeZone(current.timeZone);
        setDigests(await getDigests(token));
      } else {
        setDigests([]);
      }
    } catch (error) {
      showError(error);
    } finally {
      setLoading(false);
    }
  }, [getAccessToken, showError]);

  useEffect(() => {
    load();
  }, [load]);

  // The consent popup reports back from the digest agent's own page. Only that origin is
  // trusted; anything else posting to this window is ignored.
  useEffect(() => {
    const handleMessage = (/** @type {MessageEvent} */ event) => {
      if (event.origin !== DIGEST_AGENT_ORIGIN || event.data?.type !== "digest_consent_done") return;
      enqueueSnackbar(String(event.data.message || ""), { variant: event.data.ok ? "success" : "warning" });
      setBusy(null);
      load();
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [enqueueSnackbar, load]);

  /**
   * Runs an action with the customer's token, shows its errors, and reloads.
   * @param {string} name
   * @param {(token: string) => Promise<void>} action
   */
  const act = async (name, action) => {
    setBusy(name);
    try {
      await action(await getAccessToken());
      await load();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(null);
    }
  };

  const handleSetUp = async () => {
    setBusy("consent");
    // Open the popup in the click handler, before any await, so browsers don't block it.
    const popup = window.open("about:blank", "DigestConsent", "width=600,height=700,scrollbars=yes,resizable=yes");
    popupRef.current = popup;
    try {
      const { authorizeUrl } = await subscribe(await getAccessToken(), runTime, timeZone);
      if (popup && !popup.closed) {
        popup.location.href = authorizeUrl;
        // If the customer closes the popup without finishing, stop waiting.
        const watch = setInterval(() => {
          if (popup.closed) {
            clearInterval(watch);
            setBusy((current) => (current === "consent" ? null : current));
            load();
          }
        }, 1000);
      } else {
        window.location.href = authorizeUrl;
      }
      await load();
    } catch (error) {
      popup?.close();
      setBusy(null);
      showError(error);
    }
  };

  const handleRunNow = () =>
    act("run", async (token) => {
      const result = await runNow(token);
      if (result.outcome === "needs_reconsent") {
        enqueueSnackbar("The agent's access has expired: renew it to get digests again.", { variant: "warning" });
      } else if (result.digest) {
        enqueueSnackbar("Your digest is ready.", { variant: "success" });
      }
    });

  const handleStop = () => {
    if (!window.confirm("Stop the daily digest? This deletes your digests and revokes the agent's access.")) return;
    act("stop", async (token) => {
      await unsubscribe(token);
      enqueueSnackbar("The daily digest is stopped and the agent's access is revoked.", { variant: "info" });
    });
  };

  const status = subscription ? STATUS[subscription.status] || STATUS.pending_consent : null;
  const scheduleChanged = subscription && (runTime !== subscription.runTime || timeZone !== subscription.timeZone);
  const canRun = subscription && (subscription.status === "active" || subscription.status === "paused");
  const needsConsent =
    subscription && (subscription.status === "pending_consent" || subscription.status === "needs_reconsent");

  const scheduleFields = (
    <Box sx={{ display: "flex", gap: 2, flexWrap: "wrap", mb: 2 }}>
      <TextField
        label="Every day at"
        type="time"
        size="small"
        value={runTime}
        onChange={(event) => setRunTime(event.target.value)}
        slotProps={{ inputLabel: { shrink: true } }}
      />
      <TextField
        select
        label="Time zone"
        size="small"
        value={timeZone}
        onChange={(event) => setTimeZone(event.target.value)}
        sx={{ minWidth: 240 }}
      >
        {TIME_ZONES.map((zone) => (
          <MenuItem key={zone} value={zone}>{zone}</MenuItem>
        ))}
      </TextField>
    </Box>
  );

  return (
    <section className="about_section layout_padding">
      <Container maxWidth="lg">
        <Box sx={{ display: "flex", alignItems: "center", gap: 2, mb: 3, flexWrap: "wrap" }}>
          <Button
            startIcon={<ArrowBackIcon />}
            onClick={() => navigate(ROUTES.USER_PROFILE)}
            sx={{ color: GOLD, textTransform: "none", "&:hover": { bgcolor: "transparent", textDecoration: "underline" } }}
          >
            Back to Profile
          </Button>
          <Typography
            variant="h5"
            sx={{ color: GOLD, fontWeight: 700, letterSpacing: "0.04em", textTransform: "uppercase", fontSize: "1.1rem" }}
          >
            Daily spending digest
          </Typography>
        </Box>

        {loading ? (
          <CircularProgress sx={{ color: GOLD }} />
        ) : (
          <Box sx={{ display: "flex", gap: 3, alignItems: "flex-start", flexWrap: "wrap" }}>
            <Box sx={{ flex: 2, minWidth: 320 }}>
              <Paper elevation={0} sx={PAPER_SX}>
                {!subscription ? (
                  <>
                    <Typography variant="h6" sx={{ fontWeight: 600, mb: 1 }}>
                      A summary of your week, every day
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                      The Daily Digest agent looks at your last 7 days of spending each day and writes you a
                      short summary, by category. It runs on its own: you don&apos;t need to be signed in.
                    </Typography>
                    {scheduleFields}
                    <Button variant="contained" sx={BUTTON_SX} disabled={busy !== null} onClick={handleSetUp}>
                      {busy === "consent" ? "Waiting for your consent…" : "Set up"}
                    </Button>
                  </>
                ) : (
                  <>
                    <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 1 }}>
                      <Typography variant="h6" sx={{ fontWeight: 600 }}>Your digest</Typography>
                      {status && (
                        <Chip
                          label={status.label}
                          size="small"
                          sx={{ fontWeight: 600, color: status.color, bgcolor: status.background }}
                        />
                      )}
                    </Box>
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                      {needsConsent
                        ? "The agent can't read your spending until you give it access."
                        : `Every day at ${subscription.runTime} (${subscription.timeZone}).`}
                      {subscription.lastRunAt &&
                        ` Last run ${new Date(subscription.lastRunAt).toLocaleString()}.`}
                      {subscription.createdVia === "chat" && " Set up through the chat."}
                    </Typography>
                    {scheduleFields}
                    <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>
                      {needsConsent && (
                        <Button variant="contained" sx={BUTTON_SX} disabled={busy !== null} onClick={handleSetUp}>
                          {busy === "consent" ? "Waiting for your consent…" : "Give access"}
                        </Button>
                      )}
                      {scheduleChanged && (
                        <Button
                          variant="contained"
                          sx={BUTTON_SX}
                          disabled={busy !== null}
                          onClick={() => act("save", async (token) => { await updateSubscription(token, { runTime, timeZone }); })}
                        >
                          Save time
                        </Button>
                      )}
                      {canRun && (
                        <Button variant="outlined" sx={OUTLINE_SX} disabled={busy !== null} onClick={handleRunNow}>
                          {busy === "run" ? "Running…" : "Run now"}
                        </Button>
                      )}
                      {canRun && (
                        <Button
                          variant="outlined"
                          sx={OUTLINE_SX}
                          disabled={busy !== null}
                          onClick={() =>
                            act("pause", async (token) => {
                              await updateSubscription(token, { paused: subscription.status === "active" });
                            })
                          }
                        >
                          {subscription.status === "active" ? "Pause" : "Resume"}
                        </Button>
                      )}
                      <Button
                        variant="text"
                        color="error"
                        sx={{ textTransform: "none" }}
                        disabled={busy !== null}
                        onClick={handleStop}
                      >
                        Stop &amp; revoke access
                      </Button>
                    </Box>
                  </>
                )}
              </Paper>

              {digests.map((digest) => (
                <DigestCard key={digest.digestId} digest={digest} />
              ))}
            </Box>

            <Box sx={{ flex: 1, minWidth: 260 }}>
              <Paper elevation={0} sx={PAPER_SX}>
                <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 1.5 }}>
                  <LockIcon sx={{ color: GOLD, fontSize: 20 }} />
                  <Typography variant="h6" sx={{ fontWeight: 600 }}>What the agent can see</Typography>
                </Box>
                <Divider sx={{ mb: 1.5 }} />
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                  You give the Daily Digest agent access <strong>once</strong>, on the bank&apos;s consent
                  screen. It can then read <strong>only your spending totals by category</strong>: never
                  your individual transactions, merchants or balance, and it can&apos;t move money.
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                  Each day it gets a fresh access token that lasts five minutes, issued to the agent on your
                  behalf. Its long-term permission is stored encrypted, and{" "}
                  <strong>Stop &amp; revoke access</strong> cancels it immediately at WSO2 Identity Platform.
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  Powered by WSO2 Identity Platform &bull; OAuth 2.0 delegated, offline access
                </Typography>
              </Paper>
            </Box>
          </Box>
        )}
      </Container>
    </section>
  );
};

export default DigestPage;
