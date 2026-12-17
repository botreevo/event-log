# Event Log dapp

A static single-page app for the EventLog contract: read a stream, post to it, create streams, and deploy the
contract on a chain that does not have it yet. Vite, TypeScript, Preact and viem.

```sh
npm install
npm run dev        # http://localhost:5174
npm run build      # type-checks, then writes dist/ (relative paths, so it can sit under any subpath)
npm test           # unit tests (Merkle proofs, ABI fragments)
node e2e/chain.spec.mjs   # end to end against a local anvil; needs anvil on PATH and Playwright's chromium
```

The contract's ABI, creation code and address come from `../artifacts/EventLog.json`. Regenerate it with
`npm run artifact` after `forge build` in `../contracts`.

## Where it reads from

- **Chain.** `head(id)` gives the length, root and the block of the latest append; each `Append` event names the
  block of the one before it, so the app walks backwards one block at a time. Nothing is trusted beyond the RPC.
- **Service.** The follower service's HTTP API, when a service URL is configured. Every message shown is checked in
  the browser with an inclusion proof against the root read from the chain, and marked verified, pending (newer than
  the checkpoint the browser has seen), unverified (no proof yet) or proof failed.

Writes always go through an injected wallet, or through the service's relay when it offers one.

## Configuration

| What | Build time | At run time |
|---|---|---|
| Service URL | `VITE_SERVICE_URL` | Settings, or `?service=https://…` |
| Chain | OP Mainnet | the chain menu, `?chain=11155420`, or an RPC URL |
| RPC | the chain's public RPC | Settings, or `?rpc=http://127.0.0.1:8545` |

Query-string values are saved in `localStorage` and removed from the address bar; an empty value (`?rpc=`) clears one.
An RPC URL decides the chain: the app asks the endpoint for its chain id and works on that chain, whether or not it
is in the menu, asking the wallet to add it when you first send a transaction. Picking a chain from the menu clears
the RPC URL. (The e2e script runs anvil with `--chain-id 10`, so the app shows it as OP Mainnet.)

## End-to-end run

`e2e/chain.spec.mjs` starts anvil (8546) and the dev server, injects a wallet that forwards to anvil's first dev
account, and drives: deploy, post, hex post, create a priced stream and pay its fee, read history back after a reload,
then the service source with proofs, a relay post, a tampered message, and the service going away.
`SERVICE_URL=…` points the service half at a real service instead of the stand-in in `e2e/mock-service.mjs`;
`SHOTS=dir` saves screenshots.
