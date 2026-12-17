// Package follow keeps local copies of streams in step with the chain.
//
// It never scans block ranges. Each poll reads head() and, if the stream has
// moved, walks backwards through the Append events (each names the block of
// the one before) until it meets a batch it already has. The result is only
// accepted if the local tree then reproduces the on-chain root, so a reorg or
// a lying node shows up as a failed poll, and a reorg that removed messages
// we had stored is repaired by the same walk.
package follow

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/botreevo/event-log/internal/chain"
	"github.com/botreevo/event-log/internal/store"
	"github.com/botreevo/event-log/merkle"
)

type Stream struct {
	ID common.Hash

	mu        sync.RWMutex
	config    *chain.Config
	tree      merkle.Tree
	lastBlock uint64
	rewinds   uint64 // bumped whenever stored messages are dropped
	subs      map[chan struct{}]struct{}
}

type Snapshot struct {
	Config    *chain.Config // nil until the stream has been seen on chain
	Length    uint64
	Root      common.Hash
	LastBlock uint64
	Rewinds   uint64
}

func (s *Stream) Snapshot() Snapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	n := s.tree.Len()
	return Snapshot{s.config, n, s.tree.Root(n), s.lastBlock, s.rewinds}
}

// Proof returns the leaf hash, root and inclusion proof for index in the tree
// of the first length messages.
func (s *Stream) Proof(index, length uint64) (leaf, root merkle.Hash, proof []merkle.Hash, err error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if length > s.tree.Len() || index >= length {
		return leaf, root, nil, errors.New("index or length out of range")
	}
	return s.tree.LeafAt(index), s.tree.Root(length), s.tree.Proof(index, length), nil
}

// Subscribe returns a channel that receives a value after the stream changes.
func (s *Stream) Subscribe() (ch chan struct{}, cancel func()) {
	ch = make(chan struct{}, 1)
	s.mu.Lock()
	s.subs[ch] = struct{}{}
	s.mu.Unlock()
	return ch, func() {
		s.mu.Lock()
		delete(s.subs, ch)
		s.mu.Unlock()
	}
}

type Follower struct {
	Chain    *chain.Client
	Store    *store.Store
	Interval time.Duration
	Log      *slog.Logger

	mu      sync.RWMutex
	streams map[common.Hash]*Stream
	order   []common.Hash
	poke    chan struct{}
}

// Add starts following a stream, loading what is already stored.
func (f *Follower) Add(id common.Hash) (*Stream, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.streams[id]; ok {
		return s, nil
	}
	s := &Stream{ID: id, subs: map[chan struct{}]struct{}{}}
	err := f.Store.Each(id, func(m store.Message) {
		s.tree.Append(merkle.Leaf(m.Timestamp, m.Data))
		s.lastBlock = m.Block
	})
	if err != nil {
		return nil, err
	}
	if f.streams == nil {
		f.streams = map[common.Hash]*Stream{}
		f.poke = make(chan struct{}, 1)
	}
	f.streams[id] = s
	f.order = append(f.order, id)
	return s, nil
}

func (f *Follower) Stream(id common.Hash) *Stream {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.streams[id]
}

func (f *Follower) IDs() []common.Hash {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return append([]common.Hash(nil), f.order...)
}

// Poke asks for a poll now rather than at the next tick.
func (f *Follower) Poke() {
	select {
	case f.poke <- struct{}{}:
	default:
	}
}

// Run polls every stream until ctx is done.
func (f *Follower) Run(ctx context.Context) {
	t := time.NewTicker(f.Interval)
	defer t.Stop()
	failing := map[common.Hash]string{}
	for {
		for _, id := range f.IDs() {
			err := f.Sync(ctx, f.Stream(id))
			if ctx.Err() != nil {
				return
			}
			// Log a failure when it starts or changes, not on every poll.
			msg := ""
			if err != nil {
				msg = err.Error()
			}
			if msg != failing[id] {
				if err != nil {
					f.Log.Warn("sync failing", "stream", id, "err", err)
				} else {
					f.Log.Info("sync recovered", "stream", id)
				}
				failing[id] = msg
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-f.poke:
		}
	}
}

// Sync brings one stream up to the chain's current head.
func (f *Follower) Sync(ctx context.Context, s *Stream) error {
	if s.Snapshot().Config == nil {
		cfg, err := f.Chain.Config(ctx, s.ID)
		if err != nil {
			return err
		}
		s.mu.Lock()
		s.config = &cfg
		s.mu.Unlock()
	}
	head, err := f.Chain.Head(ctx, s.ID)
	if err != nil {
		return err
	}
	local := s.Snapshot()
	if head.Length == local.Length && head.Root == local.Root {
		return nil
	}

	// Walk back from the newest batch until one matches what is stored.
	var fresh []chain.Batch // newest first
	cut, want, block := uint64(0), head.Length, head.LastBlock
walk:
	for want > 0 {
		if block == 0 {
			return fmt.Errorf("append chain ended with %d messages unaccounted for", want)
		}
		batches, err := f.Chain.Batches(ctx, s.ID, block)
		if err != nil {
			return err
		}
		if len(batches) == 0 {
			return fmt.Errorf("no Append log in block %d (reorg, or the node is behind)", block)
		}
		for i := len(batches) - 1; i >= 0; i-- {
			b := batches[i]
			end := b.Start + uint64(len(b.Messages))
			if end != want || len(b.Messages) == 0 {
				return fmt.Errorf("batch in block %d covers [%d, %d), expected it to end at %d", block, b.Start, end, want)
			}
			if end <= local.Length {
				same, err := f.stored(s.ID, b)
				if err != nil {
					return err
				}
				if same {
					cut = end
					break walk
				}
			}
			fresh = append(fresh, b)
			want = b.Start
		}
		if prev := batches[0].PrevBlock; prev < block {
			block = prev
		} else if want > 0 {
			return fmt.Errorf("first batch in block %d points to block %d", block, prev)
		}
	}

	msgs := make([]store.Message, 0, head.Length-cut)
	for i := len(fresh) - 1; i >= 0; i-- {
		b := fresh[i]
		for j, data := range b.Messages {
			msgs = append(msgs, store.Message{Index: b.Start + uint64(j), Timestamp: b.Timestamp, Block: b.Block, Tx: b.Tx, Data: data})
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.tree.Len() != local.Length {
		return errors.New("stream changed during sync")
	}
	// Try the new tail on the tree; put the old one back if the root is wrong
	// or the write fails.
	old := make([]merkle.Hash, 0, local.Length-cut)
	for i := cut; i < local.Length; i++ {
		old = append(old, s.tree.LeafAt(i))
	}
	restore := func() {
		s.tree.Truncate(cut)
		for _, h := range old {
			s.tree.Append(h)
		}
	}
	s.tree.Truncate(cut)
	for _, m := range msgs {
		s.tree.Append(merkle.Leaf(m.Timestamp, m.Data))
	}
	if got := common.Hash(s.tree.Root(s.tree.Len())); got != head.Root {
		restore()
		return fmt.Errorf("events up to %d give root %s, contract says %s", head.Length, got, head.Root)
	}
	if err := f.Store.Replace(s.ID, cut, msgs); err != nil {
		restore()
		return err
	}
	s.lastBlock = head.LastBlock
	if cut < local.Length {
		s.rewinds++
		f.Log.Warn("reorg: replaced stored messages", "stream", s.ID, "from", cut, "had", local.Length, "now", head.Length)
	}
	for ch := range s.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	return nil
}

// stored reports whether the batch is exactly what is stored at its indices.
func (f *Follower) stored(id common.Hash, b chain.Batch) (bool, error) {
	have, err := f.Store.Range(id, b.Start, uint64(len(b.Messages)))
	if err != nil || len(have) != len(b.Messages) {
		return false, err
	}
	for i, m := range have {
		if m.Block != b.Block || m.Timestamp != b.Timestamp || m.Tx != b.Tx || !bytes.Equal(m.Data, b.Messages[i]) {
			return false, nil
		}
	}
	return true, nil
}
