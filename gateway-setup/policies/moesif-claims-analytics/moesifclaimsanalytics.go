// Package moesifclaimsanalytics publishes per-request Moesif events that carry
// selected JWT claims, which the gateway's built-in Moesif publisher drops.
package moesifclaimsanalytics

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"time"

	policy "github.com/wso2/api-platform/sdk/core/policy/v1alpha2"
)

const (
	// exchangeKey holds the per-request state in SharedContext.Metadata. The
	// state type has no exported fields, so the collector's JSON snapshot of the
	// metadata bag (x-wso2-metadata) shows it as {} rather than leaking claims.
	exchangeKey = "moesif-claims-analytics:exchange"

	// llmCostKey is where llm-cost leaves the cost ("0.0000423100", USD).
	llmCostKey = "x-llm-cost"

	maxSSELine = 1 << 20
)

// Policy is one route's instance; per-request state lives in SharedContext.
type Policy struct {
	cfg       config
	route     string
	publisher *publisher
}

// GetPolicy is the factory the gateway builder looks for.
func GetPolicy(metadata policy.PolicyMetadata, params map[string]interface{}) (policy.Policy, error) {
	cfg, err := parseConfig(params)
	if err != nil {
		return nil, err
	}
	p := &Policy{cfg: cfg, route: metadata.RouteName}
	if cfg.ApplicationID == "" {
		slog.Warn("moesif-claims-analytics: no Moesif application_id configured, events will not be sent",
			"api", metadata.APIName, "route", metadata.RouteName)
		return p, nil
	}
	p.publisher = publisherFor(&cfg)
	return p, nil
}

// Mode reads headers both ways, buffers the request (already buffered by any
// LLM policy in the chain) and streams the response so SSE stays streamed.
func (p *Policy) Mode() policy.ProcessingMode {
	return policy.ProcessingMode{
		RequestHeaderMode:  policy.HeaderModeProcess,
		RequestBodyMode:    policy.BodyModeBuffer,
		ResponseHeaderMode: policy.HeaderModeProcess,
		ResponseBodyMode:   policy.BodyModeStream,
	}
}

// exchange is one request's state. Unexported fields only (see exchangeKey).
type exchange struct {
	start       time.Time
	forwarded   time.Time
	respHeaders time.Time

	method    string
	uri       string
	clientIP  string
	userAgent string

	requestSize    int
	requestedModel string
	streamed       bool

	status          int
	contentType     string
	contentEncoding string
	responseSize    int

	sse      *sseScanner
	body     bytes.Buffer
	overflow bool
	usage    usage
}

func stateOf(sc *policy.SharedContext, create bool) *exchange {
	if sc == nil {
		return nil
	}
	if ex, ok := sc.Metadata[exchangeKey].(*exchange); ok {
		return ex
	}
	if !create {
		return nil
	}
	if sc.Metadata == nil {
		sc.Metadata = make(map[string]interface{})
	}
	ex := &exchange{start: time.Now()}
	sc.Metadata[exchangeKey] = ex
	return ex
}

// ─── Request phase ───────────────────────────────────────────────────────────

func (p *Policy) OnRequestHeaders(_ context.Context, reqCtx *policy.RequestHeaderContext, _ map[string]interface{}) policy.RequestHeaderAction {
	if p.publisher == nil {
		return policy.UpstreamRequestHeaderModifications{}
	}
	ex := stateOf(reqCtx.SharedContext, true)
	ex.method = reqCtx.Method
	path := reqCtx.Path
	if reqCtx.Downstream != nil && reqCtx.Downstream.Request != nil && reqCtx.Downstream.Request.Path != "" {
		path = reqCtx.Downstream.Request.Path // as the client called it, before any rewrite
		if m := reqCtx.Downstream.Request.Method; m != "" {
			ex.method = m
		}
	}
	ex.uri, _, _ = strings.Cut(path, "?") // query strings can carry credentials
	ex.clientIP = clientIP(reqCtx.Headers)
	ex.userAgent = first(reqCtx.Headers, "user-agent")
	return policy.UpstreamRequestHeaderModifications{}
}

func (p *Policy) OnRequestBody(_ context.Context, reqCtx *policy.RequestContext, _ map[string]interface{}) policy.RequestAction {
	if p.publisher == nil {
		return policy.UpstreamRequestModifications{}
	}
	ex := stateOf(reqCtx.SharedContext, true)
	if reqCtx.Body != nil && reqCtx.Body.Present {
		ex.requestSize = len(reqCtx.Body.Content)
		var req struct {
			Model  string `json:"model"`
			Stream bool   `json:"stream"`
		}
		if json.Unmarshal(reqCtx.Body.Content, &req) == nil {
			ex.requestedModel = req.Model
			ex.streamed = req.Stream
		}
	}
	ex.forwarded = time.Now()
	return policy.UpstreamRequestModifications{}
}

// ─── Response phase ──────────────────────────────────────────────────────────

func (p *Policy) OnResponseHeaders(_ context.Context, respCtx *policy.ResponseHeaderContext, _ map[string]interface{}) policy.ResponseHeaderAction {
	if p.publisher == nil {
		return policy.DownstreamResponseHeaderModifications{}
	}
	ex := stateOf(respCtx.SharedContext, true)
	ex.respHeaders = time.Now()
	ex.status = respCtx.ResponseStatus
	ex.contentType = first(respCtx.ResponseHeaders, "content-type")
	ex.contentEncoding = strings.ToLower(first(respCtx.ResponseHeaders, "content-encoding"))
	if strings.HasPrefix(strings.ToLower(ex.contentType), "text/event-stream") {
		ex.sse = &sseScanner{maxLine: maxSSELine}
		ex.streamed = true
	}
	return policy.DownstreamResponseHeaderModifications{}
}

// NeedsMoreResponseData is false: chunks are handled one at a time.
func (p *Policy) NeedsMoreResponseData(_ []byte) bool { return false }

func (p *Policy) OnResponseBodyChunk(_ context.Context, respCtx *policy.ResponseStreamContext, chunk *policy.StreamBody, _ map[string]interface{}) policy.StreamingResponseAction {
	if p.publisher == nil || chunk == nil {
		return policy.ForwardResponseChunk{}
	}
	ex := stateOf(respCtx.SharedContext, true)
	if ex.status == 0 {
		ex.status = respCtx.ResponseStatus
	}
	p.consume(ex, chunk.Chunk)
	if chunk.EndOfStream {
		p.finish(respCtx.SharedContext, ex)
	}
	return policy.ForwardResponseChunk{}
}

// OnResponseBody handles the chain falling back to buffered mode (some other
// response policy does not stream). Required by StreamingResponsePolicy.
func (p *Policy) OnResponseBody(_ context.Context, respCtx *policy.ResponseContext, _ map[string]interface{}) policy.ResponseAction {
	if p.publisher == nil {
		return policy.DownstreamResponseModifications{}
	}
	ex := stateOf(respCtx.SharedContext, true)
	if ex.status == 0 {
		ex.status = respCtx.ResponseStatus
	}
	if respCtx.ResponseBody != nil && respCtx.ResponseBody.Present {
		p.consume(ex, respCtx.ResponseBody.Content)
	}
	p.finish(respCtx.SharedContext, ex)
	return policy.DownstreamResponseModifications{}
}

func (p *Policy) consume(ex *exchange, data []byte) {
	ex.responseSize += len(data)
	if ex.sse != nil {
		ex.sse.feed(data, &ex.usage)
		return
	}
	if ex.overflow {
		return
	}
	if ex.body.Len()+len(data) > p.cfg.MaxBufferedBytes {
		ex.overflow = true
		ex.body = bytes.Buffer{}
		return
	}
	ex.body.Write(data)
}

func (p *Policy) finish(sc *policy.SharedContext, ex *exchange) {
	delete(sc.Metadata, exchangeKey)
	if ex.sse != nil {
		ex.sse.flush(&ex.usage)
	} else if !ex.overflow && ex.body.Len() > 0 {
		ex.usage.applyJSON(p.decoded(ex))
	}
	p.publisher.enqueue(p.buildEvent(sc, ex, time.Now()))
}

// decoded undoes gzip, the one encoding LLM APIs commonly apply, within the
// same size cap; anything else is returned as is (and simply fails to parse).
func (p *Policy) decoded(ex *exchange) []byte {
	raw := ex.body.Bytes()
	if ex.contentEncoding != "gzip" {
		return raw
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil
	}
	defer func() { _ = zr.Close() }()
	out, err := io.ReadAll(io.LimitReader(zr, int64(p.cfg.MaxBufferedBytes)+1))
	if err != nil || len(out) > p.cfg.MaxBufferedBytes {
		return nil
	}
	return out
}

// ─── Event ───────────────────────────────────────────────────────────────────

func (p *Policy) buildEvent(sc *policy.SharedContext, ex *exchange, end time.Time) *moesifEvent {
	md := map[string]interface{}{
		"source":        "moesif-claims-analytics",
		"correlationId": sc.RequestID,
		"apiId":         sc.APIId,
		"apiName":       sc.APIName,
		"apiVersion":    sc.APIVersion,
		"apiContext":    sc.APIContext,
		"apiType":       string(sc.APIKind),
		"subType":       string(sc.APIKind),
		"projectId":     sc.ProjectID,
		"requestSize":   ex.requestSize,
		"responseSize":  ex.responseSize,
		"hour":          ex.start.UTC().Hour(),
		"stream":        ex.streamed,
	}
	if p.route != "" {
		md["routeName"] = p.route
	}
	if sc.OperationPath != "" {
		md["apiResourceTemplate"] = sc.OperationPath
	}
	if ex.contentType != "" {
		md["responseContentType"] = ex.contentType
	}

	// Latencies, in ms, measured at this policy's position in the chain:
	// backendLatency runs from the request leaving this policy to the end of the
	// response body, so it includes request policies listed after this one.
	forwarded := ex.forwarded
	if forwarded.IsZero() {
		forwarded = ex.start
	}
	md["duration"] = end.Sub(ex.start).Milliseconds()
	md["backendLatency"] = end.Sub(forwarded).Milliseconds()
	if !ex.respHeaders.IsZero() {
		md["timeToFirstByte"] = ex.respHeaders.Sub(forwarded).Milliseconds()
	}

	isLLM := sc.APIKind == policy.APIKindLlmProxy || sc.APIKind == policy.APIKindLlmProvider
	if isLLM {
		md["isEgress"] = true
		model := ex.usage.Model
		if model == "" {
			model = ex.requestedModel
		}
		if model != "" {
			md["model"] = model
		}
		if ex.requestedModel != "" {
			md["requestedModel"] = ex.requestedModel
		}
		vendor := p.cfg.VendorName
		if vendor == "" {
			vendor = ex.usage.Vendor
		}
		if vendor != "" {
			md["vendorName"] = vendor
		}
		// Sent together, zeros included, whenever the response reported usage, so
		// a 0 always means "none" and an absent field means "not reported".
		if ex.usage.seen {
			md["promptTokens"] = ex.usage.PromptTokens // the provider's own figure
			md["completionTokens"] = ex.usage.CompletionTokens
			md["totalTokens"] = ex.usage.total()
			md["cacheReadTokens"] = ex.usage.CacheReadTokens
			md["cacheCreationTokens"] = ex.usage.CacheCreationTokens
			md["inputTokensTotal"] = ex.usage.inputTotal()
		}
		if raw, ok := sc.Metadata[llmCostKey]; ok {
			if cost, ok := toFloat(raw); ok {
				md["llmCost"] = cost
			}
		}
	}

	claims, userID, companyID := resolveClaims(&p.cfg, sc.AuthContext)
	if ac := sc.AuthContext; ac != nil {
		auth := map[string]interface{}{"authenticated": ac.Authenticated}
		if ac.AuthType != "" {
			auth["type"] = ac.AuthType
		}
		if ac.CredentialID != "" {
			auth["credentialId"] = ac.CredentialID
		}
		md["auth"] = auth
	}
	if claims != nil {
		md["claims"] = claims
	}

	reqHeaders := map[string]string{}
	if ex.userAgent != "" {
		reqHeaders["User-Agent"] = ex.userAgent
	}
	respHeaders := map[string]string{}
	if ex.contentType != "" {
		respHeaders["Content-Type"] = ex.contentType
	}

	return &moesifEvent{
		Request: moesifRequest{
			Time:       ex.start.UTC(),
			URI:        ex.uri,
			Verb:       ex.method,
			APIVersion: sc.APIVersion,
			IPAddress:  ex.clientIP,
			Headers:    reqHeaders,
		},
		Response: moesifResponse{
			Time:    end.UTC(),
			Status:  ex.status,
			Headers: respHeaders,
		},
		UserID:        userID,
		CompanyID:     companyID,
		TransactionID: transactionID(sc.RequestID),
		Direction:     "Incoming",
		Metadata:      md,
	}
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

func first(h *policy.Headers, name string) string {
	if v := h.Get(name); len(v) > 0 {
		return strings.TrimSpace(v[0])
	}
	return ""
}

func clientIP(h *policy.Headers) string {
	if xff := first(h, "x-forwarded-for"); xff != "" {
		ip, _, _ := strings.Cut(xff, ",")
		return strings.TrimSpace(ip)
	}
	return first(h, "x-envoy-external-address")
}

// transactionID passes the request id on only when it has Moesif's expected
// 36-character UUID form; Moesif uses it to de-duplicate retried batches.
func transactionID(id string) string {
	if len(id) == 36 && strings.Count(id, "-") == 4 {
		return id
	}
	return ""
}

func toFloat(v interface{}) (float64, bool) {
	switch val := v.(type) {
	case float64:
		return val, true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(val), 64)
		return f, err == nil
	}
	return 0, false
}

// Compile-time checks that every phase the Mode declares has its method.
var (
	_ policy.RequestHeaderPolicy     = (*Policy)(nil)
	_ policy.RequestPolicy           = (*Policy)(nil)
	_ policy.ResponseHeaderPolicy    = (*Policy)(nil)
	_ policy.StreamingResponsePolicy = (*Policy)(nil)
)
