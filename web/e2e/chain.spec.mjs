// End-to-end run of the dapp against a local anvil chain, with an injected
// wallet that forwards to anvil's first dev account.
//
//   node e2e/chain.spec.mjs
//
// Starts its own anvil (port 8546, chain id 10) and vite dev server (5174) and
// stops them afterwards. Needs anvil on PATH and playwright's chromium.
//
// SERVICE_URL=http://127.0.0.1:8080 runs the service half against a real
// follower service (which must follow this anvil and have its relay on)
// instead of the in-process stand-in from mock-service.mjs.
// SHOTS=dir writes screenshots there.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPublicClient, createWalletClient, http, stringToHex } from 'viem';
import { optimism } from 'viem/chains';
import { startMockService } from './mock-service.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const artifact = JSON.parse(readFileSync(new URL('../../artifacts/EventLog.json', import.meta.url), 'utf8'));

const RPC = 'http://127.0.0.1:8546';
const APP = 'http://127.0.0.1:5174';
const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'; // anvil dev account 0
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const procs = [];
const run = (cmd, args, opts = {}) => {
  const p = spawn(cmd, args, { stdio: 'ignore', ...opts });
  procs.push(p);
  return p;
};
const until = async (what, fn, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if (await fn()) return;
    } catch {}
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};
const step = (s) => console.log(`ok  ${s}`);
const assert = (cond, msg) => {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
};

const chain = { ...optimism, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const dev = createWalletClient({ chain, transport: http(RPC), account: ACCOUNT });
const call = { address: artifact.address, abi: artifact.abi };

// A minimal EIP-1193 provider: answers the account and chain questions itself
// and forwards everything else (including eth_sendTransaction, which anvil
// signs for its dev accounts) to the node.
function injectWallet({ rpc, account }) {
  let id = 0;
  window.ethereum = {
    async request({ method, params }) {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [account];
      if (method === 'eth_chainId') return '0xa';
      if (method === 'wallet_switchEthereumChain') return null;
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: params ?? [] }),
      });
      const body = await res.json();
      if (body.error) throw Object.assign(new Error(body.error.message), body.error);
      return body.result;
    },
    on() {},
  };
}

async function main() {
  run('anvil', ['--port', '8546', '--chain-id', '10', '--block-time', '1']);
  run('node_modules/.bin/vite', ['--host', '127.0.0.1'], { cwd: new URL('..', import.meta.url).pathname });
  await until('anvil', () => pub.getBlockNumber());
  await until('vite', async () => (await fetch(APP)).ok);

  const browser = await chromium.launch();
  const open = async (opts = {}) => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1, ...opts });
    await context.addInitScript(injectWallet, { rpc: RPC, account: ACCOUNT });
    const page = await context.newPage();
    page.on('pageerror', (e) => console.log('page error:', e.message));
    return page;
  };
  const shot = async (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  const message = (page, i) => page.locator(`.message[data-index="${i}"]`);
  const post = async (page, text, button = 'Post with wallet') => {
    await page.getByLabel('Message').fill(text);
    await page.getByRole('button', { name: button }).click();
  };

  // ---- not deployed -> deploy ----
  const page = await open();
  await page.goto(`${APP}/?rpc=${encodeURIComponent(RPC)}&service=`);
  await page.getByRole('heading', { name: /A public log that anyone can write to/ }).waitFor();
  await shot(page, '00-home-not-deployed');
  await page.getByRole('link', { name: 'Canonical stream', exact: true }).click();
  await page.getByRole('heading', { name: 'Not deployed on OP Mainnet' }).waitFor();
  assert(!new URL(page.url()).search, 'query-string overrides are dropped from the address bar');
  await shot(page, '01-not-deployed');
  await page.getByRole('button', { name: 'Deploy EventLog' }).click();
  await page.getByRole('heading', { name: 'Canonical stream' }).waitFor();
  await page.getByText('No messages yet.').waitFor();
  assert((await pub.getCode({ address: artifact.address }))?.length > 2, 'code at the artifact address');
  assert((await pub.readContract({ ...call, functionName: 'canonicalStream' })) === artifact.canonicalStream, 'canonical stream id matches the artifact');
  step('page shows "not deployed", Deploy puts the contract at the artifact address, canonical stream is empty');
  await shot(page, '02-empty-stream');

  // ---- two posts through the wallet ----
  await page.getByLabel('Message').fill('hello, log');
  await page.getByText('congestion fee').waitFor();
  assert(await page.getByText('congestion fee none').count(), 'free append quotes no fee');
  await page.getByRole('button', { name: 'Post with wallet' }).click();
  await message(page, 0).getByText('hello, log').waitFor();
  await post(page, 'second message\nwith two lines');
  await message(page, 1).getByText('second message').waitFor();
  const order = await page.locator('.message').evaluateAll((els) => els.map((e) => e.dataset.index));
  assert(order.join() === '1,0', `newest first, got ${order}`);
  assert((await message(page, 0).locator('.mark').textContent()) === 'on chain', 'chain-read messages are marked on chain');
  step('two messages posted through the wallet appear as #0 and #1, newest first');

  // hex mode
  await page.getByLabel('hex').check();
  await post(page, '0xff00fe');
  await message(page, 2).getByText('0xff00fe').waitFor();
  await message(page, 2).getByText('hex · 3 bytes').waitFor();
  await page.getByLabel('hex').uncheck();
  step('raw bytes posted in hex mode are shown as hex');

  // ---- a custom stream small enough to charge a fee ----
  await page.getByRole('link', { name: 'New stream' }).click();
  for (const [name, value] of Object.entries({
    targetBytesPerDay: '1000', freeBytes: '100', doublingBytes: '100', initialWeiPerByte: '1000', messageOverhead: '15', salt: 'e2e',
  })) await page.locator(`input[name="${name}"]`).fill(value);
  await page.getByText('Message overhead must be 16 to 65535.').waitFor();
  assert(await page.getByRole('button', { name: 'Create stream' }).isDisabled(), 'invalid config cannot be submitted');
  await page.locator('input[name="messageOverhead"]').fill('16');
  const id = await page.getByTestId('new-id').textContent();
  const expected = await pub.readContract({
    ...call,
    functionName: 'streamId',
    args: [{ targetBytesPerDay: 1000n, freeBytes: 100n, doublingBytes: 100n, initialWeiPerByte: 1000n, messageOverhead: 16 }, stringToHex('e2e', { size: 32 })],
  });
  assert(id === expected, `locally computed stream id ${id} equals the contract's ${expected}`);
  await shot(page, '03-new-stream');
  await page.getByRole('button', { name: 'Create stream' }).click();
  await page.waitForURL(`**/#/s/${id}`);
  await page.getByText('No messages yet.').waitFor();
  step('custom stream created; the id computed in the browser equals the contract\'s streamId()');

  // 184 bytes + 16 overhead = 200: 100 free, then one full doubling interval at 1000 -> 2000 wei/byte = 150,000 wei.
  const sink = await pub.getBalance({ address: '0x0000000000000000000000000000000000000000' });
  await page.getByLabel('Message').fill('x'.repeat(184));
  await page.getByText('150,000 wei').waitFor();
  await page.getByRole('button', { name: 'Post with wallet' }).click();
  await message(page, 0).waitFor();
  // On anvil the zero address is also the block's fee recipient, so take the tip back out.
  const [log] = await pub.getLogs({ ...call, event: artifact.abi.find((x) => x.name === 'Append'), args: { stream: id }, fromBlock: 0n });
  const receipt = await pub.getTransactionReceipt({ hash: log.transactionHash });
  const block = await pub.getBlock({ blockNumber: receipt.blockNumber });
  assert(block.transactions.length === 1, 'the append is alone in its block');
  const tip = receipt.gasUsed * (receipt.effectiveGasPrice - block.baseFeePerGas);
  const paid = (await pub.getBalance({ address: '0x0000000000000000000000000000000000000000' })) - sink - tip;
  const tx = await pub.getTransaction({ hash: log.transactionHash });
  assert(tx.value === 165001n, `sent the quote plus a 10% margin, got ${tx.value}`);
  assert(paid === 150000n, `fee sink received ${paid}, expected 150000 (the margin is refunded)`);
  await page.getByText(/per byte/).waitFor(); // the price readout switches from "free for the next…"
  await shot(page, '04-priced-stream');
  step('nonzero fee of 150,000 wei quoted and exactly that paid');

  // An append that would pass the price cap is refused with a readable error.
  await page.getByLabel('Message').fill('y'.repeat(7000));
  await page.getByText(/too congested/).waitFor();
  step('FeeOverflow is decoded into a sentence');

  // ---- history read back by the backward walk ----
  // 40 more canonical messages, sent without waiting so several batches share a block.
  const hashes = [];
  for (let i = 0; i < 20; i++) {
    if (i === 10) await new Promise((r) => setTimeout(r, 1500)); // so the walk crosses a block boundary too
    hashes.push(await dev.writeContract({
      ...call, functionName: 'append', gas: 400_000n,
      args: [artifact.canonicalStream, [stringToHex(`bulk ${2 * i}`), stringToHex(`bulk ${2 * i + 1}`)]],
    }));
  }
  const receipts = await Promise.all(hashes.map((hash) => pub.waitForTransactionReceipt({ hash })));
  const blocks = new Set(receipts.map((r) => r.blockNumber));
  assert(blocks.size < receipts.length, 'some batches share a block');

  await page.goto(`${APP}/#/canonical`);
  await page.reload();
  await message(page, 42).getByText('bulk 39').waitFor();
  let shown = await page.locator('.message').evaluateAll((els) => els.map((e) => Number(e.dataset.index)));
  assert(shown[0] === 42 && shown.every((v, i) => v === 42 - i), `contiguous newest-first, got ${shown}`);
  assert(shown.length >= 30 && shown.length < 43, `first page is partial (${shown.length})`);
  await page.getByRole('button', { name: 'Load older' }).click();
  await message(page, 0).getByText('hello, log').waitFor();
  shown = await page.locator('.message').evaluateAll((els) => els.map((e) => Number(e.dataset.index)));
  assert(shown.length === 43 && shown.every((v, i) => v === 42 - i), `all 43 after Load older, got ${shown.length}`);
  assert(!(await page.getByRole('button', { name: 'Load older' }).count()), 'nothing older than #0');
  step(`after reload, 43 messages across ${blocks.size + 3} blocks (${blocks.size} of them holding several batches) read back by walking prevBlock (a first page, then Load older)`);

  // live update: a message appended elsewhere shows up without a reload
  await dev.writeContract({ ...call, functionName: 'append', gas: 400_000n, args: [artifact.canonicalStream, [stringToHex('from elsewhere')]] });
  await message(page, 43).getByText('from elsewhere').waitFor({ timeout: 15_000 });
  step('a message appended from outside appears by polling');
  await shot(page, '05-stream-light');

  // ---- service source ----
  const mock = process.env.SERVICE_URL ? null : await startMockService({ rpc: RPC, artifact, port: 8099, chain });
  const service = process.env.SERVICE_URL ?? mock.url;
  await page.goto(`${APP}/?service=${encodeURIComponent(service)}#/canonical`);
  await page.reload();
  await page.getByRole('button', { name: 'Service' }).waitFor();
  await message(page, 43).locator('.mark.verified').waitFor();
  const marks = await page.locator('.message .mark').allTextContents();
  assert(marks.length === 30 && marks.every((m) => m === 'verified'), `all 30 service messages verified, got ${[...new Set(marks)]}`);
  await page.getByRole('button', { name: 'Load older' }).click();
  await message(page, 0).locator('.mark.verified').waitFor();
  step('service source: 30 messages, then older ones, each verified in the browser against the on-chain root');

  await post(page, 'through the relay', 'Post via relay, free');
  await page.getByText(/Posted by the relay as #44/).waitFor({ timeout: 30_000 }).catch(async (e) => {
    console.log('relay state:', await page.locator('.status, .bad').allTextContents());
    throw e;
  });
  await message(page, 44).locator('.mark.verified').waitFor({ timeout: 15_000 });
  step('relay post: submission polled to "included", message appears and verifies');
  await shot(page, '06-stream-service');

  if (mock) {
    // A service that lies about a message is caught.
    mock.tamper(40);
    await page.reload();
    await message(page, 40).locator('.mark.failed').waitFor();
    assert((await message(page, 41).locator('.mark').textContent()) === 'verified', 'neighbours still verify');
    await shot(page, '07-proof-failed');
    mock.tamper(-1);
    step('a tampered message from the service is marked "proof failed"');

    // Service down: the app says so and falls back to the chain.
    await mock.stop();
    await page.reload();
    await page.getByText(/Service unavailable, reading from the chain instead/).waitFor();
    await message(page, 44).locator('.mark.chain').waitFor();
    step('with the service down the app falls back to reading the chain');
  }

  if (SHOTS) {
    const dark = await open({ colorScheme: 'dark' });
    await dark.goto(`${APP}/?rpc=${encodeURIComponent(RPC)}&service=#/canonical`);
    await message(dark, 44).waitFor();
    await dark.getByLabel('Message').fill('A message being written');
    await dark.getByText('congestion fee').waitFor();
    await shot(dark, '08-stream-dark');
    const home = await open();
    await home.goto(`${APP}/?rpc=${encodeURIComponent(RPC)}&service=#/`);
    await home.locator('.latest .message').first().waitFor();
    await shot(home, '12-home');
    const homePhone = await open({ viewport: { width: 390, height: 844 }, isMobile: true, colorScheme: 'dark' });
    await homePhone.goto(`${APP}/?rpc=${encodeURIComponent(RPC)}&service=#/`);
    await homePhone.locator('.latest .message').first().waitFor();
    await shot(homePhone, '13-home-phone-dark');
    const phone = await open({ viewport: { width: 390, height: 844 }, isMobile: true });
    await phone.goto(`${APP}/?rpc=${encodeURIComponent(RPC)}&service=#/canonical`);
    await message(phone, 44).waitFor();
    await shot(phone, '09-stream-phone');
    await phone.goto(`${APP}/#/new`);
    await phone.getByRole('button', { name: /Create stream|Open it/ }).or(phone.getByText('This stream already exists')).first().waitFor();
    await shot(phone, '10-new-stream-phone');
    const phoneDark = await open({ viewport: { width: 390, height: 844 }, isMobile: true, colorScheme: 'dark' });
    await phoneDark.goto(`${APP}/?rpc=${encodeURIComponent(RPC)}&service=#/s/${id}`);
    await message(phoneDark, 0).waitFor();
    await shot(phoneDark, '11-priced-phone-dark');
  }

  await browser.close();
  console.log('\nall passed');
}

main()
  .catch((e) => {
    console.error('\nFAILED:', e.message);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const p of procs) p.kill();
    setTimeout(() => process.exit(), 500);
  });
