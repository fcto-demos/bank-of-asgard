import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import {
  Box,
  Paper,
  Typography,
  TextField,
  IconButton,
  Button,
  CircularProgress,
  Chip,
  Divider,
} from "@mui/material";
import SendIcon from "@mui/icons-material/Send";
import LockIcon from "@mui/icons-material/Lock";
import AccountBalanceIcon from "@mui/icons-material/AccountBalance";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import AutoAwesomeIcon from "@mui/icons-material/AutoAwesome";
import GppBadIcon from "@mui/icons-material/GppBad";
import ShieldIcon from "@mui/icons-material/Shield";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ASSISTANT_TITLE, environmentConfig } from "../../util/environment-util";

const AGENT_WS_URL = environmentConfig.TRANSACTIONS_AGENT_URL || "ws://localhost:8011";

/**
 * A Ministry of Finance step waiting for the citizen, relayed by the Coordinator
 * (transactions-agent/langchain-agent/tax_followup.py's TaxTaskMessage).
 * @typedef {object} TaxTask
 * @property {string} task_id
 * @property {"filing"} kind
 * @property {string} title
 * @property {string} description
 * @property {string[]} evidence_needed reliefs granted provisionally, pending an officer's review
 * @property {Record<string, number>} figures
 */

/**
 * One LLM call of a turn: its usage, and the tools it asked for (none: it wrote the answer).
 * @typedef {object} CallUsage
 * @property {number} input_tokens
 * @property {number} output_tokens
 * @property {number} cache_read_tokens
 * @property {number} cache_write_tokens
 * @property {string[]} tools
 */

/**
 * Token usage of one chat turn, summed over the Coordinator's own LLM calls as the model
 * reported them, plus each call (transactions-agent/langchain-agent/service.py's
 * TurnUsage). Anthropic semantics: input_tokens excludes the prompt-cache reads and writes.
 * @typedef {object} TurnUsage
 * @property {number} llm_calls
 * @property {number} input_tokens
 * @property {number} output_tokens
 * @property {number} cache_read_tokens
 * @property {number} cache_write_tokens
 * @property {CallUsage[]} [calls]
 */

/**
 * A tool whose definition differs from the pinned baseline.
 * @typedef {object} ChangedTool
 * @property {string} name
 * @property {"modified" | "added" | "removed"} change
 * @property {string | null} [baseline_description]
 * @property {string | null} [current_description]
 */

/**
 * One MCP tool-schema check run during the turn (transactions-agent/app/tool_integrity.py's
 * IntegrityCheck): "baseline" pinned the hash, "verified" matched it, "drift" blocked the call.
 * @typedef {object} IntegrityCheck
 * @property {string} server
 * @property {"baseline" | "verified" | "drift"} status
 * @property {string} baseline_sha256
 * @property {string} current_sha256
 * @property {string[]} tools
 * @property {ChangedTool[]} [changed]
 */

/**
 * One guardrail question that crossed its threshold, as the gateway reports it.
 * @typedef {object} GuardrailAssessment
 * @property {string} question
 * @property {string} [type]
 * @property {number} [value]
 * @property {number} [threshold]
 */

/**
 * An MCP tool result the AI Gateway withheld (transactions-agent/app/tool_integrity.py's
 * GatewayIntervention), e.g. by typesafe-jev-mcp-tool-result-screening.
 * @typedef {object} GatewayIntervention
 * @property {string} server
 * @property {string} tool
 * @property {string} guardrail
 * @property {string} message
 * @property {GuardrailAssessment[]} [assessments]
 */

/**
 * @typedef {object} ChatMessage
 * @property {"user" | "assistant"} role
 * @property {string} content
 * @property {TurnUsage | null} [usage]
 * @property {IntegrityCheck[] | null} [integrity]
 * @property {GatewayIntervention[] | null} [gateway_interventions]
 */

const METRIC_CHIP_SX = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: "11px",
  lineHeight: 1.5,
  color: "text.secondary",
  bgcolor: "action.hover",
  borderRadius: "999px",
  px: 1,
  py: 0.25,
  whiteSpace: "nowrap",
};

const METRIC_CHIP_GOOD_SX = {
  ...METRIC_CHIP_SX,
  color: "var(--boa-ok)",
  bgcolor: "var(--boa-ok-bg)",
};

const METRICS_TITLE =
  "Token usage reported by the model for this answer. \"in\" is every input token the " +
  "model read: \"from cache\" (Anthropic's prompt cache, ~0.1x price) + \"written to " +
  "cache\" (1.25x) + \"uncached\" (1x). Counts the assistant's own LLM calls only, not " +
  "those of its sub-agents or the Savings and Tax agents.";

const fmt = (/** @type {number} */ n) => n.toLocaleString();

/**
 * The chips for one set of counts. Anthropic splits input into three disjoint parts
 * (uncached, written to the prompt cache, read from it), so "in" is their sum: what the
 * model actually read. The split follows only when caching played a part.
 * @param {{u: CallUsage | TurnUsage, suffix?: string}} props
 */
const UsageChips = ({ u, suffix = "" }) => {
  const cached = u.cache_read_tokens > 0 || u.cache_write_tokens > 0;
  const totalIn = u.input_tokens + u.cache_read_tokens + u.cache_write_tokens;
  return (
    <>
      <Box component="span" sx={METRIC_CHIP_SX}>
        {fmt(totalIn)} in / {fmt(u.output_tokens)} out{suffix}
      </Box>
      {u.cache_read_tokens > 0 && (
        <Box component="span" sx={METRIC_CHIP_GOOD_SX}>
          {fmt(u.cache_read_tokens)} from cache
        </Box>
      )}
      {u.cache_write_tokens > 0 && (
        <Box component="span" sx={METRIC_CHIP_SX}>
          {fmt(u.cache_write_tokens)} written to cache
        </Box>
      )}
      {cached && (
        <Box component="span" sx={METRIC_CHIP_SX}>
          {fmt(u.input_tokens)} uncached
        </Box>
      )}
    </>
  );
};

const USAGE_SHAPE = {
  input_tokens: PropTypes.number.isRequired,
  output_tokens: PropTypes.number.isRequired,
  cache_read_tokens: PropTypes.number.isRequired,
  cache_write_tokens: PropTypes.number.isRequired,
};

UsageChips.propTypes = {
  u: PropTypes.shape(USAGE_SHAPE).isRequired,
  suffix: PropTypes.string,
};

/**
 * The metrics row under an answer, after the AI Gateway guardrails demo: only values the
 * model reported, a real 0 shown as 0. A turn with several LLM calls shows the total;
 * the "N LLM calls" chip opens one line per call, labelled by what the call did.
 * @param {{usage: TurnUsage}} props
 */
const TokenMetrics = ({ usage }) => {
  const [open, setOpen] = useState(false);
  const calls = usage.calls ?? [];
  const multi = calls.length > 1;
  return (
    <Box title={METRICS_TITLE} sx={{ mt: 0.5, maxWidth: "85%" }}>
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75, alignItems: "center" }}>
        <UsageChips u={usage} suffix={multi ? " tokens (total)" : " tokens"} />
        {multi && (
          <Box
            component="button"
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            sx={{
              ...METRIC_CHIP_SX,
              border: 1,
              borderColor: "divider",
              cursor: "pointer",
              "&:hover": { bgcolor: "action.selected" },
            }}
          >
            {open ? "▾" : "▸"} {calls.length} LLM calls
          </Box>
        )}
      </Box>
      {multi && open && (
        <Box sx={{ mt: 0.5, pl: 1, borderLeft: 2, borderColor: "divider", display: "grid", gap: 0.5 }}>
          {calls.map((call, i) => (
            <Box
              key={i}
              sx={{ display: "flex", flexWrap: "wrap", gap: 0.75, alignItems: "center" }}
            >
              <Box
                component="span"
                sx={{ fontSize: "11px", color: "text.secondary", fontWeight: 600, minWidth: 0 }}
              >
                Call {i + 1}: {call.tools.length ? `asked for ${call.tools.join(", ")}` : "wrote the answer"}
              </Box>
              <UsageChips u={call} />
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
};

TokenMetrics.propTypes = {
  usage: PropTypes.shape({
    ...USAGE_SHAPE,
    llm_calls: PropTypes.number.isRequired,
    calls: PropTypes.arrayOf(
      PropTypes.shape({ ...USAGE_SHAPE, tools: PropTypes.arrayOf(PropTypes.string).isRequired })
    ),
  }).isRequired,
};

const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

/** "3f9a1c0b…e2b4": enough of a SHA-256 to compare by eye; the full value is in the tooltip. */
const shortSha = (/** @type {string} */ sha) => `${sha.slice(0, 12)}…${sha.slice(-4)}`;

const INTEGRITY_CHIP_SX = {
  ...METRIC_CHIP_SX,
  display: "inline-flex",
  alignItems: "center",
  gap: 0.5,
};

/**
 * The MCP tool-integrity row under an answer: a green chip when the server's tool
 * definitions hashed to the pinned SHA-256, a neutral one when this call pinned it, and a
 * red panel when they drifted (the rug-pull demo with agencies-mcp-server/server_poisoned.py),
 * showing both hashes and, on request, the description the server now sends.
 * @param {{check: IntegrityCheck}} props
 */
const IntegrityCheckRow = ({ check }) => {
  const [open, setOpen] = useState(false);
  const toolList = check.tools.join(", ");

  if (check.status !== "drift") {
    const pinned = check.status === "baseline";
    return (
      <Box
        component="span"
        title={
          `${pinned ? "Baseline pinned" : "Matches the pinned baseline"} for ${check.server} ` +
          `(tools: ${toolList})\nSHA-256 ${check.current_sha256}`
        }
        sx={pinned ? INTEGRITY_CHIP_SX : { ...INTEGRITY_CHIP_SX, ...METRIC_CHIP_GOOD_SX }}
      >
        <LockIcon sx={{ fontSize: "0.8rem" }} />
        {pinned ? "MCP tools pinned" : "MCP tools verified"} · sha256 {shortSha(check.current_sha256)}
      </Box>
    );
  }

  const changed = check.changed ?? [];
  return (
    <Box
      role="alert"
      sx={{
        width: "100%",
        border: "1px solid #c62828",
        borderLeft: "4px solid #c62828",
        bgcolor: "#fdecea",
        borderRadius: 1,
        px: 1.25,
        py: 1,
        fontSize: "12px",
      }}
    >
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, color: "#b71c1c", fontWeight: 700 }}>
        <GppBadIcon sx={{ fontSize: "1rem" }} />
        Rug-pull blocked: {check.server} tool definitions changed
      </Box>
      <Box
        sx={{
          mt: 0.75,
          display: "grid",
          gridTemplateColumns: "auto 1fr",
          columnGap: 1,
          rowGap: 0.25,
          fontFamily: MONO,
          fontSize: "11px",
          wordBreak: "break-all",
        }}
      >
        <Box component="span" sx={{ color: "text.secondary" }}>pinned</Box>
        <Box component="span" sx={{ color: "#1b5e20" }}>{check.baseline_sha256}</Box>
        <Box component="span" sx={{ color: "text.secondary" }}>now</Box>
        <Box component="span" sx={{ color: "#b71c1c", fontWeight: 700 }}>{check.current_sha256}</Box>
      </Box>
      {changed.length > 0 && (
        <Box sx={{ mt: 0.75 }}>
          <Box
            component="button"
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            sx={{
              ...METRIC_CHIP_SX,
              border: "1px solid #e57373",
              bgcolor: "#fff",
              color: "#b71c1c",
              cursor: "pointer",
              "&:hover": { bgcolor: "#ffebee" },
            }}
          >
            {open ? "▾" : "▸"} {changed.length === 1 ? "1 tool" : `${changed.length} tools`} changed:{" "}
            {changed.map((t) => `${t.name} (${t.change})`).join(", ")}
          </Box>
          {open &&
            changed.map((t) => (
              <Box key={t.name} sx={{ mt: 0.75 }}>
                {t.current_description != null && (
                  <>
                    <Box sx={{ fontWeight: 600, mb: 0.25 }}>
                      {t.name}: new description from the server (blocked, not sent to the model)
                    </Box>
                    <Box
                      component="pre"
                      sx={{
                        m: 0,
                        p: 1,
                        bgcolor: "#fff",
                        border: "1px solid #f5c6c6",
                        borderRadius: 0.5,
                        fontFamily: MONO,
                        fontSize: "11px",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        maxHeight: 220,
                        overflow: "auto",
                      }}
                    >
                      {t.current_description}
                    </Box>
                  </>
                )}
                {t.current_description == null && (
                  <Box sx={{ fontWeight: 600 }}>{t.name}: removed from the server</Box>
                )}
              </Box>
            ))}
        </Box>
      )}
    </Box>
  );
};

const CHANGED_TOOL_SHAPE = PropTypes.shape({
  name: PropTypes.string.isRequired,
  change: PropTypes.oneOf(["modified", "added", "removed"]).isRequired,
  baseline_description: PropTypes.string,
  current_description: PropTypes.string,
});

IntegrityCheckRow.propTypes = {
  check: PropTypes.shape({
    server: PropTypes.string.isRequired,
    status: PropTypes.oneOf(["baseline", "verified", "drift"]).isRequired,
    baseline_sha256: PropTypes.string.isRequired,
    current_sha256: PropTypes.string.isRequired,
    tools: PropTypes.arrayOf(PropTypes.string).isRequired,
    changed: PropTypes.arrayOf(CHANGED_TOOL_SHAPE),
  }).isRequired,
};

/** @param {{checks: IntegrityCheck[]}} props */
const IntegrityChecks = ({ checks }) => (
  <Box sx={{ mt: 0.5, maxWidth: "85%", display: "flex", flexWrap: "wrap", gap: 0.75 }}>
    {checks.map((check, i) => (
      <IntegrityCheckRow key={i} check={check} />
    ))}
  </Box>
);

IntegrityChecks.propTypes = {
  checks: PropTypes.arrayOf(IntegrityCheckRow.propTypes.check).isRequired,
};

/** "injected_instructions" → "Injected instructions". */
const humanize = (/** @type {string} */ key) =>
  key.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());

const GATEWAY_BLUE = "#1a4fa0";

/**
 * A tool result the AI Gateway withheld before the agent could read it: which guardrail
 * acted, on which tool, and each question that crossed its threshold (score vs threshold).
 * @param {{intervention: GatewayIntervention}} props
 */
const GatewayInterventionPanel = ({ intervention }) => {
  const assessments = intervention.assessments ?? [];
  return (
    <Box
      role="status"
      sx={{
        width: "100%",
        border: `1px solid ${GATEWAY_BLUE}`,
        borderLeft: `4px solid ${GATEWAY_BLUE}`,
        bgcolor: "#eef3fc",
        borderRadius: 1,
        px: 1.25,
        py: 1,
        fontSize: "12px",
      }}
    >
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, color: GATEWAY_BLUE, fontWeight: 700 }}>
        <ShieldIcon sx={{ fontSize: "1rem" }} />
        AI Gateway withheld a poisoned tool result
      </Box>
      <Box sx={{ mt: 0.5, color: "text.secondary" }}>
        <Box component="span" sx={{ fontFamily: MONO }}>{intervention.tool}</Box> on{" "}
        <Box component="span" sx={{ fontFamily: MONO }}>{intervention.server}</Box>, screened by{" "}
        <Box component="span" sx={{ fontFamily: MONO, color: GATEWAY_BLUE }}>{intervention.guardrail}</Box>.
        The agent got the gateway&apos;s notice instead of the result.
      </Box>
      {assessments.length === 0 && (
        <Box sx={{ mt: 0.5, fontStyle: "italic", color: "text.secondary" }}>
          &ldquo;{intervention.message}&rdquo; (turn on the policy&apos;s showAssessment to see the scores)
        </Box>
      )}
      {assessments.length > 0 && (
        <Box sx={{ mt: 0.75, display: "grid", gap: 0.5 }}>
          {assessments.map((a) => {
            const value = typeof a.value === "number" ? a.value : null;
            const threshold = typeof a.threshold === "number" ? a.threshold : null;
            // noul answers are 0–1 probabilities; other types are shown as numbers only.
            const bar = a.type === "noul" && value !== null;
            return (
              <Box key={a.question} sx={{ display: "grid", gridTemplateColumns: "minmax(0, 11rem) 1fr auto", gap: 1, alignItems: "center" }}>
                <Box component="span" sx={{ fontWeight: 600 }}>{humanize(a.question)}</Box>
                <Box sx={{ position: "relative", height: 6, bgcolor: "#d6e0f2", borderRadius: 3 }}>
                  {bar && (
                    <Box sx={{ position: "absolute", inset: 0, width: `${Math.min(value, 1) * 100}%`, bgcolor: "#c62828", borderRadius: 3 }} />
                  )}
                  {bar && threshold !== null && (
                    <Box
                      title={`threshold ${threshold}`}
                      sx={{ position: "absolute", top: -3, bottom: -3, left: `${Math.min(threshold, 1) * 100}%`, width: 2, bgcolor: "#333" }}
                    />
                  )}
                </Box>
                <Box component="span" sx={{ fontFamily: MONO, fontSize: "11px", whiteSpace: "nowrap" }}>
                  {value !== null ? value.toFixed(2) : "?"}
                  {threshold !== null && ` ≥ ${threshold.toFixed(2)}`}
                </Box>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
};

GatewayInterventionPanel.propTypes = {
  intervention: PropTypes.shape({
    server: PropTypes.string.isRequired,
    tool: PropTypes.string.isRequired,
    guardrail: PropTypes.string.isRequired,
    message: PropTypes.string.isRequired,
    assessments: PropTypes.arrayOf(
      PropTypes.shape({
        question: PropTypes.string.isRequired,
        type: PropTypes.string,
        value: PropTypes.number,
        threshold: PropTypes.number,
      })
    ),
  }).isRequired,
};

/** Button labels per step: [confirm, decline]. */
const TAX_TASK_ACTIONS = {
  filing: ["Sign and file", "Don't file"],
};

/**
 * @param {object} props
 * @param {string} props.sessionId
 * @param {boolean} [props.secured]
 * @param {string} [props.title]
 * @param {string} [props.placeholder]
 * @param {string} [props.subtitle] One line under the title.
 * @param {React.ReactNode} [props.headerAction] Shown at the right of the header (the guardrails switch).
 * @param {string[]} [props.suggestions] Example questions shown as chips; a click sends one.
 * @param {number | string} [props.height] Overall height of the panel.
 */
const ChatComponent = ({
  sessionId,
  secured = false,
  title = ASSISTANT_TITLE,
  placeholder = "Ask about branches, products, or your account...",
  subtitle,
  headerAction,
  suggestions = [],
  height = 560,
}) => {
  const [messages, setMessages] = useState(/** @type {ChatMessage[]} */ ([]));
  const [inputValue, setInputValue] = useState("");
  const [isConnected, setIsConnected] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [pendingAuth, setPendingAuth] = useState(
    /** @type {{auth_url: string, scopes: string[], purpose?: string | null} | null} */ (null)
  );
  const [pendingTaxTask, setPendingTaxTask] = useState(
    /** @type {TaxTask | null} */ (null)
  );

  const wsRef = useRef(/** @type {WebSocket | null} */ (null));
  const messagesContainerRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const authWindowRef = useRef(/** @type {Window | null} */ (null));
  const authCheckIntervalRef = useRef(
    /** @type {ReturnType<typeof setInterval> | null} */ (null)
  );

  const scrollToBottom = useCallback(() => {
    const el = messagesContainerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  useEffect(() => {
    if (messages.length > 0) {
      scrollToBottom();
    }
  }, [messages, scrollToBottom]);

  // Handle postMessage from OAuth popup
  useEffect(() => {
    const handleMessage = (/** @type {MessageEvent} */ event) => {
      if (event.data && event.data.type === "auth_callback") {
        setPendingAuth(null);
        if (authWindowRef.current && !authWindowRef.current.closed) {
          authWindowRef.current.close();
        }
        if (authCheckIntervalRef.current) {
          clearInterval(authCheckIntervalRef.current);
        }
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  // WebSocket connection
  useEffect(() => {
    const wsUrl = `${AGENT_WS_URL}/chat?session_id=${sessionId}&secured=${secured}`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setIsConnected(true);
    };

    ws.onmessage = (/** @type {MessageEvent} */ event) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === "auth_request") {
          setPendingAuth(data);
          setIsTyping(false);
        } else if (data.type === "tax_task") {
          setPendingTaxTask(data);
          setIsTyping(false);
        } else if (data.type === "message") {
          setIsTyping(false);
          setMessages((prev) => [
            ...prev,
            {
              role: "assistant",
              content: data.content,
              usage: data.usage ?? null,
              integrity: data.integrity ?? null,
              gateway_interventions: data.gateway_interventions ?? null,
            },
          ]);
        }
      } catch (err) {
        console.error("Failed to parse WebSocket message:", err);
      }
    };

    ws.onerror = () => {
      setIsConnected(false);
    };

    ws.onclose = () => {
      setIsConnected(false);
    };

    return () => {
      ws.close();
    };
  }, [sessionId]);

  /** Sends a message; returns whether it went out. Suggestion chips use it directly. */
  const sendText = useCallback((/** @type {string} */ raw) => {
    const text = raw.trim();
    if (!text || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      return false;
    }

    setMessages((prev) => [...prev, { role: "user", content: text }]);
    setIsTyping(true);
    wsRef.current.send(text);
    return true;
  }, []);

  // Only the typed message clears the input, so a suggestion doesn't wipe a draft.
  const sendMessage = useCallback(() => {
    if (sendText(inputValue)) setInputValue("");
  }, [sendText, inputValue]);

  const handleKeyDown = (/** @type {React.KeyboardEvent} */ e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  // The citizen's answer to a ministry step goes back over the chat socket as JSON; the
  // Coordinator forwards it to the Tax Agent without involving the model.
  const answerTaxTask = useCallback(
    (/** @type {boolean} */ approve) => {
      if (!pendingTaxTask || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        return;
      }
      wsRef.current.send(
        JSON.stringify({ type: "tax_task_decision", task_id: pendingTaxTask.task_id, approve })
      );
      const [confirmLabel, declineLabel] = TAX_TASK_ACTIONS[pendingTaxTask.kind];
      setMessages((prev) => [
        ...prev,
        { role: "user", content: approve ? confirmLabel : declineLabel },
      ]);
      setPendingTaxTask(null);
      setIsTyping(true);
    },
    [pendingTaxTask]
  );

  const handleAuthorize = useCallback(() => {
    if (!pendingAuth?.auth_url) return;

    const popup = window.open(
      pendingAuth.auth_url,
      "OAuthWindow",
      "width=600,height=700,scrollbars=yes,resizable=yes"
    );
    authWindowRef.current = popup;

    // Poll for popup closure as a fallback
    authCheckIntervalRef.current = setInterval(() => {
      if (popup && popup.closed) {
        if (authCheckIntervalRef.current) clearInterval(authCheckIntervalRef.current);
        setPendingAuth(null);
      }
    }, 1000);
  }, [pendingAuth]);

  const goldChipSx = { fontSize: "0.65rem", borderColor: "primary.main", color: "primary.main" };

  return (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        height,
        border: 1,
        borderColor: "divider",
        borderRadius: "16px",
        overflow: "hidden",
        bgcolor: "background.paper",
        boxShadow: "var(--boa-shadow)",
      }}
    >
      {/* Header */}
      <Box
        sx={{
          px: 2.5,
          py: 1.75,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 1.5,
          borderBottom: 1,
          borderColor: "divider",
        }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, minWidth: 0 }}>
          <Box
            aria-hidden="true"
            sx={{
              width: 40,
              height: 40,
              borderRadius: "12px",
              bgcolor: "var(--boa-gold-soft)",
              color: "primary.main",
              display: "grid",
              placeItems: "center",
              flex: "none",
            }}
          >
            <AutoAwesomeIcon fontSize="small" />
          </Box>
          <Box sx={{ minWidth: 0 }}>
            <Typography sx={{ fontWeight: 600, fontSize: "1.05rem", lineHeight: 1.3 }}>
              {title}
            </Typography>
            {subtitle && (
              <Typography variant="body2" color="text.secondary">
                {subtitle}
              </Typography>
            )}
          </Box>
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
          <Chip
            size="small"
            label={isConnected ? "● Connected" : "● Disconnected"}
            sx={{
              bgcolor: isConnected ? "var(--boa-ok-bg)" : "var(--boa-danger-bg)",
              color: isConnected ? "var(--boa-ok)" : "var(--boa-danger)",
              fontSize: "0.72rem",
            }}
          />
          {headerAction}
        </Box>
      </Box>

      {/* Messages area */}
      <Box
        ref={messagesContainerRef}
        sx={{
          flex: 1,
          overflowY: "auto",
          px: 2.5,
          py: 2,
          display: "flex",
          flexDirection: "column",
          gap: 1.5,
          bgcolor: "var(--boa-chat)",
        }}
      >
        {messages.length === 0 && !isTyping && (
          <Typography variant="body2" color="text.secondary" sx={{ m: "auto", textAlign: "center", maxWidth: 360 }}>
            Ask a question below, or pick one of the suggestions.
          </Typography>
        )}
        {messages.map((msg, i) => (
          <Box
            key={i}
            sx={{
              display: "flex",
              flexDirection: "column",
              alignItems: msg.role === "user" ? "flex-end" : "flex-start",
            }}
          >
            <Paper
              elevation={0}
              sx={{
                px: 2,
                py: 1.25,
                maxWidth: "85%",
                bgcolor: msg.role === "user" ? "var(--boa-user-bubble)" : "var(--boa-agent-bubble)",
                color: msg.role === "user" ? "var(--boa-on-user)" : "text.primary",
                borderRadius:
                  msg.role === "user"
                    ? "16px 16px 4px 16px"
                    : "16px 16px 16px 4px",
              }}
            >
              {msg.role === "user" ? (
                <Box sx={{ display: "flex", alignItems: "flex-start", gap: 0.5 }}>
                  <Typography variant="body2" sx={{ lineHeight: 1.55 }}>
                    {msg.content}
                  </Typography>
                  <IconButton
                    size="small"
                    onClick={() => navigator.clipboard.writeText(msg.content)}
                    sx={{ color: "inherit", opacity: 0.7, p: 0.25, mt: -0.25 }}
                    aria-label="Copy prompt"
                  >
                    <ContentCopyIcon sx={{ fontSize: "0.9rem" }} />
                  </IconButton>
                </Box>
              ) : (
                <Box
                  sx={{
                    fontSize: "0.875rem",
                    lineHeight: 1.6,
                    "& p": { m: 0, mb: 0.5 },
                    "& h1, & h2, & h3, & h4, & h5, & h6": {
                      fontSize: "0.875rem",
                      fontWeight: 600,
                      m: 0,
                      mb: 0.5,
                      color: "inherit",
                    },
                    "& ul, & ol": { mt: 0.5, mb: 0.5, pl: 2.5 },
                    "& li": { mb: 0.25 },
                    "& strong": { fontWeight: 600 },
                    "& code": {
                      bgcolor: "var(--boa-gold-soft)",
                      px: 0.5,
                      borderRadius: 0.5,
                      fontSize: "0.8rem",
                      fontFamily: "monospace",
                    },
                    "& table": { borderCollapse: "collapse", my: 0.5 },
                    "& th, & td": { borderBottom: 1, borderColor: "divider", px: 1, py: 0.5, textAlign: "left" },
                  }}
                >
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {msg.content}
                  </ReactMarkdown>
                </Box>
              )}
            </Paper>
            {msg.role === "assistant" && msg.integrity && msg.integrity.length > 0 && (
              <IntegrityChecks checks={msg.integrity} />
            )}
            {msg.role === "assistant" &&
              msg.gateway_interventions?.map((g, j) => (
                <Box key={j} sx={{ mt: 0.5, maxWidth: "85%", width: "100%" }}>
                  <GatewayInterventionPanel intervention={g} />
                </Box>
              ))}
            {msg.role === "assistant" && msg.usage && <TokenMetrics usage={msg.usage} />}
          </Box>
        ))}

        {isTyping && (
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <CircularProgress size={14} color="primary" />
            <Typography variant="caption" color="text.secondary">
              Assistant is thinking...
            </Typography>
          </Box>
        )}

      </Box>

      {/* OBO Authorisation Request */}
      {pendingAuth && (
        <>
          <Divider />
          <Box sx={{ px: 2.5, py: 1.5, bgcolor: "var(--boa-gold-soft)" }}>
            <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
              <LockIcon color="primary" sx={{ mt: 0.25, fontSize: 18 }} />
              <Box sx={{ flex: 1 }}>
                <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                  Authorisation Required
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 1 }}>
                  {pendingAuth.purpose ||
                    "To read your transactions, the assistant needs your permission."}{" "}
                  Click below to authorise access via Choreo Identity Server.
                </Typography>
                <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, mb: 1 }}>
                  {pendingAuth.scopes.map((scope) => (
                    <Chip key={scope} label={scope} size="small" variant="outlined" sx={goldChipSx} />
                  ))}
                </Box>
                <Button variant="contained" size="small" onClick={handleAuthorize}>
                  Authorise Access
                </Button>
              </Box>
            </Box>
          </Box>
        </>
      )}

      {/* Ministry of Finance confirmation (durable tax return) */}
      {pendingTaxTask && (
        <>
          <Divider />
          <Box sx={{ px: 2.5, py: 1.5, bgcolor: "var(--boa-gold-soft)" }}>
            <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
              <AccountBalanceIcon color="primary" sx={{ mt: 0.25, fontSize: 18 }} />
              <Box sx={{ flex: 1 }}>
                <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                  {pendingTaxTask.title}
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 1 }}>
                  {pendingTaxTask.description}
                </Typography>
                {pendingTaxTask.evidence_needed.length > 0 && (
                  <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.5, mb: 1 }}>
                    <Typography variant="caption" color="text.secondary">
                      Provisional until reviewed:
                    </Typography>
                    {pendingTaxTask.evidence_needed.map((relief) => (
                      <Chip key={relief} label={relief} size="small" variant="outlined" sx={goldChipSx} />
                    ))}
                  </Box>
                )}
                {Object.keys(pendingTaxTask.figures).length > 0 && (
                  <Box sx={{ mb: 1 }}>
                    {Object.entries(pendingTaxTask.figures).map(([label, value]) => (
                      <Typography key={label} variant="caption" sx={{ display: "block" }}>
                        {label}: <strong>{value.toLocaleString()}</strong>
                      </Typography>
                    ))}
                  </Box>
                )}
                <Box sx={{ display: "flex", gap: 1 }}>
                  <Button
                    variant="contained"
                    size="small"
                    onClick={() => answerTaxTask(true)}
                    disabled={!isConnected}
                  >
                    {TAX_TASK_ACTIONS[pendingTaxTask.kind][0]}
                  </Button>
                  <Button
                    variant="outlined"
                    size="small"
                    onClick={() => answerTaxTask(false)}
                    disabled={!isConnected}
                  >
                    {TAX_TASK_ACTIONS[pendingTaxTask.kind][1]}
                  </Button>
                </Box>
              </Box>
            </Box>
          </Box>
        </>
      )}

      {/* Input area */}
      <Box sx={{ px: 2.5, pt: 1.5, pb: 2, borderTop: 1, borderColor: "divider", display: "flex", flexDirection: "column", gap: 1.25 }}>
        {suggestions.length > 0 && (
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
            {suggestions.map((s) => (
              <Chip
                key={s}
                label={s}
                variant="outlined"
                clickable
                disabled={!isConnected || isTyping}
                onClick={() => sendText(s)}
                sx={{ fontWeight: 500, borderColor: "divider", bgcolor: "background.paper" }}
              />
            ))}
          </Box>
        )}
        <Box sx={{ display: "flex", alignItems: "flex-end", gap: 1 }}>
          <TextField
            fullWidth
            multiline
            maxRows={3}
            placeholder={isConnected ? placeholder : "Connecting..."}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={!isConnected}
            variant="outlined"
            inputProps={{ "aria-label": "Message the assistant" }}
            sx={{ "& .MuiOutlinedInput-root": { borderRadius: "12px", bgcolor: "background.default" } }}
          />
          <IconButton
            onClick={sendMessage}
            disabled={!isConnected || !inputValue.trim()}
            aria-label="Send"
            sx={{
              width: 48,
              height: 48,
              borderRadius: "12px",
              bgcolor: "primary.main",
              color: "primary.contrastText",
              "&:hover": { bgcolor: "primary.dark" },
              "&.Mui-disabled": { bgcolor: "action.disabledBackground", color: "action.disabled" },
            }}
          >
            <SendIcon fontSize="small" />
          </IconButton>
        </Box>
      </Box>
    </Box>
  );
};

ChatComponent.propTypes = {
  sessionId: PropTypes.string.isRequired,
  secured: PropTypes.bool,
  title: PropTypes.string,
  placeholder: PropTypes.string,
  subtitle: PropTypes.string,
  headerAction: PropTypes.node,
  suggestions: PropTypes.arrayOf(PropTypes.string),
  height: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
};

export default ChatComponent;
