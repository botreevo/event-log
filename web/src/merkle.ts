// The contract's leaf and node hashes and its inclusion check, in TypeScript.
// A Certificate Transparency-shaped tree (RFC 6962) with Keccak-256.
import { concat, keccak256, numberToHex, type Hex } from 'viem';

export const EMPTY_ROOT: Hex = keccak256('0x');

/** keccak(0x00 ++ uint64 big-endian timestamp ++ message) */
export function leafHash(timestamp: bigint | number, message: Hex): Hex {
  return keccak256(concat(['0x00', numberToHex(BigInt(timestamp), { size: 8 }), message]));
}

/** keccak(0x01 ++ left ++ right) */
export function nodeHash(left: Hex, right: Hex): Hex {
  return keccak256(concat(['0x01', left, right]));
}

/**
 * Checks an unpadded, bottom-up inclusion proof for the leaf at `index` in a
 * tree of `length` leaves. Same algorithm as EventLog.verifyInclusion
 * (RFC 9162 section 2.1.3.2).
 */
export function verifyInclusion(
  root: Hex,
  length: bigint | number,
  index: bigint | number,
  leaf: Hex,
  proof: readonly Hex[],
): boolean {
  const n = BigInt(length);
  let fn = BigInt(index);
  if (fn < 0n || fn >= n) return false;
  let sn = n - 1n;
  let h = leaf;
  for (const p of proof) {
    if (sn === 0n) return false;
    if ((fn & 1n) === 1n || fn === sn) {
      h = nodeHash(p, h);
      while (fn !== 0n && (fn & 1n) === 0n) {
        fn >>= 1n;
        sn >>= 1n;
      }
    } else {
      h = nodeHash(h, p);
    }
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n && h.toLowerCase() === root.toLowerCase();
}
