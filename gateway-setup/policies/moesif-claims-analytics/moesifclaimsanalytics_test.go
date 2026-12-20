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
	// No auth context: no claims, and the built-in publisher's anonymous user.
	if c, u, co := resolveClaims(&cfg, nil); c != nil || u != "anonymous" || co != "" {
		t.Errorf("without AuthContext: claims %v user %q company %q", c, u, co)
	}
	// An auth layer with no subject (api-key-auth) is anonymous too.
	if _, u, _ := resolveClaims(&cfg, &policy.AuthContext{Authenticated: true, AuthType: "apikey"}); u != "anonymous" {
		t.Errorf("subject-less userID = %q", u)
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
		s.feed([]byte(stream[i:end]), u.sseData)
	}
	s.flush(u.sseData)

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
	s.feed([]byte(`data: {"usage":{"input_tokens":99, `), u.sseData)
	s.feed([]byte(`"pad":"xxxxxxxxxxxxxxxx"}}`), u.sseData)
	s.feed([]byte("\n"+`data: {"usage":{"input_tokens":5}}`+"\n"), u.sseData)
	if u.PromptTokens != 5 {
		t.Errorf("overlong line should be skipped and the next one parsed, got %+v", u)
	}
	if len(s.partial) != 0 || s.skipping {
		t.Errorf("scanner state not reset: %+v", s)
	}
}

// The gateway can hand the policy an already-decompressed body while the
// response header still says gzip; usage must be read either way.
func TestDecodedTrustsBodyNotHeader(t *testing.T) {
	p := &Policy{cfg: config{MaxBufferedBytes: 1 << 20}}
	plain := `{"usage":{"input_tokens":2,"output_tokens":863,"cache_read_input_tokens":7704}}`
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write([]byte(plain))
	_ = zw.Close()

	for name, body := range map[string][]byte{"plain": []byte(plain), "gzip": gz.Bytes()} {
		ex := &exchange{}
		ex.body.Write(body)
		var u usage
		u.applyJSON(p.decoded(ex))
		if !u.seen || u.PromptTokens != 2 || u.CompletionTokens != 863 || u.CacheReadTokens != 7704 {
			t.Errorf("%s: usage = %+v", name, u)
		}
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
		"apiName": "Bank of Asgard - LLM v2 (guardrails)", "apiType": "LlmProxy", "subType": "LlmProxy",
		"isEgress": true, "routeName": "r1", "commonName": "N/A", "source": "moesif-claims-analytics",
		"responseContentType": "application/json", "responseSize": float64(gz.Len()),
		"aiMetadata.model": "claude-haiku-5-5", "aiMetadata.requestedModel": "claude-haiku-5-5",
		"aiMetadata.vendorName": "anthropic", "aiMetadata.vendorVersion": "v1", "aiMetadata.llmCost": 0.0004231,
		"aiTokenUsage.promptTokens": float64(2), "aiTokenUsage.completionTokens": float64(316),
		"aiTokenUsage.totalTokens": float64(318), "aiTokenUsage.inputTokensTotal": float64(2),
		"aiTokenUsage.cacheReadTokens": float64(0), "aiTokenUsage.cacheCreationTokens": float64(0),
	}
	for k, v := range checks {
		if got := field(md, k); got != v {
			t.Errorf("metadata.%s = %v, want %v", k, got, v)
		}
	}
	if _, ok := field(md, "aiTokenUsage.hour").(float64); !ok {
		t.Errorf("aiTokenUsage.hour missing: %v", md["aiTokenUsage"])
	}
	// The built-in event has none of these at the top level; they live nested now.
	for _, flat := range []string{"model", "vendorName", "llmCost", "promptTokens", "totalTokens", "hour", "errorType"} {
		if _, ok := md[flat]; ok {
			t.Errorf("metadata.%s should not be at the top level", flat)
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
	if field(md, "aiTokenUsage.promptTokens") != float64(12) || field(md, "aiTokenUsage.completionTokens") != float64(40) || md["stream"] != true {
		t.Errorf("streamed usage: %v", md)
	}
	if v := field(md, "aiMetadata.vendorName"); v != "anthropic-via-gw" {
		t.Errorf("vendorName override ignored: %v", v)
	}
	if u := batch[0]["user_id"]; u != "anonymous" {
		t.Errorf("no AuthContext means the anonymous user, got %v", u)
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

// field reads a dotted path out of decoded event metadata.
func field(md map[string]interface{}, path string) interface{} {
	var cur interface{} = md
	for _, part := range strings.Split(path, ".") {
		m, ok := cur.(map[string]interface{})
		if !ok {
			return nil
		}
		cur = m[part]
	}
	return cur
}

// publishOne runs one exchange through a fresh policy and returns the event sent.
func publishOne(t *testing.T, run func(p *Policy)) map[string]interface{} {
	t.Helper()
	c, srv := newCapture(t)
	pol, err := GetPolicy(policy.PolicyMetadata{}, map[string]interface{}{
		"application_id": "t", "base_url": srv.URL, "batch_size": 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	run(pol.(*Policy))
	select {
	case batch := <-c.events:
		return batch[0]
	case <-time.After(5 * time.Second):
		t.Fatal("no batch received")
	}
	return nil
}

func TestResolveApplication(t *testing.T) {
	// api-key-auth: name and id in AuthContext.Properties, found through an
	// auth layer stacked on top of it.
	ac := &policy.AuthContext{AuthType: "jwt", Previous: &policy.AuthContext{
		AuthType:   "apikey",
		Properties: map[string]string{"ApplicationName": "Bank of Asgard - Transactions Agent", "ApplicationID": "app-1"},
	}}
	if id, name := resolveApplication(ac, nil); id != "app-1" || name != "Bank of Asgard - Transactions Agent" {
		t.Errorf("api key app: %q %q", id, name)
	}
	// jwt-auth with an applicationIdClaim: an id only, from shared metadata.
	md := map[string]interface{}{"x-wso2-application-id": "app-from-claim"}
	if id, name := resolveApplication(&policy.AuthContext{AuthType: "jwt"}, md); id != "app-from-claim" || name != "" {
		t.Errorf("jwt app: %q %q", id, name)
	}
	if id, name := resolveApplication(nil, nil); id != "" || name != "" {
		t.Errorf("no auth: %q %q", id, name)
	}
}

func TestAPIKeyApplicationAndUpstreamError(t *testing.T) {
	ctx := context.Background()
	sc := newShared()
	sc.AuthContext = &policy.AuthContext{Authenticated: true, AuthType: "apikey",
		Properties: map[string]string{"ApplicationName": "Bank of Asgard - Tax Agent", "ApplicationID": "app-tax"}}
	ev := publishOne(t, func(p *Policy) {
		p.OnRequestHeaders(ctx, &policy.RequestHeaderContext{SharedContext: sc, Method: "POST", Path: "/boa-llm-v2/v1/messages"}, nil)
		p.OnRequestBody(ctx, &policy.RequestContext{SharedContext: sc,
			Body: &policy.Body{Present: true, Content: []byte(`{"model":"claude-haiku-5-5"}`)}}, nil)
		p.OnResponseHeaders(ctx, &policy.ResponseHeaderContext{SharedContext: sc, ResponseStatus: 422,
			ResponseHeaders: policy.NewHeaders(map[string][]string{"content-type": {"application/json"}})}, nil)
		p.OnResponseBody(ctx, &policy.ResponseContext{SharedContext: sc, ResponseStatus: 422,
			ResponseBody: &policy.Body{Present: true, Content: []byte(`{"type":"error"}`), EndOfStream: true}}, nil)
	})
	md := ev["metadata"].(map[string]interface{})
	checks := map[string]interface{}{
		"applicationName": "Bank of Asgard - Tax Agent", "applicationId": "app-tax",
		"errorType": "OTHER", "errorCode": float64(422), "errorMessage": "UNCLASSIFIED",
		"error.errorCode": float64(422), "error.errorMessage": "UNCLASSIFIED",
		"aiMetadata.model": "claude-haiku-5-5",
	}
	for k, v := range checks {
		if got := field(md, k); got != v {
			t.Errorf("metadata.%s = %v, want %v", k, got, v)
		}
	}
	// No usage in the response: hour only, no token fields.
	if tokens := md["aiTokenUsage"].(map[string]interface{}); len(tokens) != 1 || tokens["hour"] == nil {
		t.Errorf("aiTokenUsage without usage should hold only hour: %v", tokens)
	}
	if ev["user_id"] != "anonymous" {
		t.Errorf("an API key names no user: user_id = %v", ev["user_id"])
	}
}

func mcpShared() *policy.SharedContext {
	sc := newShared()
	sc.APIKind = policy.APIKindMCP
	sc.APIName = "Bank of Asgard - Agencies MCP"
	sc.APIContext = "/boa-agencies"
	return sc
}

func TestMCPToolCallBuffered(t *testing.T) {
	ctx := context.Background()
	sc := mcpShared()
	ev := publishOne(t, func(p *Policy) {
		p.OnRequestHeaders(ctx, &policy.RequestHeaderContext{SharedContext: sc, Method: "POST", Path: "/boa-agencies/mcp",
			Headers: policy.NewHeaders(map[string][]string{"mcp-session-id": {"sess-1"}})}, nil)
		p.OnRequestBody(ctx, &policy.RequestContext{SharedContext: sc, Body: &policy.Body{Present: true,
			Content: []byte(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"find_agency","arguments":{}}}`)}}, nil)
		p.OnResponseHeaders(ctx, &policy.ResponseHeaderContext{SharedContext: sc, ResponseStatus: 200,
			ResponseHeaders: policy.NewHeaders(map[string][]string{"content-type": {"application/json"}})}, nil)
		p.OnResponseBody(ctx, &policy.ResponseContext{SharedContext: sc, ResponseStatus: 200, ResponseBody: &policy.Body{Present: true,
			Content: []byte(`{"jsonrpc":"2.0","id":7,"result":{"content":[],"isError":false}}`), EndOfStream: true}}, nil)
	})
	md := ev["metadata"].(map[string]interface{})
	want := map[string]interface{}{
		"apiType": "Mcp", "mcpAnalytics.sessionId": "sess-1", "mcpAnalytics.jsonRpcMethod": "tools/call",
		"mcpAnalytics.jsonRpcId": "7", "mcpAnalytics.capability": "TOOL",
		"mcpAnalytics.capabilityName": "find_agency", "mcpAnalytics.isError": false,
	}
	for k, v := range want {
		if got := field(md, k); got != v {
			t.Errorf("metadata.%s = %v, want %v", k, got, v)
		}
	}
	for _, llmOnly := range []string{"aiMetadata", "aiTokenUsage", "isEgress"} {
		if _, ok := md[llmOnly]; ok {
			t.Errorf("an MCP event should carry no %s", llmOnly)
		}
	}
}

func TestMCPInitializeStreamed(t *testing.T) {
	ctx := context.Background()
	sc := mcpShared()
	ev := publishOne(t, func(p *Policy) {
		p.OnRequestHeaders(ctx, &policy.RequestHeaderContext{SharedContext: sc, Method: "POST", Path: "/boa-agencies/mcp"}, nil)
		p.OnRequestBody(ctx, &policy.RequestContext{SharedContext: sc, Body: &policy.Body{Present: true,
			Content: []byte(`{"jsonrpc":"2.0","id":"init-1","method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"strands","version":"1.2"}}}`)}}, nil)
		p.OnResponseHeaders(ctx, &policy.ResponseHeaderContext{SharedContext: sc, ResponseStatus: 200,
			ResponseHeaders: policy.NewHeaders(map[string][]string{
				"content-type": {"text/event-stream"}, "mcp-session-id": {"sess-new"}})}, nil)
		chunks := []string{
			`data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}` + "\n\nda",
			`ta: {"jsonrpc":"2.0","id":"init-1","result":{"protocolVersion":"2025-06-18","serverInfo":{"name":"agencies","version":"0.3"}}}` + "\n\n",
		}
		for i, ch := range chunks {
			p.OnResponseBodyChunk(ctx, &policy.ResponseStreamContext{SharedContext: sc, ResponseStatus: 200},
				&policy.StreamBody{Chunk: []byte(ch), Index: uint64(i)}, nil)
		}
		p.OnResponseBodyChunk(ctx, &policy.ResponseStreamContext{SharedContext: sc, ResponseStatus: 200},
			&policy.StreamBody{EndOfStream: true, Index: 2}, nil)
	})
	md := ev["metadata"].(map[string]interface{})
	want := map[string]interface{}{
		"mcpAnalytics.sessionId": "sess-new", "mcpAnalytics.jsonRpcMethod": "initialize", "mcpAnalytics.jsonRpcId": "init-1",
		"mcpAnalytics.clientInfo.name": "strands", "mcpAnalytics.clientInfo.requestedProtocolVersion": "2025-06-18",
		"mcpAnalytics.serverInfo.name": "agencies", "mcpAnalytics.serverInfo.version": "0.3", "mcpAnalytics.isError": false,
	}
	for k, v := range want {
		if got := field(md, k); got != v {
			t.Errorf("metadata.%s = %v, want %v", k, got, v)
		}
	}
	if _, ok := field(md, "mcpAnalytics").(map[string]interface{})["capability"]; ok {
		t.Errorf("initialize has no capability")
	}
}

func TestMCPResponseError(t *testing.T) {
	var m mcpInfo
	m.applyRequest([]byte(`{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"uri":"agency://oslo"}}`))
	m.applyResponse([]byte(`{"jsonrpc":"2.0","id":3,"error":{"code":-32002,"message":"not found"}}`))
	md := m.metadata()
	if md["capability"] != "RESOURCE" || md["resourceUri"] != "agency://oslo" || md["capabilityName"] != nil {
		t.Errorf("resource request: %v", md)
	}
	if md["isError"] != true || md["errorCode"] != int64(-32002) {
		t.Errorf("error response: %v", md)
	}
}
