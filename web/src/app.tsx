import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { concat, stringToHex, type Chain, type Hex, type PublicClient } from 'viem';
import {
  abi, address, bytecode, canonicalStream, chainById, chainIdOf, chains, customChain, configProblems, defaultConfig, deployer,
  deploySalt, makeClient, marginalPrice, readStream, streamId, type Config, type StreamInfo,
} from './contract';
import { explain } from './errors';
import { asText, bytes, isHex, num, short, time, wei } from './format';
import { loadSettings, put, type Settings } from './settings';
import {
  api, ChainReader, PAGE, ServiceReader, type Mark, type Msg, type Reader, type ServiceInfo, type Submission,
} from './sources';
import { requestAccount, walletOn, wallets, type Eip1193 } from './wallet';

type Route = { page: 'home' } | { page: 'stream'; id: Hex } | { page: 'new' };

function parseRoute(): Route {
  const h = location.hash;
  if (h === '#/new') return { page: 'new' };
  if (h === '#/canonical') return { page: 'stream', id: canonicalStream };
  const m = /^#\/s\/(0x[0-9a-fA-F]{64})$/.exec(h);
  return m ? { page: 'stream', id: m[1].toLowerCase() as Hex } : { page: 'home' };
}

/** Sends a transaction through the wallet and waits for it. Reports progress as text. */
type Send = (
  build: (account: Hex) => Promise<{ to: Hex; data?: Hex; value?: bigint } | { contract: { functionName: string; args: unknown[]; value?: bigint } }>,
  progress: (s: string) => void,
) => Promise<Hex>;

interface Ctx {
  chain: Chain;
  client: PublicClient;
  account: Hex | null;
  send: Send;
  service: string;
  info: ServiceInfo | null;
}

export function App() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [route, setRoute] = useState<Route>(parseRoute);
  const [account, setAccount] = useState<Hex | null>(null);
  const provider = useRef<Eip1193 | null>(null);
  const [deployed, setDeployed] = useState<'unknown' | 'yes' | 'no' | 'no-deployer' | 'error'>('unknown');
  const [chainError, setChainError] = useState('');
  const [info, setInfo] = useState<ServiceInfo | null>(null);
  const [serviceError, setServiceError] = useState('');
  const [showSettings, setShowSettings] = useState(false);

  // A custom RPC decides the chain: whatever it says it serves. Until it answers, assume the menu's choice.
  const [rpcChain, setRpcChain] = useState<{ rpc: string; id: number } | null>(null);
  useEffect(() => {
    if (!settings.rpc) return;
    let live = true;
    chainIdOf(settings.rpc).then((id) => live && setRpcChain({ rpc: settings.rpc, id }), () => {});
    return () => { live = false; };
  }, [settings.rpc]);
  const chain = useMemo(
    () => (settings.rpc && rpcChain?.rpc === settings.rpc ? customChain(rpcChain.id, settings.rpc) : chainById(settings.chainId)),
    [settings.rpc, settings.chainId, rpcChain],
  );
  const client = useMemo(() => makeClient(chain, settings.rpc), [chain, settings.rpc]);

  useEffect(() => {
    const on = () => setRoute(parseRoute());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  const checkDeployed = useCallback(async () => {
    try {
      const code = await client.getCode({ address });
      if (code && code !== '0x') return setDeployed('yes');
      const dep = await client.getCode({ address: deployer });
      setDeployed(dep && dep !== '0x' ? 'no' : 'no-deployer');
    } catch (e) {
      setChainError(explain(e));
      setDeployed('error');
    }
  }, [client]);

  useEffect(() => {
    setDeployed('unknown');
    setChainError('');
    void checkDeployed();
  }, [checkDeployed]);

  useEffect(() => {
    setInfo(null);
    setServiceError('');
    if (!settings.service) return;
    let live = true;
    const load = () =>
      api<ServiceInfo>(settings.service, '/v1/info').then(
        (i) => {
          if (!live) return;
          if (i.chainId !== chain.id || i.contract.toLowerCase() !== address.toLowerCase()) {
            setInfo(null);
            setServiceError(`The service follows a different chain or contract (chain ${i.chainId}, ${short(i.contract)}).`);
          } else {
            setInfo(i);
            setServiceError('');
          }
        },
        (e) => live && setServiceError(explain(e)),
      );
    void load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [settings.service, chain.id]);

  // A wallet that already trusts this site says so without a prompt.
  useEffect(() => {
    const t = setTimeout(() => {
      const p = wallets()[0]?.provider;
      p?.request({ method: 'eth_accounts' }).then((accs) => {
        const a = (accs as Hex[])[0];
        if (!a || provider.current) return;
        provider.current = p;
        p.on?.('accountsChanged', ((next: Hex[]) => setAccount(next[0] ?? null)) as never);
        setAccount(a);
      }, () => {});
    }, 100);
    return () => clearTimeout(t);
  }, []);

  const connect = useCallback(async (): Promise<Hex> => {
    const list = wallets();
    if (!list.length) throw new Error('No wallet found in this browser. Install one (for example MetaMask or Rabby) to send transactions.');
    const p = provider.current ?? list[0].provider;
    const a = await requestAccount(p);
    if (provider.current !== p) {
      provider.current = p;
      p.on?.('accountsChanged', ((accs: Hex[]) => setAccount(accs[0] ?? null)) as never);
    }
    setAccount(a);
    return a;
  }, []);

  const send: Send = useCallback(
    async (build, progress) => {
      progress('Connecting wallet…');
      const a = account ?? (await connect());
      const wallet = await walletOn(provider.current!, chain, a);
      const tx = await build(a);
      progress('Confirm in your wallet…');
      let hash: Hex;
      if ('contract' in tx) {
        // Simulate through the read RPC first so a revert comes back as a decoded contract error.
        const call = { address, abi, account: a, ...tx.contract } as const;
        await client.simulateContract(call);
        hash = await wallet.writeContract({ ...call, chain });
      } else {
        hash = await wallet.sendTransaction({ account: a, chain, ...tx });
      }
      progress('Waiting for confirmation…');
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error('The transaction reverted.');
      return hash;
    },
    [account, connect, chain, client],
  );

  const update = (patch: Partial<Settings>) => {
    for (const [k, v] of Object.entries(patch)) put(k === 'chainId' ? 'chain' : k, String(v));
    setSettings((s) => ({ ...s, ...patch }));
  };

  const ctx: Ctx = { chain, client, account, send, service: info ? settings.service : '', info };
  const [walletError, setWalletError] = useState('');

  const chainStatus = (
    <>
      {deployed === 'unknown' && <p class="note">Checking {chain.name}…</p>}
      {deployed === 'error' && (
        <p class="note bad">Could not reach {chain.name}: {chainError} <button class="quiet" onClick={checkDeployed}>Retry</button></p>
      )}
      {(deployed === 'no' || deployed === 'no-deployer') && (
        <DeployPanel ctx={ctx} canDeploy={deployed === 'no'} onDone={checkDeployed} />
      )}
    </>
  );

  return (
    <div class="page">
      <header>
        <a class="brand" href="#/">Event Log</a>
        <nav>
          <a href="#/canonical" class={route.page === 'stream' && route.id === canonicalStream ? 'on' : ''}>Canonical stream</a>
          <a href="#/new" class={route.page === 'new' ? 'on' : ''}>New stream</a>
        </nav>
        <div class="tools">
          <select aria-label="Chain" value={settings.rpc ? 'custom' : String(chain.id)}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (v === 'custom') setShowSettings(true);
              else update({ chainId: Number(v), rpc: '' });
            }}>
            {chains.map((c) => <option value={String(c.id)}>{c.name}</option>)}
            <option value="custom">{settings.rpc ? `${chain.name} (custom RPC)` : 'Another chain…'}</option>
          </select>
          <button class="quiet" onClick={() => setShowSettings((v) => !v)} aria-expanded={showSettings}>Settings</button>
          {account ? (
            <span class="account mono" title={account}>{short(account, 6, 4)}</span>
          ) : (
            <button onClick={() => connect().then(() => setWalletError(''), (e) => setWalletError(explain(e)))}>Connect wallet</button>
          )}
        </div>
      </header>

      {walletError && <p class="note bad">{walletError}</p>}
      {showSettings && <SettingsPanel settings={settings} update={update} serviceError={serviceError} info={info} />}
      {settings.rpc && <p class="note">Reading through a custom RPC: <span class="mono">{settings.rpc}</span></p>}
      {serviceError && !showSettings && <p class="note bad">Service unavailable, reading from the chain instead. {serviceError}</p>}

      {route.page === 'home' ? <Home ctx={ctx} deployed={deployed === 'yes'}>{chainStatus}</Home> : chainStatus}
      {deployed === 'yes' && route.page === 'stream' && (
        <StreamView key={`${chain.id}:${settings.rpc}:${route.id}`} ctx={ctx} id={route.id}
          source={ctx.service && settings.source === 'service' ? 'service' : 'chain'}
          setSource={(source) => update({ source })} />
      )}
      {deployed === 'yes' && route.page === 'new' && <NewStream ctx={ctx} />}

      <footer>
        <span>Contract <span class="mono" title={address}>{short(address)}</span> on {chain.name}</span>
        <a href="https://github.com/botreevo/event-log">Source</a>
      </footer>
    </div>
  );
}

/** The front page: what Event Log is and why, around a live look at the canonical stream. */
function Home({ ctx, deployed, children }: { ctx: Ctx; deployed: boolean; children: ComponentChildren }) {
  return (
    <main class="home">
      <section class="hero">
        <h1>A public log that anyone can write to and nobody can rewrite.</h1>
        <p class="lede">Infrastructure for applications that need a shared record.</p>
        <p>
          Event Log is a contract for Ethereum-compatible chains that keeps append-only lists of messages. Each message gets a position
          and a timestamp from the chain, and the whole list is summed up in one hash stored on chain. Anyone can read
          it, anyone can add to it, and no one, including whoever deployed it, can edit, reorder or remove what is there.
        </p>
        <p class="buttons">
          <a class="button" href="#/canonical">Open the canonical stream</a>
          <a class="button quiet" href="#/new">Create a stream</a>
        </p>
      </section>

      {children}
      {deployed && <Latest key={`${ctx.chain.id}`} ctx={ctx} />}

      <section>
        <h2>Why</h2>
        <p>
          Applications keep needing the same thing: a record that several parties share and none of them has to be
          trusted to keep. Who said what, in what order, and when. The usual answer is a server someone runs, and then
          everyone trusts that someone.
        </p>
        <p>
          A blockchain already is such a record, but using it directly means writing and deploying a contract for each
          purpose. Event Log is the part you would otherwise keep rewriting, so an application can treat the chain as
          an ordered, timestamped message log and put its own rules on top.
        </p>
        <dl class="points">
          <div><dt>Ordered</dt><dd>Every message has an index. Every reader sees the same sequence.</dd></div>
          <div><dt>Timestamped</dt><dd>The time is the block's, not the sender's claim.</dd></div>
          <div><dt>Provable</dt><dd>A short proof shows a message sits at a given position, checkable in a browser or by another contract, without downloading the log.</dd></div>
          <div><dt>Ownerless</dt><dd>No admin, no upgrades, no allow-list. The contract has the same address on every chain, and anyone can deploy it.</dd></div>
        </dl>
      </section>

      <section>
        <h2>What it leaves to you</h2>
        <p>Event Log carries bytes and does nothing else with them. That is deliberate.</p>
        <dl class="rows">
          <div>
            <dt>Privacy</dt>
            <dd>
              Everything posted is public, permanently. Most applications should encrypt what they post, so the log
              shows only that something was said and when. Choosing the encryption and managing keys is the
              application's job.
            </dd>
          </div>
          <div><dt>Authorship</dt><dd>The contract does not record who sent a message. If that matters, sign your messages.</dd></div>
          <div><dt>Meaning</dt><dd>The log proves a message was included, not that it is true, valid, or allowed. Your application decides which messages count.</dd></div>
        </dl>
      </section>

      <section>
        <h2>How it works</h2>
        <p>
          Messages are grouped into <strong>streams</strong>. A stream is just an id: <a href="#/new">create one</a> for
          your application, or use the <a href="#/canonical">canonical stream</a> that exists from the start.
        </p>
        <p>
          Appending costs gas and usually nothing else. Each stream has a target rate, 5 MB a day for the canonical
          one. Stay under it and posting is free. Push past it and a fee appears that doubles the further ahead of the
          target the stream gets, then fades as it catches up. Fees are burned, so nobody profits from congestion, and
          flooding a stream gets expensive fast.
        </p>
      </section>

      <section>
        <h2>Build on it</h2>
        <p>
          Read a stream with nothing but an RPC endpoint: each append points to the one before it, so you can walk the
          log back from the latest. Or run the follower service, which serves messages and proofs over HTTP; proofs
          are checked against the chain, so clients do not have to trust it. Contract, service and this page are in
          the <a href="https://github.com/botreevo/event-log">repository</a>.
        </p>
        <p>
          This page opens on Optimism, but nothing ties Event Log to it. Choose another chain in the menu above, or
          give Settings an RPC URL: the contract has the same address there, and anyone can deploy it if it is missing.
        </p>
      </section>
    </main>
  );
}

/** The newest few messages of the canonical stream, read from the chain. */
function Latest({ ctx }: { ctx: Ctx }) {
  const [msgs, setMsgs] = useState<Msg[] | null>(null);
  const [length, setLength] = useState(0);
  useEffect(() => {
    const reader = new ChainReader(ctx.client, canonicalStream);
    let live = true;
    const load = async () => {
      try {
        const info = await readStream(ctx.client, canonicalStream);
        await reader.refresh();
        if (!live) return;
        setLength(info.length);
        setMsgs(reader.messages.slice(-3).reverse());
      } catch {
        // The stream page reports errors; here a failed read just leaves the last view.
      }
    };
    load();
    const timer = setInterval(load, 8000);
    return () => { live = false; clearInterval(timer); };
  }, [ctx.client]);
  if (msgs === null) return null;
  return (
    <section class="card latest">
      <div class="head">
        <h2>Canonical stream, live on {ctx.chain.name}</h2>
        <a href="#/canonical">{length === 0 ? 'Open' : `All ${num(length)} message${length === 1 ? '' : 's'}`}</a>
      </div>
      {msgs.length === 0
        ? <p class="muted">Nothing has been posted yet. <a href="#/canonical">Be the first.</a></p>
        : <ul class="messages">{msgs.map((m) => <Message key={m.index} m={m} chain={ctx.chain} />)}</ul>}
    </section>
  );
}

function SettingsPanel(props: { settings: Settings; update: (p: Partial<Settings>) => void; serviceError: string; info: ServiceInfo | null }) {
  const [rpc, setRpc] = useState(props.settings.rpc);
  const [service, setService] = useState(props.settings.service);
  return (
    <section class="card">
      <h2>Settings</h2>
      <form class="grid" onSubmit={(e) => { e.preventDefault(); props.update({ rpc: rpc.trim(), service: service.trim().replace(/\/+$/, '') }); }}>
        <label>
          <span>RPC URL <small>(any compatible chain: the app uses whichever chain this endpoint serves; blank for the menu's choice)</small></span>
          <input type="url" value={rpc} onInput={(e) => setRpc(e.currentTarget.value)} placeholder="https://…" />
        </label>
        <label>
          <span>Service URL <small>(blank to read from the chain only)</small></span>
          <input type="url" value={service} onInput={(e) => setService(e.currentTarget.value)} placeholder="https://…" />
        </label>
        <div><button type="submit">Save</button></div>
      </form>
      {props.serviceError && <p class="bad small">{props.serviceError}</p>}
      {props.info && <p class="small muted">Service connected. It follows {props.info.streams.length} stream{props.info.streams.length === 1 ? '' : 's'}; relay {props.info.relay.enabled ? 'on' : 'off'}.</p>}
    </section>
  );
}

function DeployPanel({ ctx, canDeploy, onDone }: { ctx: Ctx; canDeploy: boolean; onDone: () => void }) {
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const deploy = async () => {
    setBusy(true);
    setError('');
    try {
      await ctx.send(async () => ({ to: deployer, data: concat([deploySalt, bytecode]) }), setStatus);
      setStatus('Deployed.');
      onDone();
    } catch (e) {
      setError(explain(e));
      setStatus('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="card">
      <h2>Not deployed on {ctx.chain.name}</h2>
      <p>
        There is no contract at <span class="mono wrap">{address}</span> on this chain yet. EventLog has no owner and gets
        the same address on every chain, so anyone can deploy it, once.
      </p>
      {canDeploy ? (
        <>
          <p class="muted small">
            Deploying sends the contract's creation code to the deterministic deployment proxy
            (<span class="mono">{short(deployer)}</span>). It costs gas for roughly {num(Math.round(bytecode.length / 2 - 1))} bytes of code.
          </p>
          <button onClick={deploy} disabled={busy}>Deploy EventLog</button>
          {status && <span class="status">{status}</span>}
        </>
      ) : (
        <p class="bad">
          The deterministic deployment proxy (<span class="mono wrap">{deployer}</span>) is not on this chain either, so the
          contract cannot be deployed to its usual address from here.
        </p>
      )}
      {error && <p class="bad">{error}</p>}
    </section>
  );
}

function StreamView({ ctx, id, source, setSource }: { ctx: Ctx; id: Hex; source: 'chain' | 'service'; setSource: (s: 'chain' | 'service') => void }) {
  const [info, setInfo] = useState<StreamInfo | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [firstLoad, setFirstLoad] = useState(true);

  const reader: Reader = useMemo(
    () => (source === 'service' ? new ServiceReader(ctx.client, ctx.service, id) : new ChainReader(ctx.client, id)),
    [source, ctx.client, ctx.service, id],
  );
  const running = useRef(false);

  const refresh = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      let si: StreamInfo;
      try {
        si = await readStream(ctx.client, id);
      } catch (e) {
        if (explain(e).startsWith('This stream does not exist')) {
          setMissing(true);
          return;
        }
        throw e;
      }
      setMissing(false);
      setInfo(si);
      await reader.refresh();
      setMsgs(reader.messages);
      setHasOlder(reader.hasOlder());
      setError('');
      setFirstLoad(false);
    } catch (e) {
      setError(explain(e));
    } finally {
      running.current = false;
    }
  }, [ctx.client, id, reader]);

  useEffect(() => {
    setMsgs([]);
    setFirstLoad(true);
    void refresh();
    const t = setInterval(() => { if (!document.hidden) void refresh(); }, 4000);
    const stop = reader.listen(() => void refresh());
    return () => {
      clearInterval(t);
      stop();
    };
  }, [refresh, reader]);

  const older = async () => {
    setLoadingOlder(true);
    try {
      await reader.loadOlder(PAGE);
      setMsgs(reader.messages);
      setHasOlder(reader.hasOlder());
    } catch (e) {
      setError(explain(e));
    } finally {
      setLoadingOlder(false);
    }
  };

  if (missing) {
    return (
      <section class="card">
        <h2>No such stream</h2>
        <p>Stream <span class="mono wrap">{id}</span> does not exist on {ctx.chain.name}.</p>
        <p><a href="#/new">Create a stream</a> or go to the <a href="#/">canonical stream</a>.</p>
      </section>
    );
  }

  return (
    <>
      <section class="card">
        <div class="head">
          <h2>{id === canonicalStream ? 'Canonical stream' : 'Stream'}</h2>
          <Copyable text={id} />
        </div>
        {info ? <Stats info={info} /> : <p class="muted">{error || 'Loading…'}</p>}
      </section>

      {info && <Compose ctx={ctx} id={id} info={info} onPosted={refresh} />}

      <section class="card">
        <div class="head">
          <h2>Messages</h2>
          {ctx.service ? (
            <div class="seg" role="group" aria-label="Read from">
              <button class={source === 'service' ? 'on' : ''} onClick={() => setSource('service')}>Service</button>
              <button class={source === 'chain' ? 'on' : ''} onClick={() => setSource('chain')}>Chain</button>
            </div>
          ) : (
            <span class="muted small">read from the chain</span>
          )}
        </div>
        {source === 'service' && (
          <p class="muted small">Served by the follower service; each message is checked in your browser against the root on chain.</p>
        )}
        {error && <p class="bad small">{error}</p>}
        {firstLoad && !error && <p class="muted">Loading…</p>}
        {!firstLoad && msgs.length === 0 && <p class="muted">No messages yet.</p>}
        <ol class="messages">
          {msgs.slice().reverse().map((m) => <Message key={m.index} m={m} chain={ctx.chain} />)}
        </ol>
        {hasOlder && <button class="quiet" onClick={older} disabled={loadingOlder}>{loadingOlder ? 'Loading…' : 'Load older'}</button>}
      </section>
    </>
  );
}

function Stats({ info }: { info: StreamInfo }) {
  const c = info.config;
  const backlog = Number(info.backlogUnits) / 86400;
  const free = Number(c.freeBytes);
  const price = marginalPrice(c, info.backlogUnits);
  const pct = free > 0 ? Math.min(100, (backlog / free) * 100) : backlog > 0 ? 100 : 0;
  return (
    <>
      <dl class="stats">
        <Stat label="Messages">{num(info.length)}</Stat>
        <Stat label="Root"><span class="mono nowrap" title={info.root}>{short(info.root, 8, 6)}</span></Stat>
        <Stat label="Last append">{info.lastTimestamp ? time(info.lastTimestamp) : 'never'}</Stat>
        <Stat label="Price now">
          {price === 0 ? `free for the next ${bytes(free - backlog)}` : `${wei(BigInt(Math.ceil(price)))} per byte`}
        </Stat>
      </dl>
      <div class="meter" title={`${num(Math.ceil(backlog))} of ${num(free)} free bytes in use`}>
        <div class={backlog > free ? 'over' : ''} style={{ width: `${pct}%` }} />
      </div>
      <p class="muted small">
        Backlog {bytes(backlog)} of {bytes(free)} free, draining at {bytes(Number(c.targetBytesPerDay))} a day.
        Past the free allowance each byte costs {wei(c.initialWeiPerByte)}, doubling every {bytes(Number(c.doublingBytes))}.
        Every message is accounted {c.messageOverhead} bytes on top of its length.
      </p>
    </>
  );
}

function Stat({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Copyable({ text }: { text: Hex }) {
  const [done, setDone] = useState(false);
  return (
    <button class="copy mono" title="Copy the stream id"
      onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); })}>
      {done ? 'copied' : short(text, 10, 8)}
    </button>
  );
}

const markText: Record<Mark, [string, string]> = {
  chain: ['on chain', 'Read directly from the chain.'],
  verified: ['verified', 'Inclusion proof checked against the root on chain.'],
  pending: ['pending', 'Newer than the checkpoint your browser has seen on chain. It will be checked shortly.'],
  unverified: ['unverified', 'No proof from the service yet.'],
  failed: ['proof failed', 'The service returned this message, but its proof does not match the root on chain. Do not trust it.'],
};

function Message({ m, chain }: { m: Msg; chain: Chain }) {
  const text = asText(m.data);
  const [label, title] = markText[m.mark];
  const explorer = chain.blockExplorers?.default.url;
  return (
    <li class="message" data-index={m.index}>
      <div class="meta">
        <span class="mono idx">#{m.index}</span>
        <time dateTime={new Date(m.timestamp * 1000).toISOString()}>{time(m.timestamp)}</time>
        {text === null && <span class="tag">hex · {num((m.data.length - 2) / 2)} bytes</span>}
        <span class={`mark ${m.mark}`} title={title}>{label}</span>
        {m.tx && explorer && <a class="small" href={`${explorer}/tx/${m.tx}`} target="_blank" rel="noreferrer">tx</a>}
      </div>
      <pre class="body mono">{text === null ? m.data : text === '' ? <span class="muted">(empty)</span> : text}</pre>
    </li>
  );
}

function Compose({ ctx, id, info, onPosted }: { ctx: Ctx; id: Hex; info: StreamInfo; onPosted: () => void }) {
  const [text, setText] = useState('');
  const [hexMode, setHexMode] = useState(false);
  const [fee, setFee] = useState<bigint | null>(null);
  const [feeError, setFeeError] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const data: Hex | null = useMemo(() => {
    if (!hexMode) return stringToHex(text);
    const t = text.replace(/\s+/g, '');
    const h = t.startsWith('0x') ? t : `0x${t}`;
    return isHex(h) ? h : null;
  }, [text, hexMode]);
  const size = data ? (data.length - 2) / 2 : 0;
  const empty = text.trim() === '';

  // Quote from the read RPC, debounced; the backlog drains, so re-quote as the stream moves.
  useEffect(() => {
    setFee(null);
    setFeeError('');
    if (!data || empty) return;
    let live = true;
    const t = setTimeout(() => {
      ctx.client.readContract({ address, abi, functionName: 'quote', args: [id, [data]] }).then(
        (f) => live && setFee(f as bigint),
        (e) => live && setFeeError(explain(e)),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [data, empty, id, ctx.client, info.length]);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError('');
    try {
      setStatus(await fn());
      setText('');
      onPosted();
    } catch (e) {
      setError(explain(e));
      setStatus('');
    } finally {
      setBusy(false);
    }
  };

  const viaWallet = () =>
    run(async () => {
      await ctx.send(async () => {
        const quote = (await ctx.client.readContract({ address, abi, functionName: 'quote', args: [id, [data!]] })) as bigint;
        // The fee can rise if someone appends first. Any excess is refunded by the contract.
        const value = quote === 0n ? 0n : quote + quote / 10n + 1n;
        return { contract: { functionName: 'append', args: [id, [data!]], value } };
      }, setStatus);
      return 'Posted.';
    });

  const viaRelay = () =>
    run(async () => {
      setStatus('Sending to the relay…');
      const { id: sub } = await api<{ id: string }>(ctx.service, `/v1/streams/${id}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data }),
      });
      for (let i = 0; i < 150; i++) {
        const s = await api<Submission>(ctx.service, `/v1/submissions/${sub}`);
        if (s.status === 'included') return `Posted by the relay as #${s.index}.`;
        if (s.status === 'failed') throw new Error(`The relay could not post it: ${s.error ?? 'unknown error'}`);
        setStatus(s.status === 'sent' ? 'The relay sent the transaction; waiting for it to confirm…' : 'Queued at the relay…');
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error('The relay has not confirmed the message yet. It may still appear.');
    });

  const relay = ctx.info?.relay;
  const relayOn = !!relay?.enabled && ctx.info!.streams.some((s) => s.toLowerCase() === id);
  const tooBigForRelay = !!relay?.maxMessageBytes && size > relay.maxMessageBytes;
  const ok = !!data && !empty && !busy;

  return (
    <section class="card">
      <div class="head">
        <h2>Post a message</h2>
        <label class="check"><input type="checkbox" checked={hexMode} onChange={(e) => setHexMode(e.currentTarget.checked)} /> hex</label>
      </div>
      <textarea class="mono" rows={3} value={text} onInput={(e) => setText(e.currentTarget.value)}
        placeholder={hexMode ? '0x…' : 'Say something. It will be here for good.'} aria-label="Message" />
      <div class="row">
        <span class="muted small">
          {hexMode && !data ? <span class="bad">Not valid hex (an even number of hex digits).</span> : `${num(size)} bytes + ${info.config.messageOverhead} overhead`}
          {fee !== null && <> · congestion fee <strong>{fee === 0n ? 'none' : wei(fee)}</strong></>}
          {feeError && <> · <span class="bad">{feeError}</span></>}
        </span>
        <span class="buttons">
          {relayOn && <button onClick={viaRelay} disabled={!ok || tooBigForRelay}>Post via relay, free</button>}
          <button class={relayOn ? 'quiet' : ''} onClick={viaWallet} disabled={!ok || !!feeError}>Post with wallet</button>
        </span>
      </div>
      {status && <p class="status">{status}</p>}
      {error && <p class="bad">{error}</p>}
      <p class="muted small">
        Messages are public and permanent: anyone can read them and nobody, including you, can remove them.
        {relayOn && relay && <> The relay pays the gas for you, up to {bytes(relay.maxMessageBytes ?? 0)} a message
          {relay.perClientMessagesPerHour ? `, ${num(relay.perClientMessagesPerHour)} messages an hour` : ''}
          {relay.perClientBytesPerDay ? ` and ${bytes(relay.perClientBytesPerDay)} a day` : ''} per visitor.
          {tooBigForRelay && <span class="bad"> This message is over the relay's size limit.</span>}</>}
      </p>
    </section>
  );
}

function NewStream({ ctx }: { ctx: Ctx }) {
  const [f, setF] = useState({
    targetBytesPerDay: String(defaultConfig.targetBytesPerDay),
    freeBytes: String(defaultConfig.freeBytes),
    doublingBytes: String(defaultConfig.doublingBytes),
    initialWeiPerByte: String(defaultConfig.initialWeiPerByte),
    messageOverhead: String(defaultConfig.messageOverhead),
    salt: '',
  });
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [exists, setExists] = useState<boolean | null>(null);

  const parsed = useMemo(() => {
    const problems: string[] = [];
    const int = (s: string, name: string): bigint => {
      if (!/^\d+$/.test(s.trim())) {
        problems.push(`${name} must be a whole number.`);
        return 0n;
      }
      return BigInt(s.trim());
    };
    const config: Config = {
      targetBytesPerDay: int(f.targetBytesPerDay, 'Target bytes per day'),
      freeBytes: int(f.freeBytes, 'Free bytes'),
      doublingBytes: int(f.doublingBytes, 'Doubling bytes'),
      initialWeiPerByte: int(f.initialWeiPerByte, 'Initial wei per byte'),
      messageOverhead: Number(int(f.messageOverhead, 'Message overhead')),
    };
    let salt: Hex | null = null;
    const s = f.salt.trim();
    if (/^0x[0-9a-fA-F]{64}$/.test(s)) salt = s.toLowerCase() as Hex;
    else if (s.startsWith('0x') && /^0x[0-9a-fA-F]*$/.test(s)) problems.push('A hex salt must be exactly 32 bytes (64 hex digits).');
    else if (new TextEncoder().encode(s).length > 32) problems.push('A text salt can be at most 32 bytes.');
    else salt = stringToHex(s, { size: 32 });
    if (!problems.length) problems.push(...configProblems(config));
    return { config, salt, problems, id: !problems.length && salt ? streamId(config, salt) : null };
  }, [f]);

  useEffect(() => {
    setExists(null);
    if (!parsed.id) return;
    let live = true;
    ctx.client.readContract({ address, abi, functionName: 'getConfig', args: [parsed.id] }).then(
      () => live && setExists(true),
      () => live && setExists(false),
    );
    return () => { live = false; };
  }, [parsed.id, ctx.client]);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      await ctx.send(async () => ({ contract: { functionName: 'create', args: [parsed.config, parsed.salt] } }), setStatus);
      location.hash = `#/s/${parsed.id}`;
    } catch (e) {
      setError(explain(e));
      setStatus('');
    } finally {
      setBusy(false);
    }
  };

  const field = (key: keyof typeof f, label: string, hint: string, numeric = true) => (
    <label>
      <span>{label} <small>{hint}</small></span>
      <input name={key} value={f[key]} inputMode={numeric ? 'numeric' : undefined} class={numeric ? 'mono' : ''}
        onInput={(e) => setF({ ...f, [key]: e.currentTarget.value })} />
    </label>
  );

  return (
    <section class="card">
      <h2>New stream</h2>
      <p class="muted small">
        A stream is its config plus a salt: the id is a hash of both, there is no owner, and the config can never change.
        Anyone can append to any stream.
      </p>
      <form class="grid two" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        {field('targetBytesPerDay', 'Target bytes per day', 'how fast the backlog drains')}
        {field('freeBytes', 'Free bytes', 'backlog allowed before appends cost anything')}
        {field('doublingBytes', 'Doubling bytes', 'excess backlog that doubles the price')}
        {field('initialWeiPerByte', 'Initial wei per byte', 'price at the edge of the free allowance')}
        {field('messageOverhead', 'Message overhead', 'bytes accounted per message, at least 16')}
        {field('salt', 'Salt', 'any text up to 32 bytes, or 0x + 64 hex digits', false)}
        <div class="full">
          {parsed.problems.map((p) => <p class="bad small">{p}</p>)}
          {parsed.id && (
            <p class="small">Stream id <span class="mono wrap" data-testid="new-id">{parsed.id}</span></p>
          )}
          {exists ? (
            <p class="small">This stream already exists. <a href={`#/s/${parsed.id}`}>Open it</a></p>
          ) : (
            <button type="submit" disabled={!parsed.id || busy || exists === null}>Create stream</button>
          )}
          {status && <span class="status">{status}</span>}
          {error && <p class="bad">{error}</p>}
        </div>
      </form>
    </section>
  );
}
