// Package relay posts messages to streams on behalf of API users, out of the
// service's own funds, within limits.
package relay

import (
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/botreevo/event-log/internal/chain"
	"github.com/botreevo/event-log/internal/store"
)

type Limits struct {
	MaxMessageBytes       int      // one message
	MaxBatchBytes         int      // one transaction
	MaxQueue              int      // messages waiting, across all streams
	ClientMessagesPerHour int      // per client address
	ClientBytesPerDay     int      // per client address
	MaxFeeWei             *big.Int // congestion fee the relay will pay for one batch
	DailyBudgetWei        *big.Int // everything the relay may spend per UTC day: gas, L1 data and congestion fees
}

// LimitError is a refusal the client can do something about (or wait out).
type LimitError struct {
	Status int // suggested HTTP status
	Msg    string
}

func (e *LimitError) Error() string { return e.Msg }

type Submission struct {
	ID     string       `json:"id"`
	Status string       `json:"status"` // queued, sent, included, failed
	Tx     *common.Hash `json:"tx,omitempty"`
	Index  *uint64      `json:"index,omitempty"`
	Error  string       `json:"error,omitempty"`

	stream  common.Hash
	data    []byte
	updated time.Time
}

type usage struct {
	hour, day   int64
	msgs, bytes int
}

type Relay struct {
	Chain    *chain.Client
	Key      *ecdsa.PrivateKey
	Store    *store.Store // remembers today's spend across restarts
	Limits   Limits
	Interval time.Duration // how often queued messages are batched into a transaction
	Log      *slog.Logger
	Known    func(common.Hash) bool // streams the relay will post to
	OnAppend func()                 // called after a batch is included
	Now      func() time.Time

	mu      sync.Mutex
	queue   []*Submission
	subs    map[string]*Submission
	clients map[string]*usage
	spent   *big.Int // wei spent on spentDay
	spentAt int64
	balance *big.Int
}

func (r *Relay) Address() common.Address { return crypto.PubkeyToAddress(r.Key.PublicKey) }

func (r *Relay) now() time.Time {
	if r.Now != nil {
		return r.Now()
	}
	return time.Now()
}

// Balance is the relay account's balance as of the last check, nil before the first.
func (r *Relay) Balance() *big.Int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.balance
}

func (r *Relay) init() {
	if r.subs != nil {
		return
	}
	r.subs = map[string]*Submission{}
	r.clients = map[string]*usage{}
	r.spent = new(big.Int)
	if v, ok, _ := r.Store.GetKV("relay.spent"); ok {
		var day int64
		var wei string
		if _, err := fmt.Sscanf(v, "%d %s", &day, &wei); err == nil {
			r.spentAt = day
			r.spent.SetString(wei, 10)
		}
	}
}

// rollDay resets the spend counter when the UTC day changes. Caller holds mu.
func (r *Relay) rollDay() {
	if day := r.now().Unix() / 86400; day != r.spentAt {
		r.spentAt = day
		r.spent = new(big.Int)
	}
}

// Submit queues a message. client identifies who is asking, for rate limits.
func (r *Relay) Submit(client string, stream common.Hash, data []byte) (*Submission, error) {
	if !r.Known(stream) {
		return nil, &LimitError{404, "this relay does not post to that stream"}
	}
	if len(data) > r.Limits.MaxMessageBytes {
		return nil, &LimitError{413, fmt.Sprintf("message is %d bytes; the relay takes up to %d", len(data), r.Limits.MaxMessageBytes)}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.init()
	r.rollDay()
	if r.balance != nil && r.balance.Sign() == 0 {
		return nil, &LimitError{503, "the relay account has no funds"}
	}
	if r.spent.Cmp(r.Limits.DailyBudgetWei) >= 0 {
		return nil, &LimitError{503, "the relay has spent its budget for today; post with your own wallet, or try after midnight UTC"}
	}
	if len(r.queue) >= r.Limits.MaxQueue {
		return nil, &LimitError{503, "the relay queue is full; try again shortly"}
	}
	now := r.now().Unix()
	u := r.clients[client]
	if u == nil {
		u = &usage{}
		r.clients[client] = u
	}
	if u.hour != now/3600 {
		u.hour, u.msgs = now/3600, 0
	}
	if u.day != now/86400 {
		u.day, u.bytes = now/86400, 0
	}
	if u.msgs >= r.Limits.ClientMessagesPerHour {
		return nil, &LimitError{429, fmt.Sprintf("limit of %d messages per hour reached", r.Limits.ClientMessagesPerHour)}
	}
	if u.bytes+len(data) > r.Limits.ClientBytesPerDay {
		return nil, &LimitError{429, fmt.Sprintf("limit of %d bytes per day reached", r.Limits.ClientBytesPerDay)}
	}
	u.msgs++
	u.bytes += len(data)

	var raw [12]byte
	rand.Read(raw[:])
	sub := &Submission{ID: hex.EncodeToString(raw[:]), Status: "queued", stream: stream, data: data, updated: r.now()}
	r.subs[sub.ID] = sub
	r.queue = append(r.queue, sub)
	return sub.public(), nil
}

func (s *Submission) public() *Submission {
	c := *s
	return &c
}

func (r *Relay) Status(id string) (*Submission, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, ok := r.subs[id]
	if !ok {
		return nil, false
	}
	return s.public(), true
}

// Run batches and posts queued messages until ctx is done.
func (r *Relay) Run(ctx context.Context) {
	r.mu.Lock()
	r.init()
	r.mu.Unlock()
	t := time.NewTicker(r.Interval)
	defer t.Stop()
	for tick := 0; ; tick++ {
		if tick%30 == 0 {
			r.refreshBalance(ctx)
			r.forget()
		}
		for {
			batch := r.take()
			if len(batch) == 0 {
				break
			}
			r.post(ctx, batch)
			if ctx.Err() != nil {
				return
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (r *Relay) refreshBalance(ctx context.Context) *big.Int {
	bal, err := r.Chain.Backend.BalanceAt(ctx, r.Address(), nil)
	if err != nil {
		return nil
	}
	r.mu.Lock()
	r.balance = bal
	r.mu.Unlock()
	return bal
}

// forget drops finished submissions after an hour, and idle clients' counters.
func (r *Relay) forget() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	for id, s := range r.subs {
		if (s.Status == "included" || s.Status == "failed") && now.Sub(s.updated) > time.Hour {
			delete(r.subs, id)
		}
	}
	for c, u := range r.clients {
		if u.day != now.Unix()/86400 {
			delete(r.clients, c)
		}
	}
}

// take removes the next batch from the queue: the oldest message and every
// other queued message for the same stream that fits in one transaction.
func (r *Relay) take() []*Submission {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.queue) == 0 {
		return nil
	}
	stream := r.queue[0].stream
	var batch, rest []*Submission
	size := 0
	for _, s := range r.queue {
		if s.stream == stream && (len(batch) == 0 || size+len(s.data) <= r.Limits.MaxBatchBytes) {
			batch = append(batch, s)
			size += len(s.data)
		} else {
			rest = append(rest, s)
		}
	}
	r.queue = rest
	return batch
}

func (r *Relay) set(batch []*Submission, status, errMsg string, tx *common.Hash, start *uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, s := range batch {
		s.Status, s.Error, s.Tx, s.updated = status, errMsg, tx, r.now()
		if start != nil {
			idx := *start + uint64(i)
			s.Index = &idx
		}
	}
}

func (r *Relay) post(ctx context.Context, batch []*Submission) {
	stream := batch[0].stream
	fail := func(err error) {
		r.Log.Warn("relay batch failed", "stream", stream, "messages", len(batch), "err", err)
		r.set(batch, "failed", err.Error(), batch[0].Tx, nil)
	}
	r.mu.Lock()
	r.rollDay()
	over := r.spent.Cmp(r.Limits.DailyBudgetWei) >= 0
	r.mu.Unlock()
	if over {
		fail(errors.New("the relay has spent its budget for today"))
		return
	}
	msgs := make([][]byte, len(batch))
	for i, s := range batch {
		msgs[i] = s.data
	}
	fee, err := r.Chain.Quote(ctx, stream, msgs)
	if err != nil {
		fail(err)
		return
	}
	if fee.Cmp(r.Limits.MaxFeeWei) > 0 {
		fail(fmt.Errorf("the stream is congested: the fee is %s wei and the relay pays at most %s", fee, r.Limits.MaxFeeWei))
		return
	}
	// Allow for the fee moving before inclusion, up to the limit. The contract refunds the excess.
	value := new(big.Int).Add(fee, new(big.Int).Div(fee, big.NewInt(8)))
	if value.Cmp(r.Limits.MaxFeeWei) > 0 {
		value.Set(r.Limits.MaxFeeWei)
	}
	before := r.refreshBalance(ctx)
	tx, err := r.Chain.Append(ctx, r.Key, stream, msgs, value)
	if err != nil {
		fail(err)
		return
	}
	hash := tx.Hash()
	r.set(batch, "sent", "", &hash, nil)

	receipt, err := r.wait(ctx, hash)
	if after := r.refreshBalance(ctx); before != nil && after != nil && before.Cmp(after) > 0 {
		r.mu.Lock()
		r.rollDay()
		r.spent.Add(r.spent, new(big.Int).Sub(before, after))
		r.Store.SetKV("relay.spent", fmt.Sprintf("%d %s", r.spentAt, r.spent))
		r.mu.Unlock()
	}
	if err != nil {
		fail(err)
		return
	}
	if receipt.Status != types.ReceiptStatusSuccessful {
		fail(errors.New("the transaction reverted"))
		return
	}
	start, err := r.Chain.AppendStart(receipt, stream)
	if err != nil {
		fail(err)
		return
	}
	r.set(batch, "included", "", &hash, &start)
	r.Log.Info("relayed", "stream", stream, "messages", len(batch), "start", start, "tx", hash)
	if r.OnAppend != nil {
		r.OnAppend()
	}
}

func (r *Relay) wait(ctx context.Context, hash common.Hash) (*types.Receipt, error) {
	deadline := time.After(2 * time.Minute)
	for {
		receipt, err := r.Chain.Backend.TransactionReceipt(ctx, hash)
		if err == nil && receipt != nil {
			return receipt, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline:
			return nil, errors.New("the transaction was not included within two minutes")
		case <-time.After(400 * time.Millisecond):
		}
	}
}

// Spent is what the relay has spent so far this UTC day.
func (r *Relay) Spent() *big.Int {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.init()
	r.rollDay()
	return new(big.Int).Set(r.spent)
}
