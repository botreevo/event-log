// Contract constants, chain list, clients, and the few pure helpers that
// mirror contract logic (stream ids, config rules, pricing).
import {
  createPublicClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseAbiItem,
  type Abi,
  type Chain,
  type Hex,
  type PublicClient, defineChain } from 'viem';
import { optimism, optimismSepolia } from 'viem/chains';
import artifact from '../../artifacts/EventLog.json';

export const abi = artifact.abi as Abi;
export const address = artifact.address as Hex;
export const deployer = artifact.deployer as Hex;
export const deploySalt = artifact.salt as Hex;
export const bytecode = artifact.bytecode as Hex;
export const canonicalStream = artifact.canonicalStream as Hex;

export const appendEvent = parseAbiItem(
  'event Append(bytes32 indexed stream, uint64 indexed start, uint64 timestamp, uint64 prevBlock, bytes[] messages)',
);

export const chains: Chain[] = [optimism, optimismSepolia];
export const chainById = (id: number): Chain => chains.find((c) => c.id === id) ?? optimism;

/** The chain behind a custom RPC: one from the menu if its id is known, otherwise a generic EVM chain. */
export function customChain(id: number, rpc: string): Chain {
  return chains.find((c) => c.id === id) ?? defineChain({
    id,
    name: `Chain ${id}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
}

/** Asks an RPC endpoint which chain it serves. */
export const chainIdOf = (rpc: string): Promise<number> => createPublicClient({ transport: http(rpc) }).getChainId();

export function makeClient(chain: Chain, rpcOverride: string): PublicClient {
  return createPublicClient({
    chain,
    transport: http(rpcOverride || chain.rpcUrls.default.http[0]),
    pollingInterval: 1000,
  }) as PublicClient;
}

export interface Config {
  targetBytesPerDay: bigint;
  freeBytes: bigint;
  doublingBytes: bigint;
  initialWeiPerByte: bigint;
  messageOverhead: number;
}

export const defaultConfig: Config = {
  targetBytesPerDay: 5_000_000n,
  freeBytes: 256_000n,
  doublingBytes: 8_000n,
  initialWeiPerByte: 10_000n,
  messageOverhead: 16,
};

const configType = (artifact.abi.find((x) => x.name === 'getConfig')!.outputs as unknown[])[0] as {
  type: 'tuple';
};

/** keccak256(abi.encode(config, salt)), as EventLog.streamId. */
export function streamId(config: Config, salt: Hex): Hex {
  return keccak256(encodeAbiParameters([configType, { type: 'bytes32' }], [config, salt]));
}

const U64 = (1n << 64n) - 1n;
const U48 = (1n << 48n) - 1n;

/** The contract's InvalidConfig rules plus the field widths. Returns problems, empty if fine. */
export function configProblems(c: Config): string[] {
  const out: string[] = [];
  if (c.targetBytesPerDay <= 0n || c.targetBytesPerDay > U64) out.push('Target bytes per day must be 1 to 2^64-1.');
  if (c.freeBytes < 0n || c.freeBytes > U64) out.push('Free bytes must be 0 to 2^64-1.');
  if (c.doublingBytes <= 0n || c.doublingBytes > U48) out.push('Doubling bytes must be 1 to 2^48-1.');
  if (c.initialWeiPerByte <= 0n || c.initialWeiPerByte > U64) out.push('Initial wei per byte must be 1 to 2^64-1.');
  if (!Number.isInteger(c.messageOverhead) || c.messageOverhead < 16 || c.messageOverhead > 65535)
    out.push('Message overhead must be 16 to 65535.');
  return out;
}

export interface StreamInfo {
  config: Config;
  length: number;
  root: Hex;
  lastBlock: bigint;
  lastTimestamp: number;
  backlogUnits: bigint;
}

export async function readStream(client: PublicClient, id: Hex): Promise<StreamInfo> {
  const call = { address, abi } as const;
  const [config, head, backlogUnits] = await Promise.all([
    client.readContract({ ...call, functionName: 'getConfig', args: [id] }) as Promise<Config>,
    client.readContract({ ...call, functionName: 'head', args: [id] }) as Promise<[bigint, Hex, bigint, bigint]>,
    client.readContract({ ...call, functionName: 'backlogUnits', args: [id] }) as Promise<bigint>,
  ]);
  return {
    config,
    length: Number(head[0]),
    root: head[1],
    lastBlock: head[2],
    lastTimestamp: Number(head[3]),
    backlogUnits,
  };
}

/** Marginal price in wei per byte at the given backlog, as the contract interpolates it. */
export function marginalPrice(c: Config, backlogUnits: bigint): number {
  const backlog = Number(backlogUnits) / 86400;
  const excess = backlog - Number(c.freeBytes);
  if (excess < 0) return 0;
  const d = Number(c.doublingBytes);
  const q = Math.floor(excess / d);
  return Number(c.initialWeiPerByte) * 2 ** q * (1 + (excess - q * d) / d);
}
