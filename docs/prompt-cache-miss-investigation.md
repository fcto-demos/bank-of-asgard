# Prompt-cache misses in a LangChain agent: a lost user message and a telemetry gap

## Summary

The Bank of Asgard LangChain agent (Claude Haiku 4.5 through a WSO2 AI Gateway passthrough route) missed Anthropic's prompt cache at the start of every turn after the first. Each new turn rewrote the whole conversation into the cache at 1.25× the input price instead of reading it back at ~0.1×. The cause was an agent bug: the user's message was never saved to the conversation history, so each turn's prompt differed from the previous one right after the system prompt. The same bug meant the model never saw the user's earlier questions.

Agent Manager received a trace for every one of these calls but couldn't surface the problem, for two reasons:

1. **The telemetry under-reports cache writes.** The spans carry `gen_ai.usage.cache_creation.input_tokens = 0` even when thousands of tokens were written to the cache. The cause is an interaction between `langchain-anthropic` and the Traceloop LangChain instrumentation (details below). The attribute name is also the old one: the GenAI conventions now call it `gen_ai.usage.cache_write.input_tokens`.
2. **No rule looks across consecutive calls.** A single span looked plausible (5,270 input tokens). The miss is only visible when two calls of the same conversation are compared: either their cache figures, or their input messages.

This document records the investigation, and proposes how Agent Manager could detect both the cache miss and the underlying bug automatically.

## Background: how Anthropic prompt caching bills input

Anthropic caches a request's prefix, in the order tools → system → messages, matched byte for byte. Entries live 5 minutes from their last use. Haiku 4.5 only caches a prefix of 4,096 tokens or more. The agent sends a top-level `cache_control`, so the breakpoint sits on the last block of each request. Every call's input is reported in three parts that don't overlap:

| Anthropic field | Meaning | Price (× base input) |
|---|---|---|
| `input_tokens` | after the breakpoint: neither read nor written | 1× |
| `cache_creation_input_tokens` | processed and written to the cache | 1.25× |
| `cache_read_input_tokens` | read from the cache | ~0.1× |

The total input the model read is the sum of the three. In a healthy multi-turn conversation, each call reads everything up to the previous call's breakpoint and writes only what's new since then.

## Symptom

The chat UI shows token chips built from Anthropic's own usage fields. A two-turn session (same session, 37 seconds apart, through the gateway's passthrough route with no policies) gave:

| Call | Did | Uncached | Written | Read | Total input |
|---|---|---:|---:|---:|---:|
| Turn 1, call 1 | asked for `GetAgencies` | 4 | 4,124 | 0 | 4,128 |
| Turn 1, call 2 | wrote the answer | 2 | 558 | 4,124 | 4,684 |
| Turn 2, call 1 | asked for `GetAgencies` | 4 | **5,266** | **0** | 5,270 |
| Turn 2, call 2 | wrote the answer | 2 | 602 | 5,266 | 5,870 |

Within a turn, caching worked: call 2 read what call 1 had written. Across turns it didn't. Turn 2's first call should have read turn 1's ~4,700 cached tokens and written only turn 1's answer plus the new question. Instead it read nothing and rewrote everything.

## Investigation

Since the gateway route is a passthrough, the request body was the main suspect. The agent's gateway auth handler sees every request body before it leaves the process. A debug log (`LLM_REQUEST_LOG=hashes|full`, in `transactions-agent/app/gateway.py`) was added there. For each request it logs a fingerprint of the tools, the system prompt and each message, plus a running fingerprint of the prefix up to each message. Two requests can share cached tokens only as far as their running fingerprints agree.

```
#2  turn 1, call 2:  tools=96e64101 system=54188a28  0:u=b1415afe  1:a=51f71929  2:u=8021f1e9
#3  turn 2, call 1:  tools=96e64101 system=54188a28  0:a=51f71929  1:u=8021f1e9  2:a=0b88bbca  3:u=12f62e38
```

Tools and system prompt were identical. Message 0 wasn't: in turn 2 the history started with the assistant's tool call (`0:a=51f71929`), and the user's first question (`b1415afe`) had disappeared.

## Root cause

`run_agent` in `transactions-agent/langchain-agent/service.py` builds each turn's input as `chat_history + [HumanMessage(user_input)]`, runs the graph, and then saved only the messages after that input:

```python
new_messages = result["messages"][len(messages):]   # messages = history + the user's message
chat_history.extend(new_messages)                   # the user's message is never saved
```

As a result:

- **The model lost the user's earlier questions.** It saw its own tool calls and answers without the questions that prompted them, which hurts follow-ups such as "and in Lausanne?".
- **The prompt changed at message 0 every turn,** so no cached prefix beyond tools + system could ever match. Tools + system alone weren't cacheable either: a cache entry only exists where a breakpoint was placed, and the only breakpoint was at the end of each request.

## Fix

```python
chat_history.extend(result["messages"][len(chat_history):])   # the user's message + everything the graph added
```

With the fix, turn 2's request starts with the same running fingerprints as turn 1's last request, so turn 2's first call reads turn 1's prefix from the cache.

**Cost of the bug, estimated for turn 2's first call** (input, in base-price token equivalents):

- **Before the fix:** 5,266 × 1.25 + 4 ≈ 6,590.
- **After the fix:** ≈ 4,700 × 0.1 + ~600 × 1.25 + 4 ≈ 1,220.

That's about 5× more for that call, and about 3× more input cost for the whole turn. The gap grows with the conversation's length, because every turn rewrote the entire history.

## Telemetry: what Agent Manager received

The chat span for turn 2, call 1 (Traceloop LangChain instrumentation 0.62.4 under amp-instrumentation 0.4.1, langchain-anthropic 1.4.6):

```json
"gen_ai.usage.cache_creation.input_tokens": 0,
"gen_ai.usage.cache_read.input_tokens": 0,
"gen_ai.usage.input_tokens": 5270,
"gen_ai.usage.output_tokens": 52,
"gen_ai.usage.total_tokens": 5322
```

- **`gen_ai.usage.input_tokens = 5270` is correct.** It's the total (4 uncached + 5,266 written). The GenAI conventions say this attribute SHOULD include cached tokens.
- **`cache_read.input_tokens = 0` is correct for this call:** it was a miss.
- **`cache_creation.input_tokens = 0` is wrong:** 5,266 tokens were written. Two things combine to cause it:
  1. **langchain-anthropic zeroes the field.** Its `_create_usage_metadata` (`langchain_anthropic/chat_models.py`) copies Anthropic's per-TTL breakdown into `input_token_details["ephemeral_5m_input_tokens"]` / `["ephemeral_1h_input_tokens"]`. When that breakdown is present, it then sets `input_token_details["cache_creation"] = 0` "to avoid double counting". Anthropic returns the breakdown on every response today, so `cache_creation` is always 0.
  2. **The instrumentation reads only that key.** `opentelemetry/instrumentation/langchain/span_utils.py` reads `input_token_details["cache_creation"]`, never the `ephemeral_*` keys.
- **The attribute name is the old one.** The current GenAI registry defines `gen_ai.usage.cache_write.input_tokens` ("input tokens written to a provider-managed cache") alongside `gen_ai.usage.cache_read.input_tokens`. Anthropic's and OpenAI's own instrumentations in the conventions' reference scenarios emit `cache_write`.

So every span from this agent under-reports cache writes, and any cost Agent Manager derives from these attributes misses the 1.25× write premium.

**Upgrading doesn't fix it (checked 2026-11-30).**

| Package | In use | Latest | Latest still has the problem? |
|---|---|---|---|
| traceloop-sdk / opentelemetry-instrumentation-langchain | 0.62.3 / 0.62.4 | 0.63.1 | Yes. `span_utils.py` on `main` still reads only `input_token_details["cache_creation"]`. The constant `GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS` is still `gen_ai.usage.cache_creation.input_tokens`; Traceloop's 0.6x migration only moved it from `cache_creation_input_tokens`, not to the registry's `cache_write`. |
| langchain-anthropic | 1.4.6 | 1.7.13 | Yes. `chat_models.py` on `master` still sets `input_token_details["cache_creation"] = 0` when the per-TTL breakdown is present. |

The installed Traceloop version can't move on its own anyway: amp-instrumentation 0.4.1 requires `traceloop-sdk==0.62.3` exactly.

## Proposal: detection in Agent Manager

Agent Manager already holds what's needed: chat spans grouped by `gen_ai.conversation.id`, their timing, model, token usage and (with content capture on) `gen_ai.input.messages` / `gen_ai.output.messages`.

**1. Cache regression between consecutive calls (usage only).** Order a conversation's chat spans by start time, same model. For each span N whose predecessor N-1 started less than 5 minutes earlier:

- Call N-1 took part in caching (cache_read or cache_write > 0, or its input exceeded the model's minimum cacheable prefix), and call N's input is at least N-1's input (the conversation only grew).
- Call N's `cache_read.input_tokens` is 0, or much smaller than N-1's total input.
- Then call N rebuilt a prefix that should have been cached. Report it as a prefix-stability problem with an estimated overspend: the uncached prefix × (1.25 − 0.1) × input price.

This rule works even with the broken `cache_creation` value. In this case, turn 2's second call read 5,266 tokens, which proves caching was active, while turn 2's first call read 0.

**2. Prefix diff (with content capture).** For the same pair of spans, compare call N's input messages with call N-1's input messages followed by its output. If call N's history doesn't start with all of call N-1's messages, report the first index where they differ and what changed. Here that would have read: "the user message `Where is the nearest branch in Geneva?` from the previous turn is missing from the history".

This is a correctness finding as well as a cost one. Two simpler heuristics catch this specific bug even without a full diff:

- the history of a later turn doesn't start with a user message;
- the previous turn's user input doesn't appear anywhere in the next turn's history.

**3. Telemetry quality checks.**

- Flag spans from Anthropic models whose cache figures are inconsistent. One example: `cache_read > 0` on call N but `cache_creation`/`cache_write` = 0 on every earlier call, which is impossible, since something had to write that entry.
- Flag spans that use the pre-rename `gen_ai.usage.cache_creation.input_tokens` instead of `gen_ai.usage.cache_write.input_tokens`.

**4. Cost display.** Price input as uncached × 1 + cache_write × 1.25 + cache_read × ~0.1 (model-specific multipliers) rather than input × base price. Show cache hit rate per conversation, so a conversation whose hit rate stays near zero after the first turn stands out.

## Suggested instrumentation fixes (upstream)

- **Traceloop `opentelemetry-instrumentation-langchain`:** when `input_token_details` carries `ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`, report their sum as the cache-write count. Emit it as `gen_ai.usage.cache_write.input_tokens`, and keep `cache_creation` only as a deprecated alias if needed.
- **`langchain-anthropic`:** keep `input_token_details["cache_creation"]` as the total written. The per-TTL keys are a breakdown of it, not a replacement, so zeroing the total breaks every consumer that reads it.
- **amp-instrumentation:** until both land, a span processor could recompute the cache-write attribute from the raw Anthropic usage, which LangChain keeps in `response_metadata["usage"]`, when the instrumented value is 0.

## Files

- Root-cause fix: `transactions-agent/langchain-agent/service.py` (`run_agent`).
- Request fingerprint log: `transactions-agent/app/gateway.py` (`log_request_fingerprint`, `LLM_REQUEST_LOG`).
- Token chips in the chat: `app/src/components/transactions/ChatComponent.jsx`. They're built from `TurnUsage` / `CallUsage` in `service.py`, which read Anthropic's raw usage fields and so are unaffected by the instrumentation gap.
