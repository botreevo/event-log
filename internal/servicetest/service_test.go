// Package servicetest runs the follower, relay and HTTP API together against
// the real contract bytecode on go-ethereum's simulated chain.
package servicetest

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient/simulated"

	"github.com/botreevo/event-log/artifacts"
	"github.com/botreevo/event-log/internal/api"
	"github.com/botreevo/event-log/internal/chain"
	"github.com/botreevo/event-log/internal/follow"
	"github.com/botreevo/event-log/internal/relay"
	"github.com/botreevo/event-log/internal/store"
	"github.com/botreevo/event-log/merkle"
)

var canon = artifacts.EventLog.CanonicalStream

type env struct {
	t    *testing.T
	sim  *simulated.Backend
	cc   *chain.Client
	key  *ecdsa.PrivateKey
	db   *store.Store
	fol  *follow.Follower
	path string
}

func newEnv(t *testing.T) *env {
	key, _ := crypto.GenerateKey()
	addr := crypto.PubkeyToAddress(key.PublicKey)
	sim := simulated.NewBackend(types.GenesisAlloc{addr: {Balance: big.NewInt(1e18)}})
	t.Cleanup(func() { sim.Close() })
	e := &env{t: t, sim: sim, key: key, path: filepath.Join(t.TempDir(), "db.sqlite")}

	// The simulated chain has no deterministic deployment proxy, so deploy directly.
	ctx := context.Background()
	be := sim.Client()
	chainID, _ := be.ChainID(ctx)
	head, _ := be.HeaderByNumber(ctx, nil)
	tip, _ := be.SuggestGasTipCap(ctx)
	tx, err := types.SignNewTx(key, types.LatestSignerForChainID(chainID), &types.DynamicFeeTx{
		ChainID: chainID, Nonce: 0, Gas: 3_000_000, Data: artifacts.EventLog.Bytecode,
		GasTipCap: tip, GasFeeCap: new(big.Int).Add(tip, new(big.Int).Mul(head.BaseFee, big.NewInt(2))),
	})
	must(t, err)
	must(t, be.SendTransaction(ctx, tx))
	sim.Commit()
	receipt, err := be.TransactionReceipt(ctx, tx.Hash())
	for i := 0; err != nil && i < 200; i++ { // the simulated node indexes transactions asynchronously
		time.Sleep(5 * time.Millisecond)
		receipt, err = be.TransactionReceipt(ctx, tx.Hash())
	}
	must(t, err)
	if receipt.Status != 1 {
		t.Fatal("deployment reverted")
	}
	e.cc = &chain.Client{Backend: be, Address: receipt.ContractAddress}
	e.open()
	return e
}

func (e *env) open() {
	db, err := store.Open(e.path)
	must(e.t, err)
	e.t.Cleanup(func() { db.Close() })
	e.db = db
	e.fol = &follow.Follower{Chain: e.cc, Store: db, Interval: 20 * time.Millisecond, Log: slog.New(slog.DiscardHandler)}
	_, err = e.fol.Add(canon)
	must(e.t, err)
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (e *env) append(msgs ...string) {
	e.t.Helper()
	bs := make([][]byte, len(msgs))
	for i, m := range msgs {
		bs[i] = []byte(m)
	}
	_, err := e.cc.Append(context.Background(), e.key, canon, bs, new(big.Int))
	must(e.t, err)
}

func (e *env) sync() {
	e.t.Helper()
	must(e.t, e.fol.Sync(context.Background(), e.fol.Stream(canon)))
}

// agree fails unless the local copy matches the contract and holds want, in order.
func (e *env) agree(want ...string) {
	e.t.Helper()
	head, err := e.cc.Head(context.Background(), canon)
	must(e.t, err)
	snap := e.fol.Stream(canon).Snapshot()
	if snap.Length != head.Length || snap.Root != head.Root {
		e.t.Fatalf("local %d %s, chain %d %s", snap.Length, snap.Root, head.Length, head.Root)
	}
	msgs, err := e.db.Range(canon, 0, 1000)
	must(e.t, err)
	if len(msgs) != len(want) {
		e.t.Fatalf("stored %d messages, want %d", len(msgs), len(want))
	}
	for i, m := range msgs {
		if string(m.Data) != want[i] || m.Index != uint64(i) {
			e.t.Fatalf("message %d is %q (index %d), want %q", i, m.Data, m.Index, want[i])
		}
	}
}

func TestFollow(t *testing.T) {
	e := newEnv(t)
	e.sync()
	e.agree()

	e.append("a")
	e.sim.Commit()
	e.sync()
	e.agree("a")

	// Two batches in one block, then a batch of several, then empty blocks.
	e.append("b", "c")
	e.append("d")
	e.sim.Commit()
	e.append("e", "", "g")
	e.sim.Commit()
	e.sim.Commit()
	e.sync()
	e.agree("a", "b", "c", "d", "e", "", "g")

	// A restart reloads from disk and has nothing to fetch.
	e.db.Close()
	e.open()
	if n := e.fol.Stream(canon).Snapshot().Length; n != 7 {
		t.Fatalf("reloaded %d messages", n)
	}
	e.sync()
	e.agree("a", "b", "c", "d", "e", "", "g")

	// A fresh database catches up from nothing.
	e.path = filepath.Join(t.TempDir(), "fresh.sqlite")
	e.open()
	e.sync()
	e.agree("a", "b", "c", "d", "e", "", "g")
}

func TestReorg(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	e.append("kept")
	e.sim.Commit()
	fork, err := e.cc.Backend.HeaderByNumber(ctx, nil)
	must(t, err)

	e.append("orphan 1")
	e.sim.Commit()
	e.append("orphan 2", "orphan 3")
	e.sim.Commit()
	e.sync()
	e.agree("kept", "orphan 1", "orphan 2", "orphan 3")

	before, err := e.db.Range(canon, 0, 10)
	must(t, err)

	// Replace the last two blocks with another branch. The node puts the
	// orphaned transactions back in its pool, so the same messages return,
	// but in different blocks with different timestamps: different leaves.
	must(t, e.sim.Fork(fork.Hash()))
	must(t, e.sim.AdjustTime(time.Hour))
	e.sim.Commit()
	e.append("winner")
	e.sim.Commit()
	e.sim.Commit()
	e.sync()
	e.agree("kept", "orphan 1", "orphan 2", "orphan 3", "winner")
	if r := e.fol.Stream(canon).Snapshot().Rewinds; r != 1 {
		t.Fatalf("rewinds = %d", r)
	}
	after, err := e.db.Range(canon, 0, 10)
	must(t, err)
	if after[0].Timestamp != before[0].Timestamp || after[0].Tx != before[0].Tx {
		t.Fatal("the message before the fork point was rewritten")
	}
	for i := 1; i < 4; i++ {
		if after[i].Timestamp < before[i].Timestamp+3000 {
			t.Fatalf("message %d kept its orphaned timestamp: before %+v after %+v", i, before[i], after[i])
		}
	}
}

func getJSON(t *testing.T, url string, out any) int {
	t.Helper()
	resp, err := http.Get(url)
	must(t, err)
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			t.Fatalf("%s: %v in %s", url, err, body)
		}
	}
	return resp.StatusCode
}

func postJSON(t *testing.T, url, body string, out any) int {
	t.Helper()
	resp, err := http.Post(url, "application/json", strings.NewReader(body))
	must(t, err)
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if out != nil {
		json.Unmarshal(raw, out)
	}
	return resp.StatusCode
}

type apiMessage struct {
	Index     uint64
	Timestamp uint64
	Data      hexutil.Bytes
}

func TestRelayAndAPI(t *testing.T) {
	e := newEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Mine continuously, like a real chain.
	go func() {
		for ctx.Err() == nil {
			e.sim.Commit()
			time.Sleep(10 * time.Millisecond)
		}
	}()

	rl := &relay.Relay{
		Chain: e.cc, Key: e.key, Store: e.db, Interval: 30 * time.Millisecond,
		Log:      slog.New(slog.DiscardHandler),
		Known:    func(id common.Hash) bool { return e.fol.Stream(id) != nil },
		OnAppend: e.fol.Poke,
		Limits: relay.Limits{
			MaxMessageBytes: 100, MaxBatchBytes: 1000, MaxQueue: 50,
			ClientMessagesPerHour: 5, ClientBytesPerDay: 150,
			MaxFeeWei: new(big.Int), DailyBudgetWei: big.NewInt(1e17),
		},
	}
	go rl.Run(ctx)
	go e.fol.Run(ctx)
	chainID, _ := e.cc.Backend.ChainID(ctx)
	srv := httptest.NewServer((&api.Server{ChainID: chainID, Chain: e.cc, Follower: e.fol, Store: e.db, Relay: rl}).Handler())
	defer func() {
		srv.CloseClientConnections() // the event stream would otherwise hold Close open
		srv.Close()
	}()
	base := srv.URL + "/v1/streams/" + canon.Hex()

	// Subscribe before anything is posted.
	events := make(chan apiMessage, 10)
	go func() {
		resp, err := http.Get(base + "/events")
		if err != nil {
			return
		}
		defer resp.Body.Close()
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			if data, ok := strings.CutPrefix(sc.Text(), "data: "); ok {
				var m apiMessage
				if json.Unmarshal([]byte(data), &m) == nil {
					events <- m
				}
			}
		}
	}()
	time.Sleep(50 * time.Millisecond)

	var subs []relay.Submission
	for _, body := range []string{`{"text":"hello"}`, `{"data":"0x00ff"}`, `{"text":""}`} {
		var s relay.Submission
		if code := postJSON(t, base+"/messages", body, &s); code != 202 {
			t.Fatalf("post %s: %d", body, code)
		}
		subs = append(subs, s)
	}
	want := [][]byte{[]byte("hello"), {0, 0xff}, {}}
	for i, s := range subs {
		deadline := time.Now().Add(5 * time.Second)
		for {
			var got relay.Submission
			getJSON(t, srv.URL+"/v1/submissions/"+s.ID, &got)
			if got.Status == "included" {
				if *got.Index != uint64(i) {
					t.Fatalf("submission %d landed at index %d", i, *got.Index)
				}
				break
			}
			if got.Status == "failed" || time.Now().After(deadline) {
				t.Fatalf("submission %d: %+v", i, got)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}

	// Refusals.
	var e1 struct{ Error string }
	if code := postJSON(t, base+"/messages", `{"text":"`+strings.Repeat("x", 101)+`"}`, &e1); code != 413 {
		t.Fatalf("oversized: %d %s", code, e1.Error)
	}
	if code := postJSON(t, base+"/messages", `{"text":"a","data":"0x00"}`, nil); code != 400 {
		t.Fatalf("both fields: %d", code)
	}
	if code := postJSON(t, srv.URL+"/v1/streams/0x"+strings.Repeat("11", 32)+"/messages", `{"text":"a"}`, nil); code != 404 {
		t.Fatalf("unfollowed stream: %d", code)
	}
	// 7 bytes used of 150 a day: a 100-byte message fits, a second does not.
	if code := postJSON(t, base+"/messages", `{"text":"`+strings.Repeat("y", 100)+`"}`, nil); code != 202 {
		t.Fatalf("within byte limit: %d", code)
	}
	if code := postJSON(t, base+"/messages", `{"text":"`+strings.Repeat("y", 100)+`"}`, &e1); code != 429 {
		t.Fatalf("over byte limit: %d", code)
	}
	// Four accepted so far; the fifth is the hourly limit, the sixth is refused.
	if code := postJSON(t, base+"/messages", `{"text":"5"}`, nil); code != 202 {
		t.Fatalf("fifth: %d", code)
	}
	if code := postJSON(t, base+"/messages", `{"text":"6"}`, &e1); code != 429 || !strings.Contains(e1.Error, "per hour") {
		t.Fatalf("sixth: %d %s", code, e1.Error)
	}

	// The follower catches up with everything the relay posted.
	var page struct {
		Length   uint64
		Root     common.Hash
		Messages []apiMessage
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		getJSON(t, base+"/messages", &page)
		if page.Length == 5 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("follower stuck at %d", page.Length)
		}
	}
	for i, w := range want {
		if !bytes.Equal(page.Messages[i].Data, w) {
			t.Fatalf("message %d = %x", i, page.Messages[i].Data)
		}
	}
	var tail struct{ Messages []apiMessage }
	getJSON(t, base+"/messages?tail=2", &tail)
	if len(tail.Messages) != 2 || tail.Messages[0].Index != 3 {
		t.Fatalf("tail: %+v", tail.Messages)
	}

	// Proofs from the API check out against the root the contract reports,
	// both off-chain and through the contract's own verifyInclusion.
	head, err := e.cc.Head(ctx, canon)
	must(t, err)
	for i := uint64(0); i < head.Length; i++ {
		var p struct {
			Root      common.Hash
			Timestamp uint64
			Data      hexutil.Bytes
			Proof     []common.Hash
		}
		if code := getJSON(t, fmt.Sprintf("%s/proof?index=%d&length=%d", base, i, head.Length), &p); code != 200 {
			t.Fatalf("proof %d: %d", i, code)
		}
		proof := make([]merkle.Hash, len(p.Proof))
		raw := make([][32]byte, len(p.Proof))
		for j, h := range p.Proof {
			proof[j], raw[j] = h, h
		}
		if p.Root != head.Root || !merkle.Verify(head.Root, head.Length, i, merkle.Leaf(p.Timestamp, p.Data), proof) {
			t.Fatalf("proof %d does not verify", i)
		}
		call, _ := artifacts.EventLog.ABI.Pack("verifyInclusion", [32]byte(head.Root), head.Length, i, p.Timestamp, []byte(p.Data), raw)
		out, err := e.cc.Backend.CallContract(ctx, callMsg(e.cc.Address, call), nil)
		must(t, err)
		if out[31] != 1 {
			t.Fatalf("contract rejects proof %d", i)
		}
	}
	if code := getJSON(t, base+"/proof?index=5", nil); code != 404 {
		t.Fatalf("proof past the end: %d", code)
	}

	// The event stream delivered each message once, in order.
	for i := uint64(0); i < 5; i++ {
		select {
		case m := <-events:
			if m.Index != i {
				t.Fatalf("event %d has index %d", i, m.Index)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("no event for message %d", i)
		}
	}

	var info struct {
		ChainID  uint64
		Contract common.Address
		Streams  []common.Hash
		Relay    struct {
			Enabled       bool
			SpentTodayWei string
		}
	}
	getJSON(t, srv.URL+"/v1/info", &info)
	if info.Contract != e.cc.Address || len(info.Streams) != 1 || !info.Relay.Enabled || info.Relay.SpentTodayWei == "0" {
		t.Fatalf("info: %+v", info)
	}
}

func TestRelayBudget(t *testing.T) {
	e := newEnv(t)
	rl := &relay.Relay{
		Chain: e.cc, Key: e.key, Store: e.db, Log: slog.New(slog.DiscardHandler),
		Known: func(common.Hash) bool { return true },
		Limits: relay.Limits{
			MaxMessageBytes: 100, MaxBatchBytes: 1000, MaxQueue: 50, ClientMessagesPerHour: 5, ClientBytesPerDay: 1000,
			MaxFeeWei: new(big.Int), DailyBudgetWei: new(big.Int),
		},
	}
	_, err := rl.Submit("c", canon, []byte("x"))
	if le, ok := err.(*relay.LimitError); !ok || le.Status != 503 {
		t.Fatalf("zero budget: %v", err)
	}
}
