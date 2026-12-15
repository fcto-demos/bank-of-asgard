package moesifclaimsanalytics

import (
	"bytes"
	"encoding/json"
)

// usage collects what an LLM response says about itself. Providers report it
// in different shapes; apply merges whichever one a JSON object carries.
type usage struct {
	Model               string
	Vendor              string
	PromptTokens        int64
	CompletionTokens    int64
	TotalTokens         int64
	CacheCreationTokens int64
	CacheReadTokens     int64
	seen                bool

	// cacheInPrompt is true when the provider's prompt count already includes
	// cached tokens (OpenAI, Gemini). Anthropic and Bedrock report cached input
	// beside input_tokens/inputTokens instead.
	cacheInPrompt bool
}

// inputTotal is every input token the model processed, cached or not, the same
// meaning whatever the vendor.
func (u *usage) inputTotal() int64 {
	if u.cacheInPrompt {
		return u.PromptTokens
	}
	return u.PromptTokens + u.CacheCreationTokens + u.CacheReadTokens
}

// total is the provider's own total when it sent one, otherwise all input
// (cached included) plus output.
func (u *usage) total() int64 {
	if u.TotalTokens > 0 {
		return u.TotalTokens
	}
	return u.inputTotal() + u.CompletionTokens
}

func (u *usage) applyJSON(raw []byte) {
	var obj map[string]interface{}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return
	}
	u.apply(obj)
}

func (u *usage) apply(obj map[string]interface{}) {
	if m, ok := obj["model"].(string); ok && m != "" {
		u.Model = m
	}
	if m, ok := obj["modelVersion"].(string); ok && m != "" { // Gemini
		u.Model = m
	}
	// Anthropic streaming: message_start wraps the message (model + input usage).
	if msg, ok := obj["message"].(map[string]interface{}); ok {
		u.apply(msg)
	}
	if us, ok := obj["usage"].(map[string]interface{}); ok {
		u.applyUsageBlock(us)
	}
	if um, ok := obj["usageMetadata"].(map[string]interface{}); ok { // Gemini
		u.Vendor = "gemini"
		u.seen = true
		u.cacheInPrompt = true
		setIfPresent(um, "promptTokenCount", &u.PromptTokens)
		setIfPresent(um, "candidatesTokenCount", &u.CompletionTokens)
		setIfPresent(um, "totalTokenCount", &u.TotalTokens)
		setIfPresent(um, "cachedContentTokenCount", &u.CacheReadTokens)
	}
}

// applyUsageBlock reads a "usage" object. Streaming providers repeat it with
// cumulative counts, so values overwrite rather than add.
func (u *usage) applyUsageBlock(us map[string]interface{}) {
	switch {
	case has(us, "input_tokens") || has(us, "output_tokens"): // Anthropic
		u.Vendor = "anthropic"
		u.cacheInPrompt = false
		setIfPresent(us, "input_tokens", &u.PromptTokens)
		setIfPresent(us, "output_tokens", &u.CompletionTokens)
		setIfPresent(us, "cache_creation_input_tokens", &u.CacheCreationTokens)
		setIfPresent(us, "cache_read_input_tokens", &u.CacheReadTokens)
	case has(us, "prompt_tokens") || has(us, "completion_tokens"): // OpenAI, Mistral, …
		u.Vendor = "openai-compatible"
		u.cacheInPrompt = true
		setIfPresent(us, "prompt_tokens", &u.PromptTokens)
		setIfPresent(us, "completion_tokens", &u.CompletionTokens)
		setIfPresent(us, "total_tokens", &u.TotalTokens)
		if details, ok := us["prompt_tokens_details"].(map[string]interface{}); ok {
			setIfPresent(details, "cached_tokens", &u.CacheReadTokens)
		}
	case has(us, "inputTokens") || has(us, "outputTokens"): // Bedrock Converse
		u.Vendor = "bedrock"
		u.cacheInPrompt = false
		setIfPresent(us, "inputTokens", &u.PromptTokens)
		setIfPresent(us, "outputTokens", &u.CompletionTokens)
		setIfPresent(us, "totalTokens", &u.TotalTokens)
		setIfPresent(us, "cacheReadInputTokens", &u.CacheReadTokens)
		setIfPresent(us, "cacheWriteInputTokens", &u.CacheCreationTokens)
	default:
		return
	}
	u.seen = true
}

func has(m map[string]interface{}, key string) bool {
	_, ok := m[key].(float64)
	return ok
}

func setIfPresent(m map[string]interface{}, key string, dst *int64) {
	if v, ok := m[key].(float64); ok && v >= 0 {
		*dst = int64(v)
	}
}

// sseData is the SSE handler for LLM responses: it reads usage and model from
// the stream events that carry them.
func (u *usage) sseData(data []byte) {
	// Cheap pre-filter: most stream events are content deltas with nothing to read.
	if !bytes.Contains(data, []byte(`"usage`)) && !bytes.Contains(data, []byte(`"model`)) {
		return
	}
	u.applyJSON(data)
}

// sseScanner hands server-sent-event "data:" payloads (JSON objects only) to a
// handler as they arrive, so a streamed response is never held in memory whole.
// A line split across chunks is carried over; one longer than maxLine is skipped.
type sseScanner struct {
	partial  []byte
	skipping bool
	maxLine  int
}

func (s *sseScanner) feed(chunk []byte, onData func([]byte)) {
	for len(chunk) > 0 {
		i := bytes.IndexByte(chunk, '\n')
		if i < 0 {
			if !s.skipping {
				if len(s.partial)+len(chunk) > s.maxLine {
					s.partial, s.skipping = nil, true
				} else {
					s.partial = append(s.partial, chunk...)
				}
			}
			return
		}
		if s.skipping {
			s.skipping = false
		} else {
			line := chunk[:i]
			if len(s.partial) > 0 {
				line = append(s.partial, line...)
				s.partial = nil
			}
			s.line(line, onData)
		}
		chunk = chunk[i+1:]
	}
}

// flush handles a final line that had no trailing newline.
func (s *sseScanner) flush(onData func([]byte)) {
	if len(s.partial) > 0 && !s.skipping {
		s.line(s.partial, onData)
	}
	s.partial, s.skipping = nil, false
}

func (s *sseScanner) line(line []byte, onData func([]byte)) {
	line = bytes.TrimRight(line, "\r")
	data, ok := bytes.CutPrefix(line, []byte("data:"))
	if !ok {
		return
	}
	data = bytes.TrimSpace(data)
	if len(data) == 0 || data[0] != '{' {
		return // "[DONE]" and keep-alives
	}
	onData(data)
}
