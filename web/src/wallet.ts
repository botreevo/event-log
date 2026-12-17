// Injected wallets: EIP-6963 discovery, falling back to window.ethereum.
import { createWalletClient, custom, numberToHex, type Chain, type Hex, type WalletClient } from 'viem';

export interface Eip1193 {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, fn: (...a: never[]) => void): void;
}
export interface Found {
  name: string;
  provider: Eip1193;
}

const found: Found[] = [];
if (typeof window !== 'undefined') {
  window.addEventListener('eip6963:announceProvider', (e) => {
    const d = (e as CustomEvent<{ info: { name: string }; provider: Eip1193 }>).detail;
    if (!found.some((f) => f.provider === d.provider)) found.push({ name: d.info.name, provider: d.provider });
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}

export function wallets(): Found[] {
  if (found.length) return found;
  const legacy = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  return legacy ? [{ name: 'Browser wallet', provider: legacy }] : [];
}

export async function requestAccount(p: Eip1193): Promise<Hex> {
  const accounts = (await p.request({ method: 'eth_requestAccounts' })) as Hex[];
  if (!accounts.length) throw new Error('The wallet returned no account.');
  return accounts[0];
}

/** A wallet client on `chain`, asking the wallet to switch (or add the chain) if it is elsewhere. */
export async function walletOn(p: Eip1193, chain: Chain, account: Hex): Promise<WalletClient> {
  const current = Number((await p.request({ method: 'eth_chainId' })) as string);
  if (current !== chain.id) {
    try {
      await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: numberToHex(chain.id) }] });
    } catch (e) {
      if ((e as { code?: number }).code !== 4902) throw e;
      await p.request({
        method: 'wallet_addEthereumChain',
        params: [{
          chainId: numberToHex(chain.id),
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: chain.rpcUrls.default.http,
          blockExplorerUrls: chain.blockExplorers ? [chain.blockExplorers.default.url] : [],
        }],
      });
    }
  }
  return createWalletClient({ account, chain, transport: custom(p) });
}
