package moesifclaimsanalytics

import (
	"encoding/json"
	"strconv"
	"strings"
)

// mcpInfo collects what the gateway's analytics system policy publishes as
// metadata.mcpAnalytics for an MCP call, under the same keys, so the event looks
// the same to every Moesif chart that reads the built-in one.
type mcpInfo struct {
	sessionID      string
	method         string
	rpcID          string
	capabilityName string
	resourceURI    string
	clientInfo     map[string]interface{}
	serverInfo     map[string]interface{}
	isError        *bool
	errorCode      *int64
}

// capability mirrors the gateway's deriveMCPCapability.
func (m *mcpInfo) capability() string {
	switch {
	case strings.HasPrefix(m.method, "tools/"):
		return "TOOL"
	case strings.HasPrefix(m.method, "resources/"):
		return "RESOURCE"
	case strings.HasPrefix(m.method, "prompts/"):
		return "PROMPT"
	}
	return ""
}

// applyRequest reads a JSON-RPC request body. A batch (JSON array) or anything
// else that is not one object is left alone, as the gateway does.
func (m *mcpInfo) applyRequest(body []byte) {
	var req struct {
		Method string          `json:"method"`
		ID     json.RawMessage `json:"id"`
		Params struct {
			Name            string `json:"name"`
			URI             string `json:"uri"`
			ProtocolVersion string `json:"protocolVersion"`
			ClientInfo      struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"clientInfo"`
		} `json:"params"`
	}
	if json.Unmarshal(body, &req) != nil {
		return
	}
	m.method = req.Method
	m.rpcID = rpcIDString(req.ID)
	if strings.HasPrefix(req.Method, "resources/") {
		m.resourceURI = req.Params.URI // resources are addressed by URI, not by name
	} else {
		m.capabilityName = req.Params.Name
	}
	if p := req.Params; p.ProtocolVersion != "" || p.ClientInfo.Name != "" || p.ClientInfo.Version != "" {
		m.clientInfo = map[string]interface{}{
			"requestedProtocolVersion": p.ProtocolVersion,
			"name":                     p.ClientInfo.Name,
			"version":                  p.ClientInfo.Version,
		}
	}
}

// rpcIDString renders a JSON-RPC id, which may be a string or a number.
func rpcIDString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var f float64
	if json.Unmarshal(raw, &f) == nil {
		return strconv.FormatInt(int64(f), 10)
	}
	return ""
}

// applyResponse reads one JSON-RPC message from the response: the whole body,
// or one SSE data line. Server notifications and requests in a stream carry no
// result or error and are skipped; the first response message wins.
func (m *mcpInfo) applyResponse(data []byte) {
	if m.isError != nil {
		return
	}
	var msg struct {
		Result *struct {
			IsError         *bool  `json:"isError"`
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"serverInfo"`
		} `json:"result"`
		Error *struct {
			Code *float64 `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &msg) != nil || (msg.Result == nil && msg.Error == nil) {
		return
	}
	isError := false
	if msg.Error != nil {
		isError = true
		if msg.Error.Code != nil {
			code := int64(*msg.Error.Code)
			m.errorCode = &code
		}
	} else {
		if msg.Result.IsError != nil {
			isError = *msg.Result.IsError
		}
		if si := msg.Result.ServerInfo; si.Name != "" || si.Version != "" {
			m.serverInfo = map[string]interface{}{
				"protocolVersion": msg.Result.ProtocolVersion,
				"name":            si.Name,
				"version":         si.Version,
			}
		}
	}
	m.isError = &isError
}

// metadata is the mcpAnalytics object, or nil when nothing was learned.
func (m *mcpInfo) metadata() map[string]interface{} {
	out := map[string]interface{}{}
	set := func(k, v string) {
		if v != "" {
			out[k] = v
		}
	}
	set("sessionId", m.sessionID)
	set("jsonRpcMethod", m.method)
	set("jsonRpcId", m.rpcID)
	set("capability", m.capability())
	set("capabilityName", m.capabilityName)
	set("resourceUri", m.resourceURI)
	if m.clientInfo != nil {
		out["clientInfo"] = m.clientInfo
	}
	if m.serverInfo != nil {
		out["serverInfo"] = m.serverInfo
	}
	if m.isError != nil {
		out["isError"] = *m.isError
	}
	if m.errorCode != nil {
		out["errorCode"] = *m.errorCode
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
