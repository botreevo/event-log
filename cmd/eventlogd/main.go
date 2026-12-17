// eventlogd follows EventLog streams and serves them over HTTP. With -relay it
// also posts messages for its users from its own account.
package main

import (
	"context"
	"crypto/ecdsa"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/botreevo/event-log/artifacts"
	"github.com/botreevo/event-log/internal/api"
	"github.com/botreevo/event-log/internal/chain"
	"github.com/botreevo/event-log/internal/follow"
	"github.com/botreevo/event-log/internal/relay"
	"github.com/botreevo/event-log/internal/store"
)

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(log); err != nil {
		log.Error("exiting", "err", err)
		os.Exit(1)
	}
}

// healthcheck asks a running instance on this machine whether it is up, for
// container health checks: the image has no shell or curl.
func healthcheck() error {
	addr := os.Getenv("EVENTLOG_LISTEN")
	if addr == "" {
		addr = ":8080"
	}
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	resp, err := (&http.Client{Timeout: 3 * time.Second}).Get("http://127.0.0.1:" + port + "/healthz")
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("healthz answered %d", resp.StatusCode)
	}
	return nil
}

func run(log *slog.Logger) error {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		return healthcheck()
	}
	fs := flag.NewFlagSet("eventlogd", flag.ExitOnError)
	rpcURL := fs.String("rpc", "https://mainnet.optimism.io", "JSON-RPC endpoint of the chain")
	listen := fs.String("listen", ":8080", "HTTP listen address")
	dataDir := fs.String("data", "data", "directory for the database and the relay key")
	streamsFlag := fs.String("streams", "", "comma-separated stream ids to follow (default: the canonical stream)")
	contract := fs.String("contract", "", "EventLog address (default: the deterministic address in the artifact)")
	poll := fs.Duration("poll", 4*time.Second, "how often to check each stream's head")
	trustProxy := fs.Bool("trust-proxy", false, "take client addresses from X-Forwarded-For (set when behind a reverse proxy)")
	deploy := fs.Bool("deploy", false, "deploy the contract from the relay account if it is not on the chain yet")

	relayOn := fs.Bool("relay", false, "post messages for API users from the relay account (off unless set: it spends the account's funds on whatever is sent to it)")
	keyFile := fs.String("relay-key-file", "", "relay private key file, created if missing (default: <data>/relay.key; EVENTLOG_RELAY_KEY overrides)")
	batch := fs.Duration("relay-interval", 3*time.Second, "how often queued messages are batched into a transaction")
	maxMsg := fs.Int("relay-max-message-bytes", 1024, "largest message the relay accepts")
	perHour := fs.Int("relay-client-messages-per-hour", 30, "messages per client address per hour")
	perDay := fs.Int("relay-client-bytes-per-day", 16384, "message bytes per client address per day")
	maxFee := fs.String("relay-max-fee-wei", "0", "largest congestion fee the relay pays for one batch (0: only post while the stream is free)")
	budget := fs.String("relay-daily-budget-wei", "50000000000000", "most the relay spends per UTC day, gas included")

	// Every flag can also be set as EVENTLOG_<FLAG_NAME>; the command line wins.
	fs.VisitAll(func(f *flag.Flag) {
		if v, ok := os.LookupEnv("EVENTLOG_" + strings.ToUpper(strings.ReplaceAll(f.Name, "-", "_"))); ok {
			f.Value.Set(v)
		}
	})
	fs.Parse(os.Args[1:])

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	eth, err := ethclient.DialContext(ctx, *rpcURL)
	if err != nil {
		return fmt.Errorf("connecting to the node: %w", err)
	}
	chainID, err := eth.ChainID(ctx)
	if err != nil {
		return fmt.Errorf("asking the node for its chain id: %w", err)
	}
	cc := &chain.Client{Backend: eth, Address: artifacts.EventLog.Address}
	if *contract != "" {
		if !common.IsHexAddress(*contract) {
			return errors.New("-contract is not an address")
		}
		cc.Address = common.HexToAddress(*contract)
	}

	if err := os.MkdirAll(*dataDir, 0o700); err != nil {
		return err
	}
	db, err := store.Open(filepath.Join(*dataDir, "eventlog.sqlite"))
	if err != nil {
		return err
	}
	defer db.Close()

	follower := &follow.Follower{Chain: cc, Store: db, Interval: *poll, Log: log}
	ids := []common.Hash{artifacts.EventLog.CanonicalStream}
	if *streamsFlag != "" {
		ids = nil
		for _, raw := range strings.Split(*streamsFlag, ",") {
			b, err := hexutil.Decode(strings.TrimSpace(raw))
			if err != nil || len(b) != 32 {
				return fmt.Errorf("-streams: %q is not a 32-byte hex id", raw)
			}
			ids = append(ids, common.BytesToHash(b))
		}
	}
	for _, id := range ids {
		s, err := follower.Add(id)
		if err != nil {
			return err
		}
		log.Info("following", "stream", id, "stored", s.Snapshot().Length)
	}

	srv := &api.Server{ChainID: chainID, Chain: cc, Follower: follower, Store: db, TrustProxy: *trustProxy}
	var key *ecdsa.PrivateKey
	if *relayOn || *deploy {
		if *keyFile == "" {
			*keyFile = filepath.Join(*dataDir, "relay.key")
		}
		if key, err = loadKey(*keyFile); err != nil {
			return err
		}
	}
	log.Info("starting", "chain", chainID, "contract", cc.Address, "listen", *listen)

	if deployed, err := cc.Deployed(ctx); err != nil {
		return fmt.Errorf("checking for the contract: %w", err)
	} else if !deployed && *deploy {
		tx, err := cc.Deploy(ctx, key)
		if err != nil {
			return fmt.Errorf("deploying: %w", err)
		}
		log.Info("deploying the contract", "tx", tx.Hash())
		for i := 0; ; i++ {
			if ok, _ := cc.Deployed(ctx); ok {
				break
			}
			if i > 120 {
				return errors.New("the deployment was not included within two minutes")
			}
			time.Sleep(time.Second)
		}
		log.Info("contract deployed")
	} else if !deployed {
		log.Warn("the contract is not on this chain yet; waiting for it (run with -deploy to deploy it from the relay account)")
	}

	if *relayOn {
		maxFeeWei, ok1 := new(big.Int).SetString(*maxFee, 10)
		budgetWei, ok2 := new(big.Int).SetString(*budget, 10)
		if !ok1 || !ok2 {
			return errors.New("-relay-max-fee-wei and -relay-daily-budget-wei must be decimal integers")
		}
		srv.Relay = &relay.Relay{
			Chain: cc, Key: key, Store: db, Interval: *batch, Log: log,
			Known:    func(id common.Hash) bool { return follower.Stream(id) != nil },
			OnAppend: follower.Poke,
			Limits: relay.Limits{
				MaxMessageBytes: *maxMsg, MaxBatchBytes: 32 * 1024, MaxQueue: 500,
				ClientMessagesPerHour: *perHour, ClientBytesPerDay: *perDay,
				MaxFeeWei: maxFeeWei, DailyBudgetWei: budgetWei,
			},
		}
		log.Info("relay on: fund this address to let it post", "address", srv.Relay.Address())
		go srv.Relay.Run(ctx)
	}
	go follower.Run(ctx)

	httpSrv := &http.Server{Addr: *listen, Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		httpSrv.Shutdown(shutdown)
	}()
	if err := httpSrv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// loadKey reads the relay key from EVENTLOG_RELAY_KEY or the file, creating
// the file with a fresh key if neither exists.
func loadKey(path string) (*ecdsa.PrivateKey, error) {
	if env := os.Getenv("EVENTLOG_RELAY_KEY"); env != "" {
		return crypto.HexToECDSA(strings.TrimPrefix(strings.TrimSpace(env), "0x"))
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		key, err := crypto.GenerateKey()
		if err != nil {
			return nil, err
		}
		return key, os.WriteFile(path, []byte(hex.EncodeToString(crypto.FromECDSA(key))+"\n"), 0o600)
	} else if err != nil {
		return nil, err
	}
	return crypto.HexToECDSA(strings.TrimPrefix(strings.TrimSpace(string(raw)), "0x"))
}
