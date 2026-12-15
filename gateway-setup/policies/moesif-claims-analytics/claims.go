package moesifclaimsanalytics

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	policy "github.com/wso2/api-platform/sdk/core/policy/v1alpha2"
)

// lookupClaim resolves a claim name against the auth chain, newest layer first,
// and returns the first layer that carries it.
//
// jwt-auth moves the registered claims into typed AuthContext fields and keeps
// every other claim in TypedProperties (native types) and Properties (strings),
// so the standard names are mapped back here.
func lookupClaim(ac *policy.AuthContext, name string) (interface{}, bool) {
	for layer := ac; layer != nil; layer = layer.Previous {
		if v, ok := lookupInLayer(layer, name); ok {
			return v, true
		}
	}
	return nil, false
}

func lookupInLayer(ac *policy.AuthContext, name string) (interface{}, bool) {
	switch name {
	case "sub":
		return nonEmpty(ac.Subject)
	case "iss":
		return nonEmpty(ac.Issuer)
	case "jti":
		return nonEmpty(ac.TokenId)
	case "aud":
		if len(ac.Audience) == 0 {
			return nil, false
		}
		if len(ac.Audience) == 1 {
			return ac.Audience[0], true
		}
		return append([]string(nil), ac.Audience...), true
	case "scope", "scp":
		if len(ac.Scopes) == 0 {
			return nil, false
		}
		scopes := make([]string, 0, len(ac.Scopes))
		for s, granted := range ac.Scopes {
			if granted {
				scopes = append(scopes, s)
			}
		}
		sort.Strings(scopes)
		return strings.Join(scopes, " "), true
	}

	if v, ok := walk(ac.TypedProperties, name); ok {
		return v, true
	}
	// Top-level claims only: Properties holds values flattened to strings, so a
	// dotted path cannot reach into them.
	if s, ok := ac.Properties[name]; ok && s != "" {
		return s, true
	}
	return nil, false
}

// walk follows a dotted path through nested claim objects. A claim whose own
// name contains a dot is tried whole first, so "https://example.com/role" style
// namespaced claims still resolve.
func walk(props map[string]interface{}, path string) (interface{}, bool) {
	if props == nil {
		return nil, false
	}
	if v, ok := props[path]; ok && v != nil {
		return v, true
	}
	head, rest, found := strings.Cut(path, ".")
	if !found {
		return nil, false
	}
	child, ok := props[head].(map[string]interface{})
	if !ok {
		return nil, false
	}
	return walk(child, rest)
}

func nonEmpty(s string) (interface{}, bool) {
	if s == "" {
		return nil, false
	}
	return s, true
}

// claimString renders a claim for Moesif's user_id / company_id fields, which
// are strings. Objects and arrays are JSON-encoded; a JSON number stays in its
// short form.
func claimString(v interface{}) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return val
	case float64:
		if val == float64(int64(val)) {
			return fmt.Sprintf("%d", int64(val))
		}
		return fmt.Sprintf("%g", val)
	case bool:
		return fmt.Sprintf("%t", val)
	default:
		b, err := json.Marshal(val)
		if err != nil {
			return ""
		}
		return string(b)
	}
}

// anonymousUser is the user_id the built-in publisher sends when the request
// names no user; using the same value keeps Moesif's user counts comparable.
const anonymousUser = "anonymous"

// applicationIDMetadataKey is where jwt-auth (from a key manager's
// applicationIdClaim) and api-key-auth leave the calling application's id.
const applicationIDMetadataKey = "x-wso2-application-id"

// resolveApplication finds the calling application the way the built-in
// analytics does: api-key-auth puts its name and id in AuthContext.Properties
// (ApplicationName, ApplicationID); jwt-auth can only supply an id, through
// SharedContext.Metadata.
func resolveApplication(ac *policy.AuthContext, metadata map[string]interface{}) (id, name string) {
	for layer := ac; layer != nil && (id == "" || name == ""); layer = layer.Previous {
		if id == "" {
			id = layer.Properties["ApplicationID"]
		}
		if name == "" {
			name = layer.Properties["ApplicationName"]
		}
	}
	if id == "" {
		id, _ = metadata[applicationIDMetadataKey].(string)
	}
	return id, name
}

// resolveClaims builds the metadata.claims object, plus the Moesif user and
// company ids. user_id is never empty: without a user it is "anonymous".
func resolveClaims(cfg *config, ac *policy.AuthContext) (claims map[string]interface{}, userID, companyID string) {
	if ac == nil {
		return nil, anonymousUser, ""
	}
	for _, name := range cfg.Claims {
		if v, ok := lookupClaim(ac, name); ok {
			if claims == nil {
				claims = make(map[string]interface{}, len(cfg.Claims))
			}
			claims[name] = v
		}
	}
	if cfg.UserIDClaim != "" {
		if v, ok := lookupClaim(ac, cfg.UserIDClaim); ok {
			userID = claimString(v)
		}
	}
	if userID == "" {
		userID = ac.Subject
	}
	if userID == "" {
		userID = anonymousUser
	}
	if cfg.CompanyIDClaim != "" {
		if v, ok := lookupClaim(ac, cfg.CompanyIDClaim); ok {
			companyID = claimString(v)
		}
	}
	return claims, userID, companyID
}
