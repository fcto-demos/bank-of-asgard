package moesifclaimsanalytics

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

// Moesif Collector API event shape (POST /v1/events/batch takes an array).
type moesifEvent struct {
	Request       moesifRequest          `json:"request"`
	Response      moesifResponse         `json:"response"`
	UserID        string                 `json:"user_id,omitempty"`
	CompanyID     string                 `json:"company_id,omitempty"`
	TransactionID string                 `json:"transaction_id,omitempty"`
	Direction     string                 `json:"direction,omitempty"`
	Metadata      map[string]interface{} `json:"metadata,omitempty"`
}

type moesifRequest struct {
	Time       time.Time         `json:"time"`
	URI        string            `json:"uri"`
	Verb       string            `json:"verb"`
	APIVersion string            `json:"api_version,omitempty"`
	IPAddress  string            `json:"ip_address,omitempty"`
	Headers    map[string]string `json:"headers"`
}

type moesifResponse struct {
	Time    time.Time         `json:"time"`
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
}

const (
	sendTimeout     = 10 * time.Second
	dropLogInterval = time.Minute
)

// publisher batches events to one Moesif application in the background. One is
// shared by every route that names the same application: GetPolicy runs once
// per route, and per-route senders would multiply connections and queues.
type publisher struct {
	endpoint  string
	appID     string
	batchSize int
	interval  time.Duration
	queue     chan *moesifEvent
	client    *http.Client

	dropped     atomic.Uint64
	lastDropLog atomic.Int64
}

var (
	publishersMu sync.Mutex
	publishers   = map[string]*publisher{}
)

func publisherFor(cfg *config) *publisher {
	key := cfg.BaseURL + "\x00" + cfg.ApplicationID
	publishersMu.Lock()
	defer publishersMu.Unlock()
	if p, ok := publishers[key]; ok {
		return p
	}
	p := &publisher{
		endpoint:  cfg.BaseURL + "/v1/events/batch",
		appID:     cfg.ApplicationID,
		batchSize: cfg.BatchSize,
		interval:  cfg.FlushInterval,
		queue:     make(chan *moesifEvent, cfg.QueueSize),
		client:    &http.Client{Timeout: sendTimeout},
	}
	go p.run()
	publishers[key] = p
	return p
}

// enqueue never blocks the request path: a full queue drops the event.
func (p *publisher) enqueue(e *moesifEvent) {
	select {
	case p.queue <- e:
	default:
		n := p.dropped.Add(1)
		now := time.Now().UnixNano()
		last := p.lastDropLog.Load()
		if now-last >= int64(dropLogInterval) && p.lastDropLog.CompareAndSwap(last, now) {
			slog.Warn("moesif-claims-analytics: event queue full, dropping events", "droppedTotal", n)
		}
	}
}

func (p *publisher) run() {
	ticker := time.NewTicker(p.interval)
	defer ticker.Stop()
	batch := make([]*moesifEvent, 0, p.batchSize)
	for {
		select {
		case e := <-p.queue:
			batch = append(batch, e)
			if len(batch) >= p.batchSize {
				p.send(batch)
				batch = batch[:0]
			}
		case <-ticker.C:
			if len(batch) > 0 {
				p.send(batch)
				batch = batch[:0]
			}
		}
	}
}

// send makes one attempt; analytics is best effort and a retry queue would
// compete with live traffic for memory. Failures are logged without the body,
// which holds claims.
func (p *publisher) send(batch []*moesifEvent) {
	body, err := json.Marshal(batch)
	if err != nil {
		slog.Error("moesif-claims-analytics: could not encode events", "count", len(batch), "error", err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), sendTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.endpoint, bytes.NewReader(body))
	if err != nil {
		slog.Error("moesif-claims-analytics: could not build request", "error", err)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Moesif-Application-Id", p.appID)
	resp, err := p.client.Do(req)
	if err != nil {
		slog.Warn("moesif-claims-analytics: sending events failed", "count", len(batch), "error", err)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()
	if resp.StatusCode >= 300 {
		slog.Warn("moesif-claims-analytics: Moesif rejected events", "count", len(batch), "status", resp.StatusCode)
		return
	}
	slog.Debug("moesif-claims-analytics: events sent", "count", len(batch))
}
