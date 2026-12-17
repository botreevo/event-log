import { describe, expect, it } from 'vitest';
import { keccak256, stringToHex, toEventSelector, type AbiEvent, type Hex } from 'viem';
import artifact from '../../artifacts/EventLog.json';
import { appendEvent } from './contract';
import { EMPTY_ROOT, leafHash, nodeHash, verifyInclusion } from './merkle';

// Naive tree, straight from RFC 6962's recursive definitions.
function split(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}
function root(leaves: Hex[]): Hex {
  if (leaves.length === 0) return EMPTY_ROOT;
  if (leaves.length === 1) return leaves[0];
  const k = split(leaves.length);
  return nodeHash(root(leaves.slice(0, k)), root(leaves.slice(k)));
}
function path(m: number, leaves: Hex[]): Hex[] {
  if (leaves.length <= 1) return [];
  const k = split(leaves.length);
  return m < k
    ? [...path(m, leaves.slice(0, k)), root(leaves.slice(k))]
    : [...path(m - k, leaves.slice(k)), root(leaves.slice(0, k))];
}

describe('merkle', () => {
  it('hashes leaves with a 0x00 prefix and a big-endian uint64 timestamp', () => {
    expect(leafHash(1, '0xab')).toBe(keccak256('0x00' + '0000000000000001' + 'ab' as Hex));
    expect(EMPTY_ROOT).toBe('0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  });

  it('verifies every index of every size from 1 to 20, and rejects near misses', () => {
    const ts = 1_800_000_000;
    for (let n = 1; n <= 20; n++) {
      const msgs = Array.from({ length: n }, (_, i) => stringToHex(`message ${i}`));
      const leaves = msgs.map((m) => leafHash(ts, m));
      const r = root(leaves);
      for (let i = 0; i < n; i++) {
        const p = path(i, leaves);
        expect(verifyInclusion(r, n, i, leaves[i], p)).toBe(true);
        expect(verifyInclusion(r, n, i, leafHash(ts + 1, msgs[i]), p)).toBe(false);
        expect(verifyInclusion(r, n, i, leafHash(ts, '0x00'), p)).toBe(false);
        expect(verifyInclusion(r, n, n, leaves[i], p)).toBe(false);
        expect(verifyInclusion(r, n, i, leaves[i], [...p, leaves[0]])).toBe(false);
        if (n > 1) {
          expect(verifyInclusion(r, n, (i + 1) % n, leaves[i], p)).toBe(false);
          expect(verifyInclusion(r, n, i, leaves[i], p.slice(0, -1))).toBe(false);
        }
      }
    }
  });
});

describe('contract fragments', () => {
  it('the typed Append event matches the artifact ABI', () => {
    const fromAbi = artifact.abi.find((x) => x.type === 'event' && x.name === 'Append') as AbiEvent;
    expect(toEventSelector(appendEvent)).toBe(toEventSelector(fromAbi));
    expect((appendEvent.inputs as readonly { name: string; type: string; indexed?: boolean }[]).map((i) => [i.name, i.type, !!i.indexed])).toEqual(
      fromAbi.inputs.map((i) => [i.name, i.type, !!i.indexed]),
    );
  });
});
