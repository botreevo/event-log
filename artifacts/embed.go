// Package artifacts embeds the compiled EventLog contract and the address it
// has on every chain when deployed through the deterministic deployment proxy.
package artifacts

import (
	_ "embed"
	"encoding/json"
	"strings"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
)

//go:embed EventLog.json
var eventLogJSON []byte

type Artifact struct {
	Deployer        common.Address
	Salt            common.Hash
	Address         common.Address
	CanonicalStream common.Hash
	ABI             abi.ABI
	Bytecode        []byte
}

// EventLog is the embedded artifact. It panics at init if the file is malformed,
// which can only happen at build time.
var EventLog = func() Artifact {
	var raw struct {
		Deployer        common.Address  `json:"deployer"`
		Salt            common.Hash     `json:"salt"`
		Address         common.Address  `json:"address"`
		CanonicalStream common.Hash     `json:"canonicalStream"`
		ABI             json.RawMessage `json:"abi"`
		Bytecode        hexutil.Bytes   `json:"bytecode"`
	}
	if err := json.Unmarshal(eventLogJSON, &raw); err != nil {
		panic(err)
	}
	parsed, err := abi.JSON(strings.NewReader(string(raw.ABI)))
	if err != nil {
		panic(err)
	}
	return Artifact{raw.Deployer, raw.Salt, raw.Address, raw.CanonicalStream, parsed, raw.Bytecode}
}()
