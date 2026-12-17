// Package chain is the service's view of the EventLog contract.
package chain

import (
	"context"
	"crypto/ecdsa"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/botreevo/event-log/artifacts"
)

// Backend is what the service needs from a node. *ethclient.Client and the
// simulated backend's client both satisfy it.
type Backend interface {
	bind.ContractBackend
	bind.DeployBackend
	BalanceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (*big.Int, error)
	ChainID(ctx context.Context) (*big.Int, error)
}

type Client struct {
	Backend Backend
	Address common.Address
}

type Config struct {
	TargetBytesPerDay uint64
	FreeBytes         uint64
	DoublingBytes     uint64
	InitialWeiPerByte uint64
	MessageOverhead   uint16
}

type Head struct {
	Length        uint64
	Root          common.Hash
	LastBlock     uint64
	LastTimestamp uint64
}

// Batch is one Append event.
type Batch struct {
	Start     uint64
	Timestamp uint64
	PrevBlock uint64
	Block     uint64
	Tx        common.Hash
	Messages  [][]byte
}

var (
	eventLogABI = artifacts.EventLog.ABI
	appendTopic = eventLogABI.Events["Append"].ID
)

func (c *Client) call(ctx context.Context, method string, args ...any) ([]any, error) {
	data, err := eventLogABI.Pack(method, args...)
	if err != nil {
		return nil, err
	}
	out, err := c.Backend.CallContract(ctx, ethereum.CallMsg{To: &c.Address, Data: data}, nil)
	if err != nil {
		return nil, Explain(err)
	}
	if len(out) == 0 {
		return nil, ErrNotDeployed
	}
	return eventLogABI.Unpack(method, out)
}

// ErrNotDeployed means there is no EventLog contract at the address.
var ErrNotDeployed = errors.New("no EventLog contract at this address")

// ContractError is a decoded custom error from the contract.
type ContractError struct {
	Name string
	Args []any
}

func (e *ContractError) Error() string {
	if len(e.Args) == 0 {
		return "contract reverted: " + e.Name
	}
	return fmt.Sprintf("contract reverted: %s%v", e.Name, e.Args)
}

// Explain turns a revert carrying one of the contract's custom errors into a
// *ContractError; other errors pass through.
func Explain(err error) error {
	var de interface{ ErrorData() any }
	if !errors.As(err, &de) {
		return err
	}
	s, _ := de.ErrorData().(string)
	data, decErr := hexutil.Decode(s)
	if decErr != nil || len(data) < 4 {
		return err
	}
	for name, e := range eventLogABI.Errors {
		if [4]byte(e.ID[:4]) == [4]byte(data[:4]) {
			args, _ := e.Inputs.Unpack(data[4:])
			return &ContractError{name, args}
		}
	}
	return err
}

func (c *Client) Head(ctx context.Context, id common.Hash) (Head, error) {
	out, err := c.call(ctx, "head", id)
	if err != nil {
		return Head{}, err
	}
	return Head{out[0].(uint64), out[1].([32]byte), out[2].(uint64), out[3].(uint64)}, nil
}

func (c *Client) Config(ctx context.Context, id common.Hash) (Config, error) {
	out, err := c.call(ctx, "getConfig", id)
	if err != nil {
		return Config{}, err
	}
	var cfg Config
	// The ABI decoder returns an anonymous struct with these field names.
	raw := out[0].(struct {
		TargetBytesPerDay uint64   `json:"targetBytesPerDay"`
		FreeBytes         uint64   `json:"freeBytes"`
		DoublingBytes     *big.Int `json:"doublingBytes"`
		InitialWeiPerByte uint64   `json:"initialWeiPerByte"`
		MessageOverhead   uint16   `json:"messageOverhead"`
	})
	cfg = Config{raw.TargetBytesPerDay, raw.FreeBytes, raw.DoublingBytes.Uint64(), raw.InitialWeiPerByte, raw.MessageOverhead}
	return cfg, nil
}

// Quote is the congestion fee for appending messages now.
func (c *Client) Quote(ctx context.Context, id common.Hash, messages [][]byte) (*big.Int, error) {
	out, err := c.call(ctx, "quote", id, messages)
	if err != nil {
		return nil, err
	}
	return out[0].(*big.Int), nil
}

// Batches returns the stream's Append events in one block, in log order.
func (c *Client) Batches(ctx context.Context, id common.Hash, block uint64) ([]Batch, error) {
	n := new(big.Int).SetUint64(block)
	logs, err := c.Backend.FilterLogs(ctx, ethereum.FilterQuery{
		FromBlock: n, ToBlock: n,
		Addresses: []common.Address{c.Address},
		Topics:    [][]common.Hash{{appendTopic}, {id}},
	})
	if err != nil {
		return nil, err
	}
	batches := make([]Batch, 0, len(logs))
	for _, l := range logs {
		if l.Removed {
			continue
		}
		b, err := parseAppend(l)
		if err != nil {
			return nil, err
		}
		batches = append(batches, b)
	}
	return batches, nil
}

func parseAppend(l types.Log) (Batch, error) {
	if len(l.Topics) != 3 || l.Topics[0] != appendTopic {
		return Batch{}, errors.New("not an Append log")
	}
	out, err := eventLogABI.Events["Append"].Inputs.NonIndexed().Unpack(l.Data)
	if err != nil {
		return Batch{}, fmt.Errorf("decoding Append log: %w", err)
	}
	return Batch{
		Start:     l.Topics[2].Big().Uint64(),
		Timestamp: out[0].(uint64),
		PrevBlock: out[1].(uint64),
		Block:     l.BlockNumber,
		Tx:        l.TxHash,
		Messages:  out[2].([][]byte),
	}, nil
}

func (c *Client) Deployed(ctx context.Context) (bool, error) {
	code, err := c.Backend.CodeAt(ctx, c.Address, nil)
	return len(code) > 0, err
}

// send signs and submits a transaction from key, with gas estimated and a
// fee cap of twice the current base fee plus the suggested tip.
func (c *Client) send(ctx context.Context, key *ecdsa.PrivateKey, to common.Address, value *big.Int, data []byte) (*types.Transaction, error) {
	from := crypto.PubkeyToAddress(key.PublicKey)
	chainID, err := c.Backend.ChainID(ctx)
	if err != nil {
		return nil, err
	}
	nonce, err := c.Backend.PendingNonceAt(ctx, from)
	if err != nil {
		return nil, err
	}
	head, err := c.Backend.HeaderByNumber(ctx, nil)
	if err != nil {
		return nil, err
	}
	tip, err := c.Backend.SuggestGasTipCap(ctx)
	if err != nil {
		return nil, err
	}
	feeCap := new(big.Int).Set(tip)
	if head.BaseFee != nil {
		feeCap.Add(feeCap, new(big.Int).Mul(head.BaseFee, big.NewInt(2)))
	}
	gas, err := c.Backend.EstimateGas(ctx, ethereum.CallMsg{From: from, To: &to, Value: value, Data: data})
	if err != nil {
		return nil, Explain(err)
	}
	tx, err := types.SignNewTx(key, types.LatestSignerForChainID(chainID), &types.DynamicFeeTx{
		ChainID: chainID, Nonce: nonce, To: &to, Value: value, Data: data,
		Gas: gas + gas/5, GasTipCap: tip, GasFeeCap: feeCap,
	})
	if err != nil {
		return nil, err
	}
	return tx, c.Backend.SendTransaction(ctx, tx)
}

// Append submits a batch, paying up to maxFee as the congestion fee (the
// contract refunds what it does not need).
func (c *Client) Append(ctx context.Context, key *ecdsa.PrivateKey, id common.Hash, messages [][]byte, maxFee *big.Int) (*types.Transaction, error) {
	data, err := eventLogABI.Pack("append", id, messages)
	if err != nil {
		return nil, err
	}
	return c.send(ctx, key, c.Address, maxFee, data)
}

// Deploy sends the creation code to the deterministic deployment proxy.
func (c *Client) Deploy(ctx context.Context, key *ecdsa.PrivateKey) (*types.Transaction, error) {
	a := artifacts.EventLog
	if c.Address != a.Address {
		return nil, errors.New("deploy only targets the artifact's deterministic address")
	}
	if code, err := c.Backend.CodeAt(ctx, a.Deployer, nil); err != nil {
		return nil, err
	} else if len(code) == 0 {
		return nil, fmt.Errorf("the deterministic deployment proxy %s is not on this chain", a.Deployer)
	}
	return c.send(ctx, key, a.Deployer, new(big.Int), append(a.Salt.Bytes(), a.Bytecode...))
}

// AppendStart reads the first index from a successful append's receipt.
func (c *Client) AppendStart(receipt *types.Receipt, id common.Hash) (uint64, error) {
	for _, l := range receipt.Logs {
		if l.Address == c.Address && len(l.Topics) == 3 && l.Topics[0] == appendTopic && l.Topics[1] == id {
			return l.Topics[2].Big().Uint64(), nil
		}
	}
	return 0, errors.New("no Append log in receipt")
}
