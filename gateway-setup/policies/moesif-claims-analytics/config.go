package moesifclaimsanalytics

import (
	"fmt"
	"math"
	"net/url"
	"strings"
	"time"
)

const (
	defaultBaseURL          = "https://api.moesif.net"
	defaultBatchSize        = 50
	defaultFlushInterval    = 5 * time.Second
	defaultQueueSize        = 10000
	defaultMaxBufferedBytes = 1 << 20
)

// config is the policy's parsed configuration: the per-API parameters plus the
// gateway-wide system parameters, which the engine merges into one map.
type config struct {
	Claims         []string
	UserIDClaim    string
	CompanyIDClaim string
	VendorName     string

	ApplicationID    string
	BaseURL          string
	BatchSize        int
	FlushInterval    time.Duration
	QueueSize        int
	MaxBufferedBytes int
}

func parseConfig(params map[string]interface{}) (config, error) {
	cfg := config{
		UserIDClaim:      "sub",
		BaseURL:          defaultBaseURL,
		BatchSize:        defaultBatchSize,
		FlushInterval:    defaultFlushInterval,
		QueueSize:        defaultQueueSize,
		MaxBufferedBytes: defaultMaxBufferedBytes,
	}

	if raw, ok := params["claims"]; ok && raw != nil {
		list, ok := raw.([]interface{})
		if !ok {
			return cfg, fmt.Errorf("'claims' must be an array of strings")
		}
		seen := make(map[string]bool, len(list))
		for i, item := range list {
			name, ok := item.(string)
			name = strings.TrimSpace(name)
			if !ok || name == "" {
				return cfg, fmt.Errorf("'claims[%d]' must be a non-empty string", i)
			}
			if !seen[name] {
				seen[name] = true
				cfg.Claims = append(cfg.Claims, name)
			}
		}
	}

	var err error
	if cfg.UserIDClaim, err = optionalString(params, "userIdClaim", cfg.UserIDClaim); err != nil {
		return cfg, err
	}
	if cfg.CompanyIDClaim, err = optionalString(params, "companyIdClaim", ""); err != nil {
		return cfg, err
	}
	if cfg.VendorName, err = optionalString(params, "vendorName", ""); err != nil {
		return cfg, err
	}
	if cfg.ApplicationID, err = optionalString(params, "application_id", ""); err != nil {
		return cfg, err
	}
	if cfg.BaseURL, err = optionalString(params, "base_url", cfg.BaseURL); err != nil {
		return cfg, err
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = defaultBaseURL
	}
	u, perr := url.Parse(cfg.BaseURL)
	if perr != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return cfg, fmt.Errorf("'base_url' must be an http(s) URL")
	}
	cfg.BaseURL = strings.TrimRight(cfg.BaseURL, "/")

	if cfg.BatchSize, err = positiveInt(params, "batch_size", cfg.BatchSize); err != nil {
		return cfg, err
	}
	seconds, err := positiveInt(params, "flush_interval_seconds", int(defaultFlushInterval/time.Second))
	if err != nil {
		return cfg, err
	}
	cfg.FlushInterval = time.Duration(seconds) * time.Second
	if cfg.QueueSize, err = positiveInt(params, "queue_size", cfg.QueueSize); err != nil {
		return cfg, err
	}
	if cfg.MaxBufferedBytes, err = positiveInt(params, "max_buffered_response_bytes", cfg.MaxBufferedBytes); err != nil {
		return cfg, err
	}
	return cfg, nil
}

func optionalString(params map[string]interface{}, key, fallback string) (string, error) {
	raw, ok := params[key]
	if !ok || raw == nil {
		return fallback, nil
	}
	s, ok := raw.(string)
	if !ok {
		return fallback, fmt.Errorf("'%s' must be a string", key)
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return fallback, nil
	}
	return s, nil
}

// positiveInt accepts the numeric shapes a parameter can arrive in: JSON numbers
// (float64), TOML/CEL integers (int64, uint64) and strings from template expansion.
func positiveInt(params map[string]interface{}, key string, fallback int) (int, error) {
	raw, ok := params[key]
	if !ok || raw == nil {
		return fallback, nil
	}
	var n int64
	switch v := raw.(type) {
	case int:
		n = int64(v)
	case int32:
		n = int64(v)
	case int64:
		n = v
	case uint64:
		if v > math.MaxInt32 {
			return fallback, fmt.Errorf("'%s' is too large", key)
		}
		n = int64(v)
	case float64:
		if v != math.Trunc(v) {
			return fallback, fmt.Errorf("'%s' must be an integer", key)
		}
		n = int64(v)
	case string:
		if strings.TrimSpace(v) == "" {
			return fallback, nil
		}
		if _, err := fmt.Sscan(strings.TrimSpace(v), &n); err != nil {
			return fallback, fmt.Errorf("'%s' must be an integer", key)
		}
	default:
		return fallback, fmt.Errorf("'%s' must be an integer", key)
	}
	if n <= 0 || n > math.MaxInt32 {
		return fallback, fmt.Errorf("'%s' must be between 1 and %d", key, math.MaxInt32)
	}
	return int(n), nil
}
