// Package api serves followed streams over HTTP and accepts messages for the relay.
package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"

	"github.com/botreevo/event-log/internal/chain"
	"github.com/botreevo/event-log/internal/follow"
	"github.com/botreevo/event-log/internal/relay"
	"github.com/botreevo/event-log/internal/store"
	"github.com/botreevo/event-log/merkle"
)

type Server struct {
	ChainID  *big.Int
	Chain    *chain.Client
	Follower *follow.Follower
	Store    *store.Store
	Relay    *relay.Relay // nil when the relay is off
	// TrustProxy takes the client address from the last X-Forwarded-For entry,
	// for running behind a reverse proxy that sets it.
	TrustProxy bool
}

const maxPage = 500

type message struct {
	Index     uint64        `json:"index"`
	Timestamp uint64        `json:"timestamp"`
	Block     uint64        `json:"block"`
	Tx        common.Hash   `json:"tx"`
	Data      hexutil.Bytes `json:"data"`
}

func toMessage(m store.Message) message {
	return message{m.Index, m.Timestamp, m.Block, m.Tx, m.Data}
}

type configJSON struct {
	TargetBytesPerDay string `json:"targetBytesPerDay"`
	FreeBytes         string `json:"freeBytes"`
	DoublingBytes     string `json:"doublingBytes"`
	InitialWeiPerByte string `json:"initialWeiPerByte"`
	MessageOverhead   string `json:"messageOverhead"`
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok\n") })
	mux.HandleFunc("GET /v1/info", s.info)
	mux.HandleFunc("GET /v1/streams/{id}", s.stream)
	mux.HandleFunc("GET /v1/streams/{id}/messages", s.messages)
	mux.HandleFunc("GET /v1/streams/{id}/proof", s.proof)
	mux.HandleFunc("GET /v1/streams/{id}/events", s.events)
	mux.HandleFunc("POST /v1/streams/{id}/messages", s.post)
	mux.HandleFunc("GET /v1/submissions/{id}", s.submission)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Everything here is public data or rate-limited by address, so any origin may call it.
		w.Header().Set("Access-Control-Allow-Origin", "*")
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			w.Header().Set("Access-Control-Max-Age", "86400")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (s *Server) lookup(w http.ResponseWriter, r *http.Request) *follow.Stream {
	raw := r.PathValue("id")
	b, err := hexutil.Decode(raw)
	if err != nil || len(b) != 32 {
		fail(w, 400, "stream id must be 32 bytes of 0x-prefixed hex")
		return nil
	}
	st := s.Follower.Stream(common.BytesToHash(b))
	if st == nil {
		fail(w, 404, "this service does not follow that stream")
	}
	return st
}

func uintParam(r *http.Request, name string) (v uint64, present bool, err error) {
	raw := r.URL.Query().Get(name)
	if raw == "" {
		return 0, false, nil
	}
	v, err = strconv.ParseUint(raw, 10, 64)
	if err != nil {
		err = fmt.Errorf("%s must be a non-negative integer", name)
	}
	return v, true, err
}

func (s *Server) info(w http.ResponseWriter, r *http.Request) {
	type relayInfo struct {
		Enabled                  bool            `json:"enabled"`
		Address                  *common.Address `json:"address,omitempty"`
		BalanceWei               string          `json:"balanceWei,omitempty"`
		SpentTodayWei            string          `json:"spentTodayWei,omitempty"`
		DailyBudgetWei           string          `json:"dailyBudgetWei,omitempty"`
		MaxMessageBytes          int             `json:"maxMessageBytes,omitempty"`
		MaxFeeWei                string          `json:"maxFeeWei,omitempty"`
		PerClientBytesPerDay     int             `json:"perClientBytesPerDay,omitempty"`
		PerClientMessagesPerHour int             `json:"perClientMessagesPerHour,omitempty"`
	}
	ri := relayInfo{}
	if s.Relay != nil {
		addr := s.Relay.Address()
		l := s.Relay.Limits
		bal := s.Relay.Balance()
		ri = relayInfo{
			Enabled: bal == nil || bal.Sign() > 0, Address: &addr,
			SpentTodayWei: s.Relay.Spent().String(), DailyBudgetWei: l.DailyBudgetWei.String(),
			MaxMessageBytes: l.MaxMessageBytes, MaxFeeWei: l.MaxFeeWei.String(),
			PerClientBytesPerDay: l.ClientBytesPerDay, PerClientMessagesPerHour: l.ClientMessagesPerHour,
		}
		if bal != nil {
			ri.BalanceWei = bal.String()
		}
	}
	writeJSON(w, 200, map[string]any{
		"chainId":  s.ChainID.Uint64(),
		"contract": s.Chain.Address,
		"streams":  s.Follower.IDs(),
		"relay":    ri,
	})
}

func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	st := s.lookup(w, r)
	if st == nil {
		return
	}
	snap := st.Snapshot()
	out := map[string]any{"id": st.ID, "length": snap.Length, "root": snap.Root, "lastBlock": snap.LastBlock}
	if c := snap.Config; c != nil {
		out["config"] = configJSON{
			strconv.FormatUint(c.TargetBytesPerDay, 10), strconv.FormatUint(c.FreeBytes, 10),
			strconv.FormatUint(c.DoublingBytes, 10), strconv.FormatUint(c.InitialWeiPerByte, 10),
			strconv.FormatUint(uint64(c.MessageOverhead), 10),
		}
	}
	writeJSON(w, 200, out)
}

func (s *Server) messages(w http.ResponseWriter, r *http.Request) {
	st := s.lookup(w, r)
	if st == nil {
		return
	}
	snap := st.Snapshot()
	start, _, err1 := uintParam(r, "start")
	limit, hasLimit, err2 := uintParam(r, "limit")
	tail, hasTail, err3 := uintParam(r, "tail")
	if err := errors.Join(err1, err2, err3); err != nil {
		fail(w, 400, err.Error())
		return
	}
	if !hasLimit {
		limit = 100
	}
	if hasTail {
		limit = min(tail, snap.Length)
		start = snap.Length - min(limit, maxPage)
	}
	limit = min(limit, maxPage)
	// Never return more than the snapshot describes, even if a sync lands meanwhile.
	if start >= snap.Length {
		limit = 0
	} else {
		limit = min(limit, snap.Length-start)
	}
	msgs, err := s.Store.Range(st.ID, start, limit)
	if err != nil {
		fail(w, 500, "storage error")
		return
	}
	out := make([]message, len(msgs))
	for i, m := range msgs {
		out[i] = toMessage(m)
	}
	writeJSON(w, 200, map[string]any{"length": snap.Length, "root": snap.Root, "messages": out})
}

func (s *Server) proof(w http.ResponseWriter, r *http.Request) {
	st := s.lookup(w, r)
	if st == nil {
		return
	}
	index, hasIndex, err1 := uintParam(r, "index")
	length, hasLength, err2 := uintParam(r, "length")
	if err := errors.Join(err1, err2); err != nil || !hasIndex {
		fail(w, 400, "index is required; index and length must be non-negative integers")
		return
	}
	if !hasLength {
		length = st.Snapshot().Length
	}
	_, root, proof, err := st.Proof(index, length)
	if err != nil {
		fail(w, 404, "no such message in a log of that length (the service may be behind the chain)")
		return
	}
	msgs, err := s.Store.Range(st.ID, index, 1)
	if err != nil || len(msgs) != 1 {
		fail(w, 500, "storage error")
		return
	}
	// A reorg between the two reads would pair a proof with the wrong message; check before answering.
	if !merkle.Verify(root, length, index, merkle.Leaf(msgs[0].Timestamp, msgs[0].Data), proof) {
		fail(w, 503, "the log changed while building the proof; retry")
		return
	}
	hashes := make([]common.Hash, len(proof))
	for i, h := range proof {
		hashes[i] = h
	}
	writeJSON(w, 200, map[string]any{
		"index": index, "length": length, "root": common.Hash(root),
		"timestamp": msgs[0].Timestamp, "data": hexutil.Bytes(msgs[0].Data), "proof": hashes,
	})
}

// events streams messages as Server-Sent Events: first any stored after the
// `after` index, then new ones as they arrive. If a reorg removes messages
// already sent, a `rewind` event says where the log now continues from.
func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	st := s.lookup(w, r)
	if st == nil {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		fail(w, 500, "streaming unsupported")
		return
	}
	snap := st.Snapshot()
	next := snap.Length
	if after, has, err := uintParam(r, "after"); err != nil {
		fail(w, 400, err.Error())
		return
	} else if has {
		next = min(after+1, snap.Length)
	}
	rewinds := snap.Rewinds
	ch, cancel := st.Subscribe()
	defer cancel()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	flusher.Flush()
	keepalive := time.NewTicker(25 * time.Second)
	defer keepalive.Stop()
	for {
		snap = st.Snapshot()
		if snap.Rewinds != rewinds {
			// We cannot tell how far back the reorg went, so restart the client from the stored tail.
			rewinds = snap.Rewinds
			next = min(next, snap.Length)
			fmt.Fprintf(w, "event: rewind\ndata: {\"length\":%d}\n\n", snap.Length)
		}
		for next < snap.Length {
			msgs, err := s.Store.Range(st.ID, next, min(snap.Length-next, maxPage))
			if err != nil || len(msgs) == 0 {
				return
			}
			for _, m := range msgs {
				b, _ := json.Marshal(toMessage(m))
				fmt.Fprintf(w, "event: message\nid: %d\ndata: %s\n\n", m.Index, b)
			}
			next += uint64(len(msgs))
		}
		flusher.Flush()
		select {
		case <-r.Context().Done():
			return
		case <-ch:
		case <-keepalive.C:
			io.WriteString(w, ": keepalive\n\n")
		}
	}
}

// client is the address rate limits are counted against: an IPv4 address, or
// an IPv6 /64, since one user typically controls a whole /64.
func (s *Server) client(r *http.Request) string {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	if s.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			host = strings.TrimSpace(parts[len(parts)-1])
		}
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	addr = addr.Unmap()
	if addr.Is6() {
		p, _ := addr.Prefix(64)
		return p.String()
	}
	return addr.String()
}

func (s *Server) post(w http.ResponseWriter, r *http.Request) {
	if s.Relay == nil {
		fail(w, 503, "this service does not relay messages")
		return
	}
	st := s.lookup(w, r)
	if st == nil {
		return
	}
	var body struct {
		Data *hexutil.Bytes `json:"data"`
		Text *string        `json:"text"`
	}
	// Hex doubles the size, plus JSON framing.
	r.Body = http.MaxBytesReader(w, r.Body, int64(s.Relay.Limits.MaxMessageBytes)*6+1024)
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		fail(w, 400, `body must be JSON: {"data":"0x…"} or {"text":"…"}`)
		return
	}
	var data []byte
	switch {
	case body.Data != nil && body.Text == nil:
		data = *body.Data
	case body.Text != nil && body.Data == nil:
		data = []byte(*body.Text)
	default:
		fail(w, 400, `give exactly one of "data" (0x-hex) or "text"`)
		return
	}
	sub, err := s.Relay.Submit(s.client(r), st.ID, data)
	var le *relay.LimitError
	if errors.As(err, &le) {
		fail(w, le.Status, le.Msg)
		return
	} else if err != nil {
		fail(w, 500, "internal error")
		return
	}
	writeJSON(w, 202, sub)
}

func (s *Server) submission(w http.ResponseWriter, r *http.Request) {
	if s.Relay == nil {
		fail(w, 404, "unknown submission")
		return
	}
	sub, ok := s.Relay.Status(r.PathValue("id"))
	if !ok {
		fail(w, 404, "unknown submission (finished ones are forgotten after an hour)")
		return
	}
	writeJSON(w, 200, sub)
}
