import { formatEther, formatGwei, hexToBytes, type Hex } from 'viem';

const decoder = new TextDecoder('utf-8', { fatal: true });

/** The message as text if it is valid UTF-8 with no control characters (newline and tab aside). */
export function asText(data: Hex): string | null {
  try {
    const s = decoder.decode(hexToBytes(data));
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd]/.test(s)) return null;
    return s;
  } catch {
    return null;
  }
}

export function short(hex: string, head = 10, tail = 8): string {
  return hex.length <= head + tail + 1 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function wei(v: bigint): string {
  if (v === 0n) return '0 wei';
  if (v < 1_000_000n) return `${v.toLocaleString('en-US')} wei`;
  if (v < 10n ** 14n) return `${trim(formatGwei(v))} gwei`;
  return `${trim(formatEther(v))} ETH`;
}

function trim(s: string): string {
  const [i, f = ''] = s.split('.');
  const frac = f.slice(0, 6).replace(/0+$/, '');
  return frac ? `${Number(i).toLocaleString('en-US')}.${frac}` : Number(i).toLocaleString('en-US');
}

export function bytes(n: number): string {
  if (n < 1000) return `${Math.round(n)} B`;
  if (n < 1e6) return `${+(n / 1e3).toFixed(1)} kB`;
  if (n < 1e9) return `${+(n / 1e6).toFixed(2)} MB`;
  return `${+(n / 1e9).toFixed(2)} GB`;
}

export function num(n: bigint | number): string {
  return n.toLocaleString('en-US');
}

export function time(ts: number): string {
  return new Date(ts * 1000).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

export function isHex(s: string): s is Hex {
  return /^0x([0-9a-fA-F]{2})*$/.test(s);
}
