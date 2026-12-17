// Two ways to read a stream behind one interface: straight from the chain by
// walking Append events backwards from head(), or from the follower service
// with every message checked against the on-chain root.
import type { Hex, PublicClient } from 'viem';
import { abi, address, appendEvent } from './contract';
import { leafHash, verifyInclusion } from './merkle';

/**
 * chain: read from the chain's own logs.
 * verified: from the service, with an inclusion proof that checks out against the on-chain root.
 * pending: from the service, newer than the checkpoint this browser has seen on chain.
 * unverified: from the service, no proof obtained (yet).
 * failed: the service's proof does not match the on-chain root.
 */
export type Mark = 'chain' | 'verified' | 'pending' | 'unverified' | 'failed';

export interface Msg {
  index: number;
  timestamp: number;
  block?: number;
  tx?: Hex;
  data: Hex;
  mark: Mark;
}

export interface Reader {
  /** Loaded messages, ascending by index, always a contiguous run ending at the newest known. */
  messages: Msg[];
  hasOlder(): boolean;
  /** Pick up anything new (and, for the service, verify what is not yet verified). */
  refresh(): Promise<void>;
  loadOlder(count: number): Promise<void>;
  /** Calls back when the source knows something new is available. */
  listen(onNews: () => void): () => void;
}

export const PAGE = 30;

interface Batch {
  start: number;
  prevBlock: bigint;
  msgs: Msg[];
}

export class ChainReader implements Reader {
  messages: Msg[] = [];
  private loaded = false;
  private cursor = 0n; // block holding the batch just below the lowest loaded one, 0 if none

  constructor(private client: PublicClient, private id: Hex) {}

  hasOlder(): boolean {
    return this.loaded && this.cursor !== 0n && this.lo() > 0;
  }
  private lo(): number {
    return this.messages.length ? this.messages[0].index : 0;
  }
  private hi(): number {
    return this.messages.length ? this.messages[this.messages.length - 1].index + 1 : 0;
  }

  /** Every batch for this stream in one block, lowest start first. */
  private async block(b: bigint): Promise<Batch[]> {
    const logs = await this.client.getLogs({
      address,
      event: appendEvent,
      args: { stream: this.id },
      fromBlock: b,
      toBlock: b,
    });
    const out = logs.map((l) => {
      const start = Number(l.args.start);
      const timestamp = Number(l.args.timestamp);
      return {
        start,
        prevBlock: l.args.prevBlock!,
        msgs: (l.args.messages ?? []).map((data, i) => ({
          index: start + i,
          timestamp,
          block: Number(l.blockNumber),
          tx: l.transactionHash ?? undefined,
          data,
          mark: 'chain' as const,
        })),
      };
    });
    out.sort((a, b) => a.start - b.start);
    if (!out.length) throw new Error(`No Append event for this stream in block ${b}; the RPC may be behind. Retrying.`);
    return out;
  }

  /** Walks back from block `from` until `done(lowest batch so far, messages so far)`. */
  private async walk(from: bigint, done: (lowestStart: number, count: number) => boolean) {
    const batches: Batch[] = [];
    let b = from;
    let count = 0;
    let next = 0n;
    while (b !== 0n) {
      const here = await this.block(b);
      batches.unshift(...here);
      count += here.reduce((n, x) => n + x.msgs.length, 0);
      next = here[0].prevBlock;
      if (here[0].start === 0 || done(here[0].start, count)) break;
      if (next >= b) throw new Error('The append chain does not lead backwards; reload to retry.');
      b = next;
    }
    if (batches.length && batches[0].start === 0) next = 0n;
    return { msgs: batches.flatMap((x) => x.msgs), next };
  }

  async refresh(): Promise<void> {
    const [length, , lastBlock] = (await this.client.readContract({
      address, abi, functionName: 'head', args: [this.id],
    })) as [bigint, Hex, bigint, bigint];
    const n = Number(length);
    if (this.loaded && n < this.hi()) {
      // The chain reorganised under us. Start over.
      this.messages = [];
      this.loaded = false;
    }
    if (n === 0) {
      this.loaded = true;
      this.cursor = 0n;
      return;
    }
    if (this.loaded && n === this.hi()) return;

    const first = !this.loaded || this.messages.length === 0;
    const hi = this.hi();
    const { msgs, next } = await this.walk(lastBlock, (lowest, count) => (first ? count >= PAGE : lowest <= hi));
    if (first) {
      this.messages = msgs;
      this.cursor = next;
      this.loaded = true;
    } else {
      const fresh = msgs.filter((m) => m.index >= hi);
      if (fresh.length && fresh[0].index !== hi) throw new Error('Gap in the append chain; retrying.');
      this.messages = this.messages.concat(fresh);
    }
  }

  async loadOlder(count: number): Promise<void> {
    if (!this.hasOlder()) return;
    const lo = this.lo();
    const { msgs, next } = await this.walk(this.cursor, (_, c) => c >= count);
    this.messages = msgs.filter((m) => m.index < lo).concat(this.messages);
    this.cursor = next;
  }

  listen(): () => void {
    return () => {};
  }
}

interface ServiceMsg {
  index: number;
  timestamp: number;
  block: number;
  tx: Hex;
  data: Hex;
}
interface ServicePage {
  length: number;
  root: Hex;
  messages: ServiceMsg[];
}
interface ServiceProof {
  proof: Hex[];
}

export interface ServiceInfo {
  chainId: number;
  contract: Hex;
  streams: Hex[];
  relay: {
    enabled: boolean;
    address?: Hex;
    balanceWei?: string;
    maxMessageBytes?: number;
    maxFeeWei?: string;
    perClientBytesPerDay?: number;
    perClientMessagesPerHour?: number;
  };
}

export interface Submission {
  id: string;
  status: 'queued' | 'sent' | 'included' | 'failed';
  tx?: Hex;
  index?: number;
  error?: string;
}

export async function api<T>(base: string, path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(base + path, init);
  } catch {
    throw new Error(`Could not reach the service at ${base}.`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body && body.error) || `The service answered ${res.status}.`);
  return body as T;
}

export class ServiceReader implements Reader {
  messages: Msg[] = [];
  private loaded = false;

  constructor(private client: PublicClient, private base: string, private id: Hex) {}

  private path(rest: string): string {
    return `/v1/streams/${this.id}${rest}`;
  }
  hasOlder(): boolean {
    return this.messages.length > 0 && this.messages[0].index > 0;
  }

  async refresh(): Promise<void> {
    const hi = this.messages.length ? this.messages[this.messages.length - 1].index + 1 : 0;
    const page = await api<ServicePage>(
      this.base,
      this.path(this.loaded ? `/messages?start=${hi}&limit=500` : `/messages?tail=${PAGE}`),
    );
    if (this.loaded && page.length < hi) {
      this.messages = [];
      this.loaded = false;
      return this.refresh();
    }
    const fresh = page.messages.filter((m) => m.index >= hi || !this.loaded);
    this.messages = this.messages.concat(fresh.map((m) => ({ ...m, mark: 'unverified' as const })));
    this.loaded = true;
    await this.verify();
  }

  async loadOlder(count: number): Promise<void> {
    if (!this.hasOlder()) return;
    const lo = this.messages[0].index;
    const start = Math.max(0, lo - count);
    const page = await api<ServicePage>(this.base, this.path(`/messages?start=${start}&limit=${lo - start}`));
    const older: Msg[] = page.messages.filter((m) => m.index < lo).map((m) => ({ ...m, mark: 'unverified' }));
    this.messages = older.concat(this.messages);
    await this.verify();
  }

  /** Checks every not-yet-verified message against the root the chain reports right now. */
  private async verify(): Promise<void> {
    const todo = this.messages.filter((m) => m.mark !== 'verified' && m.mark !== 'failed');
    if (!todo.length) return;
    let length: number, root: Hex;
    try {
      const cp = (await this.client.readContract({
        address, abi, functionName: 'checkpoint', args: [this.id],
      })) as [bigint, Hex];
      length = Number(cp[0]);
      root = cp[1];
    } catch {
      return; // stays unverified; the next refresh tries again
    }
    const queue = todo.slice();
    const work = async () => {
      for (let m = queue.pop(); m; m = queue.pop()) {
        if (m.index >= length) {
          m.mark = 'pending';
          continue;
        }
        try {
          const p = await api<ServiceProof>(this.base, this.path(`/proof?index=${m.index}&length=${length}`));
          // The leaf is hashed from what is on screen, not from what the proof response repeats.
          m.mark = verifyInclusion(root, length, m.index, leafHash(m.timestamp, m.data), p.proof) ? 'verified' : 'failed';
        } catch {
          m.mark = 'unverified';
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, work));
    this.messages = this.messages.slice();
  }

  listen(onNews: () => void): () => void {
    if (typeof EventSource === 'undefined') return () => {};
    const es = new EventSource(this.base + this.path('/events'));
    es.addEventListener('message', onNews);
    return () => es.close();
  }
}
