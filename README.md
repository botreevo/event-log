# event-log

Permissionless, timestamped, append-only Merkle logs for Ethereum-compatible chains.

Anyone can create a stream and anyone can append to one. Each stream is a
Certificate Transparency-shaped Merkle tree whose root lives on chain, so a
message's inclusion can be proven to a contract or checked by a browser. There
is no owner, no upgrade path and no allow-list. A congestion fee keeps a
stream's long-run rate near a target chosen when it was created.

Three parts:

- [`contracts/`](contracts): `EventLog.sol` and its Foundry tests.
- [`web/`](web): a static dapp to read streams, post, create streams and deploy the contract.
- `eventlogd` (this Go module): follows streams and serves them over HTTP with
  inclusion proofs. It can also post messages for its users from its own account, if you turn that on.

## The contract

One address on every chain: **`0x2AAEff2812E699bF69b1abC294827f8C8e83914e`**,
deployed through the [deterministic deployment proxy](https://github.com/Arachnid/deterministic-deployment-proxy).
Anyone can deploy it to a chain that lacks it (the dapp has a button; `eventlogd -deploy` does it too),
and nobody gains anything by being the one who did. [`artifacts/EventLog.json`](artifacts/EventLog.json)
holds the ABI and creation code; CI checks it against a clean build.

Nothing in it is specific to one chain. The dapp and `eventlogd` default to OP Mainnet, where fees are low, and both
take any RPC endpoint instead. A chain is compatible if it runs Cancun-era EVM bytecode, has the deterministic
deployment proxy, and reports its own block numbers in `block.number` and in `eth_getLogs` (reading follows those;
Arbitrum One, where `block.number` is the L1's, does not qualify).

### Streams

A stream is identified by `keccak256(abi.encode(config, salt))`, so its id commits to its pricing:

| Field | Meaning | Canonical stream |
|---|---|---|
| `targetBytesPerDay` | how fast the backlog drains | 5,000,000 |
| `freeBytes` | backlog below this is free | 256,000 |
| `doublingBytes` | each this-much backlog above the free level doubles the price | 8,000 |
| `initialWeiPerByte` | price just above the free level | 10,000 |
| `messageOverhead` | bytes charged per message on top of its length (at least 16) | 16 |

`create(config, salt)` is idempotent. The constructor creates the *canonical stream* (the config above, zero salt):
`0x98b99148d605fd51231b1cc65bdd0c34471cf8410677b7cb7313f4c9f7acf8eb`.

### Appending and fees

`append(id, messages)` adds a batch; every message in it gets the block's timestamp. The stream keeps a *backlog*:
each appended byte adds to it and it drains continuously at `targetBytesPerDay`. While the backlog is under
`freeBytes`, appending costs only gas. Above that, the price per byte starts at `initialWeiPerByte` and doubles
every `doublingBytes`, interpolated linearly in between. The fee is the integral of that price over the bytes you
add, so splitting a batch never changes the total. `quote(id, messages)` returns it; `msg.value` is the most you
will pay and the rest is refunded. Fees go to the zero address.

For the canonical stream that means 5 MB a day is free indefinitely, and a burst can run about a quarter of a megabyte
ahead before it costs anything. Going 200 kB beyond that costs about 0.004 ETH in total, 240 kB about 0.13 ETH, and it
doubles again every 8 kB, so a stream cannot be flooded far. Holding the price up is expensive too: the backlog drains
at 5 MB a day, so keeping the price at P per byte costs 5,000,000 × P a day.
Once the price would pass 2^60 times its starting point, appends fail with `FeeOverflow` until the backlog drains.

Messages are opaque bytes, and Event Log is meant as infrastructure for applications rather than a place to post
in the clear. Everything appended is public and permanent, so most applications should encrypt what they post; which
encryption, and who holds the keys, is the application's business. The contract does not record who appended a
message either: one that needs an author carries its own signature.

### Reading

`checkpoint(id)` returns `(length, root)`. `verifyInclusion(root, length, index, timestamp, message, proof)` checks
an [RFC 6962](https://www.rfc-editor.org/rfc/rfc6962)-style proof, with Keccak-256 and leaves of
`keccak256(0x00 ‖ uint64 timestamp ‖ message)`.

The messages themselves are in `Append` events. Each event carries `prevBlock`, the block of the stream's previous
append, and `head(id)` returns the block of the latest. So a reader with nothing but an RPC endpoint calls `head`,
fetches that one block's logs, and follows the links back as far as it wants: one request per batch, and no scanning
of block ranges. Both the dapp and `eventlogd` read this way, and both check what they read against the on-chain root.

## eventlogd

```bash
go run ./cmd/eventlogd
```

or `docker compose up -d --build`. `-rpc` picks the chain (default: OP Mainnet's public endpoint). It follows the canonical stream unless `-streams` lists others, keeps messages in
SQLite under `-data`, and listens on `:8080`. Every flag can also be set as `EVENTLOG_<FLAG_NAME>`; `-h` lists them.

### Relay

Off by default. With `-relay`, `eventlogd` creates a key in its data directory on first start and logs the address.
Send that address a little ETH on the chain and API users can post without a wallet. That suits an application
paying for its own users behind its own access control; the public instance does not sponsor messages. What a relay
will spend is bounded:

| Flag | Default | |
|---|---|---|
| `-relay-daily-budget-wei` | 50000000000000 (0.00005 ETH) | everything spent per UTC day, measured from the account's balance, so it includes L1 data fees |
| `-relay-max-fee-wei` | 0 | congestion fee paid per batch; 0 means it only posts while the stream is free |
| `-relay-max-message-bytes` | 1024 | |
| `-relay-client-messages-per-hour` | 30 | per IPv4 address or IPv6 /64 |
| `-relay-client-bytes-per-day` | 16384 | per IPv4 address or IPv6 /64 |

Queued messages for a stream go out together, one transaction every `-relay-interval`. Behind a reverse proxy, set
`-trust-proxy` so limits apply to the visitor's address rather than the proxy's. Relayed messages are as public and
permanent as any other, and whoever runs a relay is paying to publish what strangers send it.

### HTTP API

JSON throughout. Byte strings are `0x` hex. All origins are allowed.

| | |
|---|---|
| `GET /v1/info` | chain id, contract address, followed streams, relay address, balance and limits |
| `GET /v1/streams/{id}` | config, length, root, block of the last append |
| `GET /v1/streams/{id}/messages?start=N&limit=M` | messages from index N (at most 500); `?tail=M` for the newest M. Returns `{length, root, messages: [{index, timestamp, block, tx, data}]}` |
| `GET /v1/streams/{id}/proof?index=I&length=L` | inclusion proof for message I in the log's first L messages (default: all the service has), as `{index, length, root, timestamp, data, proof}`. Pass the `length` you read from the contract and check `root` against the contract's |
| `GET /v1/streams/{id}/events?after=N` | Server-Sent Events: a `message` event per message after index N (omit for new ones only). A `rewind` event with `{length}` means a reorg replaced messages already sent |
| `POST /v1/streams/{id}/messages` | with the relay on: body `{"text": "…"}` or `{"data": "0x…"}`; answers 202 with `{id, status}`, or 413/429/503 with `{error}` |
| `GET /v1/submissions/{id}` | `{id, status, tx, index, error}`; status is `queued`, `sent`, `included` or `failed` |

The service is a convenience, not an authority: a proof from it means something only against a root read from the
chain. The [`merkle`](merkle) package has the tree, proof and verification code for Go clients.

## Development

```bash
cd contracts && forge test        # contract tests
go test ./...                     # service tests, against the real bytecode on a simulated chain
cd web && npm ci && npm test      # dapp unit tests
```

After changing the contract: `forge build` in `contracts/`, then `npm run artifact` in `web/`. That changes the
contract's address, which is the point: a deployed EventLog never changes.

Local chain with everything running:

```bash
anvil --chain-id 10
```

```bash
EVENTLOG_RELAY_KEY=ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 go run ./cmd/eventlogd -rpc http://127.0.0.1:8545 -deploy -relay
```

```bash
cd web && npm run dev
```

then open the dapp with `?rpc=http://127.0.0.1:8545&service=http://127.0.0.1:8080`. (The key is anvil's first
well-known test account.)

## License

MIT
