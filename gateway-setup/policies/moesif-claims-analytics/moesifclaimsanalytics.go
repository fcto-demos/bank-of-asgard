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

	// sourceName marks this policy's events (metadata.source), so they can be
	// told apart from the built-in publisher's in a shared Moesif application.
	sourceName = "moesif-claims-analytics"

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

	status       int
	contentType  string
	responseSize int

	sse      *sseScanner
	body     bytes.Buffer
	overflow bool
	usage    usage
	mcp      *mcpInfo // set for MCP APIs only
}

// onSSEData routes one streamed JSON message to whichever reader this API needs.
func (ex *exchange) onSSEData(data []byte) {
	if ex.mcp != nil {
		ex.mcp.applyResponse(data)
		return
	}
	ex.usage.sseData(data)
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
	if reqCtx.SharedContext.APIKind == policy.APIKindMCP {
		ex.mcp = &mcpInfo{sessionID: first(reqCtx.Headers, "mcp-session-id")}
	}
	return policy.UpstreamRequestHeaderModifications{}
}

func (p *Policy) OnRequestBody(_ context.Context, reqCtx *policy.RequestContext, _ map[string]interface{}) policy.RequestAction {
	if p.publisher == nil {
		return policy.UpstreamRequestModifications{}
	}
	ex := stateOf(reqCtx.SharedContext, true)
	if reqCtx.SharedContext.APIKind == policy.APIKindMCP && ex.mcp == nil {
		ex.mcp = &mcpInfo{}
	}
	if reqCtx.Body != nil && reqCtx.Body.Present {
		ex.requestSize = len(reqCtx.Body.Content)
		if ex.mcp != nil {
			ex.mcp.applyRequest(reqCtx.Body.Content)
			ex.forwarded = time.Now()
			return policy.UpstreamRequestModifications{}
		}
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
	if ex.mcp != nil && ex.mcp.sessionID == "" {
		ex.mcp.sessionID = first(respCtx.ResponseHeaders, "mcp-session-id") // issued by initialize
	}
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
		ex.sse.feed(data, ex.onSSEData)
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
		ex.sse.flush(ex.onSSEData)
	} else if !ex.overflow && ex.body.Len() > 0 {
		if ex.mcp != nil {
			ex.mcp.applyResponse(p.decoded(ex))
		} else {
			ex.usage.applyJSON(p.decoded(ex))
		}
	}
	p.publisher.enqueue(p.buildEvent(sc, ex, time.Now()))
}

// decoded undoes gzip, the one encoding LLM APIs commonly apply, within the
// same size cap; anything else is returned as is (and simply fails to parse).
//
// The body itself decides, not the content-encoding header: the gateway hands
// policies a body it has already decompressed while the header still says
// gzip (seen with clients sending Accept-Encoding: gzip, such as httpx), so
// only a body starting with the gzip magic bytes is gunzipped.
func (p *Policy) decoded(ex *exchange) []byte {
	raw := ex.body.Bytes()
	if !isGzip(raw) {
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

// isGzip reports whether b starts with the gzip magic bytes (RFC 1952).
func isGzip(b []byte) bool {
	return len(b) >= 2 && b[0] == 0x1f && b[1] == 0x8b
}

// ─── Event ───────────────────────────────────────────────────────────────────

// buildEvent writes the metadata under the keys and nesting the gateway's
// built-in Moesif publisher uses (aiMetadata, aiTokenUsage, mcpAnalytics,
// applicationName, error*, …), so existing Moesif dashboards and charts read
// these events unchanged. What the built-in event does not have is added under
// new keys only: source, routeName, stream, duration, timeToFirstByte, auth,
// claims, aiMetadata.requestedModel and the aiTokenUsage cache fields.
func (p *Policy) buildEvent(sc *policy.SharedContext, ex *exchange, end time.Time) *moesifEvent {
	md := map[string]interface{}{
		"source":        sourceName,
		"correlationId": sc.RequestID,
		"apiId":         sc.APIId,
		"apiName":       sc.APIName,
		"apiVersion":    sc.APIVersion,
		"apiContext":    sc.APIContext,
		"apiType":       string(sc.APIKind),
		"subType":       string(sc.APIKind),
		"projectId":     sc.ProjectID,
		"commonName":    "N/A", // the built-in event's constant: no client certificate
		"requestSize":   ex.requestSize,
		"responseSize":  ex.responseSize,
		"stream":        ex.streamed,
	}
	if appID, appName := resolveApplication(sc.AuthContext, sc.Metadata); appID != "" || appName != "" {
		if appID != "" {
			md["applicationId"] = appID
		}
		if appName != "" {
			md["applicationName"] = appName
		}
	}
	if ex.status >= 400 {
		// The built-in event classifies gateway faults (AUTH, THROTTLED,
		// TARGET_CONNECTIVITY) from Envoy's response flags, which a policy cannot
		// see. The errors that reach this policy are the upstream's own responses,
		// which the built-in event files as OTHER / UNCLASSIFIED too.
		md["errorType"] = "OTHER"
		md["errorCode"] = ex.status
		md["errorMessage"] = "UNCLASSIFIED"
		md["error"] = map[string]interface{}{"errorCode": ex.status, "errorMessage": "UNCLASSIFIED"}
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
		ai := map[string]interface{}{}
		if sc.APIVersion != "" {
			ai["vendorVersion"] = sc.APIVersion // what the built-in event reports here
		}
		model := ex.usage.Model
		if model == "" {
			model = ex.requestedModel
		}
		if model != "" {
			ai["model"] = model
		}
		if ex.requestedModel != "" {
			ai["requestedModel"] = ex.requestedModel
		}
		vendor := p.cfg.VendorName
		if vendor == "" {
			vendor = ex.usage.Vendor
		}
		if vendor != "" {
			ai["vendorName"] = vendor
		}
		if raw, ok := sc.Metadata[llmCostKey]; ok {
			if cost, ok := toFloat(raw); ok {
				ai["llmCost"] = cost
			}
		}
		md["aiMetadata"] = ai

		tokens := map[string]interface{}{"hour": ex.start.UTC().Hour()}
		// Sent together, zeros included, whenever the response reported usage, so
		// a 0 always means "none" and an absent field means "not reported".
		if ex.usage.seen {
			tokens["promptTokens"] = ex.usage.PromptTokens // the provider's own figure
			tokens["completionTokens"] = ex.usage.CompletionTokens
			tokens["totalTokens"] = ex.usage.total()
			tokens["cacheReadTokens"] = ex.usage.CacheReadTokens
			tokens["cacheCreationTokens"] = ex.usage.CacheCreationTokens
			tokens["inputTokensTotal"] = ex.usage.inputTotal()
		}
		md["aiTokenUsage"] = tokens
	}
	if ex.mcp != nil {
		if mcp := ex.mcp.metadata(); mcp != nil {
			md["mcpAnalytics"] = mcp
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
