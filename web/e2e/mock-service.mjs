// A stand-in for the follower service, enough for the dapp's e2e run: it
// reads every Append log from the node on each request, serves the read API
// with real inclusion proofs, and relays posts from anvil's second dev
// account. The real service is the Go one at the repo root.
import { createServer } from 'node:http';
import { concat, createPublicClient, createWalletClient, http, keccak256, numberToHex, stringToHex } from 'viem';

const leaf = (ts, data) => keccak256(concat(['0x00', numberToHex(BigInt(ts), { size: 8 }), data]));
const node = (l, r) => keccak256(concat(['0x01', l, r]));
const split = (n) => {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
};
const root = (ls) => {
  if (ls.length === 0) return keccak256('0x');
  if (ls.length === 1) return ls[0];
  const k = split(ls.length);
  return node(root(ls.slice(0, k)), root(ls.slice(k)));
};
const path = (m, ls) => {
  if (ls.length <= 1) return [];
  const k = split(ls.length);
  return m < k ? [...path(m, ls.slice(0, k)), root(ls.slice(k))] : [...path(m - k, ls.slice(k)), root(ls.slice(0, k))];
};

export async function startMockService({ rpc, artifact, port, chain }) {
  const transport = http(rpc);
  const pub = createPublicClient({ transport });
  const relayer = (await pub.request({ method: 'eth_accounts' }))[1]; // anvil's second dev account
  const wallet = createWalletClient({ chain, transport, account: relayer });
  const event = artifact.abi.find((x) => x.type === 'event' && x.name === 'Append');
  const stream = artifact.canonicalStream;
  const submissions = new Map();
  let tampered = -1;

  const load = async () => {
    const logs = await pub.getLogs({ address: artifact.address, event, args: { stream }, fromBlock: 0n });
    const out = [];
    for (const l of logs) {
      l.args.messages.forEach((data, i) =>
        out.push({ index: Number(l.args.start) + i, timestamp: Number(l.args.timestamp), block: Number(l.blockNumber), tx: l.transactionHash, data }),
      );
    }
    return out;
  };
  const lie = (m) => (m.index === tampered ? { ...m, data: stringToHex('this is not what was posted') } : m);

  const routes = async (req, url) => {
    const parts = url.pathname.split('/').filter(Boolean); // v1, streams, id, what
    if (url.pathname === '/v1/info') {
      return {
        chainId: await pub.getChainId(), contract: artifact.address, streams: [stream],
        relay: {
          enabled: true, address: relayer, balanceWei: String(await pub.getBalance({ address: relayer })),
          maxMessageBytes: 1024, maxFeeWei: '0', perClientBytesPerDay: 100_000, perClientMessagesPerHour: 60,
        },
      };
    }
    if (parts[1] === 'submissions') {
      const s = submissions.get(parts[2]);
      if (!s) throw Object.assign(new Error('no such submission'), { status: 404 });
      return s;
    }
    if (parts[1] !== 'streams' || parts[2]?.toLowerCase() !== stream) {
      throw Object.assign(new Error('stream not followed'), { status: 404 });
    }
    const msgs = await load();
    const leaves = msgs.map((m) => leaf(m.timestamp, m.data));
    const q = url.searchParams;
    if (parts[3] === 'messages' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const { data, text } = JSON.parse(body);
      const payload = data ?? stringToHex(text);
      if ((payload.length - 2) / 2 > 1024) throw Object.assign(new Error('message too large'), { status: 413 });
      const id = Math.random().toString(36).slice(2);
      const sub = { id, status: 'queued' };
      submissions.set(id, sub);
      setTimeout(async () => {
        try {
          const tx = await wallet.writeContract({ address: artifact.address, abi: artifact.abi, functionName: 'append', args: [stream, [payload]], gas: 400_000n });
          Object.assign(sub, { status: 'sent', tx });
          const receipt = await pub.waitForTransactionReceipt({ hash: tx, pollingInterval: 300 });
          const after = await pub.getLogs({ address: artifact.address, event, args: { stream }, fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber });
          const mine = after.find((l) => l.transactionHash === tx);
          Object.assign(sub, { status: 'included', index: Number(mine.args.start) });
        } catch (e) {
          Object.assign(sub, { status: 'failed', error: e.shortMessage ?? e.message });
        }
      }, 1200);
      return { http: 202, id };
    }
    if (parts[3] === 'messages') {
      const start = q.has('tail') ? Math.max(0, msgs.length - Number(q.get('tail'))) : Number(q.get('start') ?? 0);
      const limit = q.has('tail') ? Number(q.get('tail')) : Math.min(500, Number(q.get('limit') ?? 100));
      return { length: msgs.length, root: root(leaves), messages: msgs.slice(start, start + limit).map(lie) };
    }
    if (parts[3] === 'proof') {
      const index = Number(q.get('index'));
      const length = Number(q.get('length') ?? msgs.length);
      if (!(index < length && length <= msgs.length)) throw Object.assign(new Error('index or length out of range'), { status: 400 });
      const sub = leaves.slice(0, length);
      return { index, length, root: root(sub), timestamp: msgs[index].timestamp, data: msgs[index].data, proof: path(index, sub) };
    }
    if (parts[3] === undefined) return { id: stream, length: msgs.length, root: root(leaves) };
    throw Object.assign(new Error('not found'), { status: 404 });
  };

  const server = createServer(async (req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    const url = new URL(req.url, 'http://x');
    if (url.pathname.endsWith('/events')) {
      res.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
      return; // never sends anything; the dapp's polling covers it
    }
    try {
      const { http: code = 200, ...body } = await routes(req, url);
      res.writeHead(code, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(body));
    } catch (e) {
      res.writeHead(e.status ?? 500, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${port}`,
    tamper: (i) => (tampered = i),
    stop: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
