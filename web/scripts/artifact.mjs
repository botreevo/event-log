// Writes artifacts/EventLog.json from the Foundry build output: ABI, creation
// code, and the address the contract gets on every chain when deployed through
// the deterministic deployment proxy. Run `forge build` in contracts/ first.
// `--check` fails instead of writing if the committed file is out of date.
import { readFileSync, writeFileSync } from 'node:fs';
import { encodeAbiParameters, getCreate2Address, keccak256 } from 'viem';

const root = new URL('../../', import.meta.url);
const built = JSON.parse(readFileSync(new URL('contracts/out/EventLog.sol/EventLog.json', root), 'utf8'));

// https://github.com/Arachnid/deterministic-deployment-proxy
const deployer = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const salt = '0x' + '00'.repeat(32);
const bytecode = built.bytecode.object;

const defaultConfig = {
  targetBytesPerDay: 5_000_000n,
  freeBytes: 256_000n,
  doublingBytes: 8_000n,
  initialWeiPerByte: 10_000n,
  messageOverhead: 16,
};
const configType = built.abi.find((x) => x.name === 'getConfig').outputs[0];
const canonicalStream = keccak256(
  encodeAbiParameters([configType, { type: 'bytes32' }], [defaultConfig, salt]),
);

const artifact = {
  contractName: 'EventLog',
  compiler: built.metadata?.compiler?.version ?? '0.8.30',
  deployer,
  salt,
  address: getCreate2Address({ from: deployer, salt, bytecode }),
  canonicalStream,
  abi: built.abi,
  bytecode,
};
const text = JSON.stringify(artifact, null, 2) + '\n';
const path = new URL('artifacts/EventLog.json', root);
if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8') !== text) {
    console.error('artifacts/EventLog.json is out of date: run `npm run artifact` in web/');
    process.exit(1);
  }
  console.log('artifact up to date:', artifact.address);
} else {
  writeFileSync(path, text);
  console.log('wrote', artifact.address, 'canonical stream', canonicalStream);
}
