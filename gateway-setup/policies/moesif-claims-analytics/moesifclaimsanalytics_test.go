package moesifclaimsanalytics

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	policy "github.com/wso2/api-platform/sdk/core/policy/v1alpha2"
)

func TestParseConfigDefaultsAndValidation(t *testing.T) {
	cfg, err := parseConfig(map[string]interface{}{
		"claims":         []interface{}{"org_name", " act.sub ", "org_name"},
		"application_id": "app",
		"batch_size":     int64(10),
		"queue_size":     float64(100),
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(cfg.Claims, ","); got != "org_name,act.sub" {
		t.Errorf("claims = %q (trimmed and de-duplicated expected)", got)
	}
	if cfg.UserIDClaim != "sub" || cfg.BaseURL != defaultBaseURL || cfg.FlushInterval != defaultFlushInterval {
		t.Errorf("defaults not applied: %+v", cfg)
	}
	if cfg.BatchSize != 10 || cfg.QueueSize != 100 {
		t.Errorf("numeric params: batch %d queue %d", cfg.BatchSize, cfg.QueueSize)
	}

	for name, params := range map[string]map[string]interface{}{
		"claims not array": {"claims": "sub"},
		"empty claim":      {"claims": []interface{}{""}},
		"bad url":          {"base_url": "ftp://x"},
		"zero batch":       {"batch_size": 0},
		"fractional":       {"queue_size": 1.5},
	} {
		if _, err := parseConfig(params); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}

func authContext() *policy.AuthContext {
	return &policy.AuthContext{
		Authenticated: true,
		AuthType:      "jwt",
		Subject:       "user-123",
		Issuer:        "https://idp.example.com/oauth2/token",
		Audience:      []string{"boa-gateway"},
		Scopes:        map[string]bool{"transactions:read": true, "profile": true},
		TokenId:       "jti-1",
		CredentialID:  "client-abc",
		TypedProperties: map[string]interface{}{
			"org_name":                   "Asgard Corp",
			"org_id":                     "org-9",
			"groups":                     []interface{}{"a", "b"},
			"act":                        map[string]interface{}{"sub": "agent-7"},
			"https://example.com/tenant": "t1",
		},
		Properties: map[string]string{"legacy": "only-flat"},
		Previous: &policy.AuthContext{
			AuthType:        "apikey",
			TypedProperties: map[string]interface{}{"key_owner": "ops"},
		},
	}
}

func TestResolveClaims(t *testing.T) {
	cfg := config{
		Claims: []string{
			"sub", "iss", "aud", "scope", "jti", "org_name", "groups", "act.sub",
			"https://example.com/tenant", "legacy", "key_owner", "missing", "act.missing",
		},
		UserIDClaim:    "sub",
		CompanyIDClaim: "org_id",
	}
	claims, userID, companyID := resolveClaims(&cfg, authContext())

	want := map[string]interface{}{
		"sub":                        "user-123",
		"iss":                        "https://idp.example.com/oauth2/token",
		"aud":                        "boa-gateway",
		"scope":                      "profile transactions:read",
		"jti":                        "jti-1",
		"org_name":                   "Asgard Corp",
		"act.sub":                    "agent-7",
		"https://example.com/tenant": "t1",
		"legacy":                     "only-flat",
		"key_owner":                  "ops", // from the earlier auth layer
	}
	for k, v := range want {
		if claims[k] != v {
			t.Errorf("claims[%q] = %v, want %v", k, claims[k], v)
		}
	}
	if g, ok := claims["groups"].([]interface{}); !ok || len(g) != 2 {
		t.Errorf("array claim should keep its type, got %#v", claims["groups"])
	}
	for _, absent := range []string{"missing", "act.missing"} {
		if _, ok := claims[absent]; ok {
			t.Errorf("absent claim %q should be omitted", absent)
		}
	}
	if userID != "user-123" || companyID != "org-9" {
		t.Errorf("userID %q companyID %q", userID, companyID)
	}

	// A user-id claim the token lacks falls back to the subject.
	cfg.UserIDClaim = "email"
	if _, userID, _ = resolveClaims(&cfg, authContext()); userID != "user-123" {
		t.Errorf("fallback userID = %q", userID)
	}
	// No auth context: nothing at all.
	if c, u, co := resolveClaims(&cfg, nil); c != nil || u != "" || co != "" {
		t.Errorf("expected empty result without AuthContext")
	}
}

func TestUsageAnthropicStreamSplitAcrossChunks(t *testing.T) {
	stream := "event: message_start\n" +
		`data: {"type":"message_start","message":{"model":"claude-haiku-5-5","usage":{"input_tokens":2,"cache_read_input_tokens":4000,"output_tokens":1}}}` + "\n\n" +
		"event: content_block_delta\n" +
		`data: {"type":"content_block_delta","delta":{"text":"hello \"usage\" lookalike"}}` + "\n\n" +
		"event: message_delta\n" +
		`data: {"type":"message_delta","usage":{"output_tokens":316}}` + "\n\n" +
		"data: [DONE]"

	var u usage
	s := &sseScanner{maxLine: maxSSELine}
	for i := 0; i < len(stream); i += 7 { // split mid-line on purpose
		end := min(i+7, len(stream))
		s.feed([]byte(stream[i:end]), &u)
	}
	s.flush(&u)

	if u.Model != "claude-haiku-5-5" || u.Vendor != "anthropic" {
		t.Errorf("model %q vendor %q", u.Model, u.Vendor)
	}
	if u.PromptTokens != 2 || u.CompletionTokens != 316 || u.CacheReadTokens != 4000 {
		t.Errorf("tokens: %+v", u)
	}
	if u.total() != 2+316+4000 {
		t.Errorf("total = %d", u.total())
	}
	if u.inputTotal() != 2+4000 {
		t.Errorf("inputTotal = %d, want cached input added to input_tokens", u.inputTotal())
	}
}

func TestSSEOverlongLineSkipped(t *testing.T) {
	// The cap bounds what is carried between chunks; a line that would outgrow
	// it is dropped whole, and the scanner resumes at the next newline.
	var u usage
	s := &sseScanner{maxLine: 16}
	s.feed([]byte(`data: {"usage":{"input_tokens":99, `), &u)
	s.feed([]byte(`"pad":"xxxxxxxxxxxxxxxx"}}`), &u)
	s.feed([]byte("\n"+`data: {"usage":{"input_tokens":5}}`+"\n"), &u)
	if u.PromptTokens != 5 {
		t.Errorf("overlong line should be skipped and the next one parsed, got %+v", u)
	}
	if len(s.partial) != 0 || s.skipping {
		t.Errorf("scanner state not reset: %+v", s)
	}
}

func TestUsageShapes(t *testing.T) {
	// in = inputTokensTotal: all input, cached included, whichever way the
	// vendor counts cached tokens.
	cases := map[string]struct {
		body                      string
		vendor                    string
		prompt, compl, t, in, hit int64
	}{
		"anthropic": {`{"usage":{"input_tokens":5,"output_tokens":7,"cache_read_input_tokens":100,"cache_creation_input_tokens":20}}`,
			"anthropic", 5, 7, 132, 125, 100},
		"openai": {`{"model":"gpt-x","usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}`,
			"openai-compatible", 10, 5, 15, 10, 0},
		// cached_tokens is part of prompt_tokens; with no total_tokens the
		// fallback must not count them twice.
		"openai cached, no total": {`{"usage":{"prompt_tokens":1000,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":800}}}`,
			"openai-compatible", 1000, 5, 1005, 1000, 800},
		"gemini": {`{"modelVersion":"gemini-x","usageMetadata":{"promptTokenCount":300,"candidatesTokenCount":4,"totalTokenCount":304,"cachedContentTokenCount":200}}`,
			"gemini", 300, 4, 304, 300, 200},
		"bedrock": {`{"usage":{"inputTokens":8,"outputTokens":2,"cacheReadInputTokens":50,"cacheWriteInputTokens":5,"totalTokens":65}}`,
			"bedrock", 8, 2, 65, 63, 50},
	}
	for name, c := range cases {
		var u usage
		u.applyJSON([]byte(c.body))
		if u.Vendor != c.vendor || u.PromptTokens != c.prompt || u.CompletionTokens != c.compl ||
			u.total() != c.t || u.inputTotal() != c.in || u.CacheReadTokens != c.hit {
			t.Errorf("%s: %+v total %d inputTotal %d", name, u, u.total(), u.inputTotal())
		}
	}
	var u usage
	u.applyJSON([]byte(`{"usage":{"foo":1}}`))
	if u.seen {
		t.Errorf("unknown usage shape must not count as seen")
	}
}

// capture is a fake Moesif collector.
type capture struct {
	events chan []map[string]interface{}
	appIDs chan string
}

func newCapture(t *testing.T) (*capture, *httptest.Server) {
	c := &capture{events: make(chan []map[string]interface{}, 4), appIDs: make(chan string, 4)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/events/batch" || r.Method != http.MethodPost {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		body, _ := io.ReadAll(r.Body)
		var batch []map[string]interface{}
		if err := json.Unmarshal(body, &batch); err != nil {
			t.Errorf("batch is not a JSON array: %v", err)
		}
		c.appIDs <- r.Header.Get("X-Moesif-Application-Id")
		c.events <- batch
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(srv.Close)
	return c, srv
}

func newShared() *policy.SharedContext {
	return &policy.SharedContext{
		RequestID:   "6a1dd23b-1bda-4808-b3d9-b50e6ab00d7e",
		APIId:       "api-1",
		APIName:     "Bank of Asgard - LLM v2 (guardrails)",
		APIVersion:  "v1",
		APIContext:  "/boa-llm-v2",
		APIKind:     policy.APIKindLlmProxy,
		Metadata:    map[string]interface{}{},
		AuthContext: authContext(),
	}
}

func TestEndToEndBufferedGzip(t *testing.T) {
	c, srv := newCapture(t)
	pol, err := GetPolicy(policy.PolicyMetadata{RouteName: "r1"}, map[string]interface{}{
		"claims":                 []interface{}{"org_name", "act.sub", "scope"},
		"companyIdClaim":         "org_id",
		"application_id":         "test-app",
		"base_url":               srv.URL,
		"batch_size":             1,
		"flush_interval_seconds": 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	p := pol.(*Policy)
	ctx := context.Background()
	sc := newShared()

	reqHeaders := policy.NewHeaders(map[string][]string{
		"authorization":   {"Bearer secret-token"},
		"x-forwarded-for": {"203.0.113.9, 10.0.0.1"},
		"user-agent":      {"anthropic-python"},
	})
	p.OnRequestHeaders(ctx, &policy.RequestHeaderContext{
		SharedContext: sc, Headers: reqHeaders, Method: "POST", Path: "/boa-llm-v2/v1/messages?key=leak",
	}, nil)
	p.OnRequestBody(ctx, &policy.RequestContext{
		SharedContext: sc,
		Body:          &policy.Body{Present: true, Content: []byte(`{"model":"claude-haiku-5-5","messages":[]}`)},
	}, nil)

	sc.Metadata[llmCostKey] = "0.0004231000"
	respJSON := `{"model":"claude-haiku-5-5","usage":{"input_tokens":2,"output_tokens":316}}`
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write([]byte(respJSON))
	_ = zw.Close()

	p.OnResponseHeaders(ctx, &policy.ResponseHeaderContext{
		SharedContext: sc, ResponseStatus: 200,
		ResponseHeaders: policy.NewHeaders(map[string][]string{
			"content-type": {"application/json"}, "content-encoding": {"gzip"},
		}),
	}, nil)
	p.OnResponseBody(ctx, &policy.ResponseContext{
		SharedContext: sc, ResponseStatus: 200,
		ResponseBody: &policy.Body{Present: true, Content: gz.Bytes(), EndOfStream: true},
	}, nil)

	if _, left := sc.Metadata[exchangeKey]; left {
		t.Errorf("per-request state should be removed after publishing")
	}

	var batch []map[string]interface{}
	select {
	case batch = <-c.events:
	case <-time.After(5 * time.Second):
		t.Fatal("no batch received")
	}
	if id := <-c.appIDs; id != "test-app" {
		t.Errorf("app id header = %q", id)
	}
	if len(batch) != 1 {
		t.Fatalf("batch size %d", len(batch))
	}
	ev := batch[0]
	raw, _ := json.Marshal(ev)
	if strings.Contains(string(raw), "secret-token") || strings.Contains(string(raw), "leak") {
		t.Errorf("event leaks credentials: %s", raw)
	}
	if ev["user_id"] != "user-123" || ev["company_id"] != "org-9" || ev["transaction_id"] != sc.RequestID {
		t.Errorf("ids: %v %v %v", ev["user_id"], ev["company_id"], ev["transaction_id"])
	}
	req := ev["request"].(map[string]interface{})
	if req["uri"] != "/boa-llm-v2/v1/messages" || req["verb"] != "POST" || req["ip_address"] != "203.0.113.9" {
		t.Errorf("request: %v", req)
	}
	if st := ev["response"].(map[string]interface{})["status"]; st != float64(200) {
		t.Errorf("status %v", st)
	}
	md := ev["metadata"].(map[string]interface{})
	checks := map[string]interface{}{
		"apiName": "Bank of Asgard - LLM v2 (guardrails)", "apiType": "LlmProxy", "model": "claude-haiku-5-5",
		"vendorName": "anthropic", "promptTokens": float64(2), "completionTokens": float64(316),
		"totalTokens": float64(318), "llmCost": 0.0004231, "isEgress": true, "routeName": "r1",
		"inputTokensTotal": float64(2), "cacheReadTokens": float64(0), "cacheCreationTokens": float64(0),
		"responseContentType": "application/json", "responseSize": float64(gz.Len()),
	}
	for k, v := range checks {
		if md[k] != v {
			t.Errorf("metadata[%q] = %v, want %v", k, md[k], v)
		}
	}
	claims := md["claims"].(map[string]interface{})
	if claims["org_name"] != "Asgard Corp" || claims["act.sub"] != "agent-7" || claims["scope"] != "profile transactions:read" {
		t.Errorf("claims: %v", claims)
	}
	if auth := md["auth"].(map[string]interface{}); auth["type"] != "jwt" || auth["credentialId"] != "client-abc" {
		t.Errorf("auth: %v", auth)
	}
}

func TestEndToEndStreamed(t *testing.T) {
	c, srv := newCapture(t)
	pol, err := GetPolicy(policy.PolicyMetadata{}, map[string]interface{}{
		"application_id": "stream-app", "base_url": srv.URL, "batch_size": 1, "vendorName": "anthropic-via-gw",
	})
	if err != nil {
		t.Fatal(err)
	}
	p := pol.(*Policy)
	ctx := context.Background()
	sc := newShared()
	sc.AuthContext = nil

	p.OnRequestHeaders(ctx, &policy.RequestHeaderContext{SharedContext: sc, Method: "POST", Path: "/boa-llm-v2/v1/messages"}, nil)
	p.OnRequestBody(ctx, &policy.RequestContext{SharedContext: sc,
		Body: &policy.Body{Present: true, Content: []byte(`{"model":"claude-haiku-5-5","stream":true}`)}}, nil)
	p.OnResponseHeaders(ctx, &policy.ResponseHeaderContext{SharedContext: sc, ResponseStatus: 200,
		ResponseHeaders: policy.NewHeaders(map[string][]string{"content-type": {"text/event-stream; charset=utf-8"}})}, nil)

	chunks := []string{
		`data: {"type":"message_start","message":{"model":"claude-haiku-5-5","usage":{"input_tokens":12,"output_tokens":1}}}` + "\n\ndata: {\"type\":\"message_",
		`delta","usage":{"output_tokens":40}}` + "\n\n",
	}
	for i, ch := range chunks {
		p.OnResponseBodyChunk(ctx, &policy.ResponseStreamContext{SharedContext: sc, ResponseStatus: 200},
			&policy.StreamBody{Chunk: []byte(ch), Index: uint64(i)}, nil)
	}
	p.OnResponseBodyChunk(ctx, &policy.ResponseStreamContext{SharedContext: sc, ResponseStatus: 200},
		&policy.StreamBody{EndOfStream: true, Index: 2}, nil)

	var batch []map[string]interface{}
	select {
	case batch = <-c.events:
	case <-time.After(5 * time.Second):
		t.Fatal("no batch received")
	}
	md := batch[0]["metadata"].(map[string]interface{})
	if md["promptTokens"] != float64(12) || md["completionTokens"] != float64(40) || md["stream"] != true {
		t.Errorf("streamed usage: %v", md)
	}
	if md["vendorName"] != "anthropic-via-gw" {
		t.Errorf("vendorName override ignored: %v", md["vendorName"])
	}
	if _, ok := batch[0]["user_id"]; ok {
		t.Errorf("no AuthContext means no user_id")
	}
	if _, ok := md["claims"]; ok {
		t.Errorf("no AuthContext means no claims")
	}
}

func TestNoApplicationIDIsNoOp(t *testing.T) {
	pol, err := GetPolicy(policy.PolicyMetadata{}, map[string]interface{}{"claims": []interface{}{"sub"}})
	if err != nil {
		t.Fatal(err)
	}
	sc := newShared()
	p := pol.(*Policy)
	p.OnRequestHeaders(context.Background(), &policy.RequestHeaderContext{SharedContext: sc}, nil)
	if _, ok := sc.Metadata[exchangeKey]; ok {
		t.Errorf("disabled policy must not keep state")
	}
}

func TestExchangeStateIsOpaqueToJSON(t *testing.T) {
	sc := newShared()
	ex := stateOf(sc, true)
	ex.uri = "/x"
	ex.body.WriteString("secret")
	raw, err := json.Marshal(sc.Metadata)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "secret") || strings.Contains(string(raw), "/x") {
		t.Errorf("metadata snapshot exposes state: %s", raw)
	}
}
