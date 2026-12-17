// Settings live in localStorage; ?rpc=, ?service= and ?chain= set them (an
// empty value clears one) and are then dropped from the address bar.
const KEY = 'eventlog.';
const get = (k: string) => localStorage.getItem(KEY + k) ?? '';
export const put = (k: string, v: string) => (v ? localStorage.setItem(KEY + k, v) : localStorage.removeItem(KEY + k));

export interface Settings {
  chainId: number;
  rpc: string;
  service: string;
  source: 'chain' | 'service';
}

export function loadSettings(): Settings {
  const url = new URL(location.href);
  let changed = false;
  for (const k of ['rpc', 'service', 'chain']) {
    if (url.searchParams.has(k)) {
      put(k, url.searchParams.get(k)!.trim());
      url.searchParams.delete(k);
      changed = true;
    }
  }
  if (changed) history.replaceState(null, '', url);
  const service = (get('service') || (import.meta.env.VITE_SERVICE_URL as string | undefined) || '').replace(/\/+$/, '');
  return {
    chainId: Number(get('chain')) || 10,
    rpc: get('rpc'),
    service,
    source: get('source') === 'chain' ? 'chain' : 'service',
  };
}
