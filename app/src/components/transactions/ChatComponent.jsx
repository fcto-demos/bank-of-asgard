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
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ASSISTANT_TITLE, environmentConfig } from "../../util/environment-util";

const GOLD = "#997029";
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
 * @typedef {object} ChatMessage
 * @property {"user" | "assistant"} role
 * @property {string} content
 * @property {TurnUsage | null} [usage]
 */

const METRIC_CHIP_SX = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: "11px",
  lineHeight: 1.5,
  color: "text.secondary",
  bgcolor: "#f0f0f0",
  borderRadius: "999px",
  px: 1,
  py: 0.25,
  whiteSpace: "nowrap",
};

const METRIC_CHIP_GOOD_SX = {
  ...METRIC_CHIP_SX,
  color: "#1b5e20",
  bgcolor: "rgba(46, 125, 50, 0.16)",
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
              border: "1px solid #d0d0d0",
              cursor: "pointer",
              "&:hover": { bgcolor: "#e6e6e6" },
            }}
          >
            {open ? "▾" : "▸"} {calls.length} LLM calls
          </Box>
        )}
      </Box>
      {multi && open && (
        <Box sx={{ mt: 0.5, pl: 1, borderLeft: "2px solid #e0e0e0", display: "grid", gap: 0.5 }}>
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
 */
const ChatComponent = ({
  sessionId,
  secured = false,
  title = ASSISTANT_TITLE,
  placeholder = "Ask about branches, products, or your account...",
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
            { role: "assistant", content: data.content, usage: data.usage ?? null },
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

  const sendMessage = useCallback(() => {
    const text = inputValue.trim();
    if (!text || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      return;
    }

    setMessages((prev) => [...prev, { role: "user", content: text }]);
    setInputValue("");
    setIsTyping(true);
    wsRef.current.send(text);
  }, [inputValue]);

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

  return (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        height: "520px",
        border: `1px solid ${GOLD}`,
        borderRadius: 1,
        overflow: "hidden",
        bgcolor: "#fff",
      }}
    >
      {/* Header */}
      <Box
        sx={{
          bgcolor: GOLD,
          px: 2,
          py: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Typography variant="subtitle1" sx={{ color: "#fff", fontWeight: 600 }}>
          {title}
        </Typography>
        <Chip
          size="small"
          label={isConnected ? "Connected" : "Disconnected"}
          sx={{
            bgcolor: isConnected ? "#2e7d32" : "#c62828",
            color: "#fff",
            fontSize: "0.7rem",
            height: 20,
          }}
        />
      </Box>

      {/* Messages area */}
      <Box
        ref={messagesContainerRef}
        sx={{
          flex: 1,
          overflowY: "auto",
          px: 2,
          py: 1.5,
          display: "flex",
          flexDirection: "column",
          gap: 1,
        }}
      >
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
                px: 1.5,
                py: 1,
                maxWidth: "85%",
                bgcolor: msg.role === "user" ? GOLD : "#f5f5f5",
                color: msg.role === "user" ? "#fff" : "#1c1c1c",
                borderRadius:
                  msg.role === "user"
                    ? "12px 12px 2px 12px"
                    : "12px 12px 12px 2px",
              }}
            >
              {msg.role === "user" ? (
                <Box sx={{ display: "flex", alignItems: "flex-start", gap: 0.5 }}>
                  <Typography variant="body2" sx={{ lineHeight: 1.5 }}>
                    {msg.content}
                  </Typography>
                  <IconButton
                    size="small"
                    onClick={() => navigator.clipboard.writeText(msg.content)}
                    sx={{ color: "#fff", p: 0.25, mt: -0.25 }}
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
                    },
                    "& ul, & ol": { mt: 0.5, mb: 0.5, pl: 2.5 },
                    "& li": { mb: 0.25 },
                    "& strong": { fontWeight: 600 },
                    "& code": {
                      bgcolor: "#e0e0e0",
                      px: 0.5,
                      borderRadius: 0.5,
                      fontSize: "0.8rem",
                      fontFamily: "monospace",
                    },
                  }}
                >
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {msg.content}
                  </ReactMarkdown>
                </Box>
              )}
            </Paper>
            {msg.role === "assistant" && msg.usage && <TokenMetrics usage={msg.usage} />}
          </Box>
        ))}

        {isTyping && (
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <CircularProgress size={14} sx={{ color: GOLD }} />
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
          <Box sx={{ px: 2, py: 1.5, bgcolor: "#fffde7" }}>
            <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
              <LockIcon sx={{ color: GOLD, mt: 0.25, fontSize: 18 }} />
              <Box sx={{ flex: 1 }}>
                <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                  Authorisation Required
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 1 }}>
                  {pendingAuth.purpose ||
                    "To read your transactions, the assistant needs your permission."}{" "}
                  Click below to authorise access via WSO2 Identity Platform.
                </Typography>
                <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, mb: 1 }}>
                  {pendingAuth.scopes.map((scope) => (
                    <Chip
                      key={scope}
                      label={scope}
                      size="small"
                      variant="outlined"
                      sx={{ fontSize: "0.65rem", borderColor: GOLD, color: GOLD }}
                    />
                  ))}
                </Box>
                <Button
                  variant="contained"
                  size="small"
                  onClick={handleAuthorize}
                  sx={{
                    bgcolor: GOLD,
                    "&:hover": { bgcolor: "#7a5a20" },
                    textTransform: "none",
                    fontWeight: 600,
                  }}
                >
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
          <Box sx={{ px: 2, py: 1.5, bgcolor: "#fffde7" }}>
            <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
              <AccountBalanceIcon sx={{ color: GOLD, mt: 0.25, fontSize: 18 }} />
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
                      <Chip
                        key={relief}
                        label={relief}
                        size="small"
                        variant="outlined"
                        sx={{ fontSize: "0.65rem", borderColor: GOLD, color: GOLD }}
                      />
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
                    sx={{
                      bgcolor: GOLD,
                      "&:hover": { bgcolor: "#7a5a20" },
                      textTransform: "none",
                      fontWeight: 600,
                    }}
                  >
                    {TAX_TASK_ACTIONS[pendingTaxTask.kind][0]}
                  </Button>
                  <Button
                    variant="outlined"
                    size="small"
                    onClick={() => answerTaxTask(false)}
                    disabled={!isConnected}
                    sx={{
                      borderColor: GOLD,
                      color: GOLD,
                      "&:hover": { borderColor: "#7a5a20" },
                      textTransform: "none",
                      fontWeight: 600,
                    }}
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
      <Divider />
      <Box sx={{ px: 1.5, py: 1, display: "flex", alignItems: "flex-end", gap: 1 }}>
        <TextField
          fullWidth
          multiline
          maxRows={3}
          size="small"
          placeholder={isConnected ? placeholder : "Connecting..."}
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={!isConnected}
          variant="outlined"
          sx={{
            "& .MuiOutlinedInput-root": {
              "&.Mui-focused fieldset": { borderColor: GOLD },
            },
          }}
        />
        <IconButton
          onClick={sendMessage}
          disabled={!isConnected || !inputValue.trim()}
          sx={{
            bgcolor: GOLD,
            color: "#fff",
            mb: 0.25,
            "&:hover": { bgcolor: "#7a5a20" },
            "&.Mui-disabled": { bgcolor: "#ccc", color: "#fff" },
          }}
        >
          <SendIcon fontSize="small" />
        </IconButton>
      </Box>
    </Box>
  );
};

ChatComponent.propTypes = {
  sessionId: PropTypes.string.isRequired,
  secured: PropTypes.bool,
  title: PropTypes.string,
  placeholder: PropTypes.string,
};

export default ChatComponent;
