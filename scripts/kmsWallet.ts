import * as fs from 'fs';
import { Address, Cell, fromNano, toNano } from '@ton/core';
import { controllerInit } from '../wrappers/GovernanceMigration';
import { ControllerState, PoolState, fetchLiveAccount, parseControllerData, parsePoolData } from '../wrappers/MainnetSnapshot';
import { awsCli, kmsSigner } from '../wrappers/KmsSigner';
import {
  HashSigner,
  ROLE_MESSAGE_VALUE,
  ROLE_MESSAGE_VALUE_MAX,
  ROLE_MESSAGE_VALUE_MIN,
  WALLET_V4R2_CODE_HASH,
  WalletTransfer,
  approveTransfer,
  decodeWalletV4External,
  haltTransfer,
  parseWalletV4Data,
  plainTransfer,
  signWalletV4,
  walletV4,
} from '../wrappers/KmsWallet';
import { POOL } from './governanceMigration';

const USAGE = `Usage: npx ts-node scripts/kmsWallet.ts <command> --key-id <KMS key or alias> [--profile <aws profile>] [--region <region>]
  address                                  print the wallet address of the key and its state
  approve <controller>                     approver: let a controller borrow
  halt <pool or controller>                halter: stop the pool or one controller
  transfer <to> <amount in TON>            plain transfer, --comment <text>
Options: --out <new file.boc>, --value <TON attached to approve or halt>, --valid-for <seconds, 60 to 3600, default 600>, --pool <address>
The script signs and writes a file. It never sends anything to the network.`;

const OPTIONS: Record<string, string[]> = {
  address: [],
  approve: ['--out', '--value', '--valid-for', '--pool'],
  halt: ['--out', '--value', '--valid-for', '--pool'],
  transfer: ['--out', '--valid-for', '--comment'],
};
const VALID_FOR = { default: 600, min: 60, max: 3600 };
// Mode 3 skips a transfer the wallet cannot pay for and still spends the seqno.
const BALANCE_RESERVE = toNano('0.05');

export type WalletAccount = { balance: bigint; code?: Cell; data?: Cell };
export type KmsWalletDeps = {
  signer: HashSigner;
  readAccount: (address: Address) => Promise<WalletAccount>;
  now: () => number;
  log: (line: string) => void;
};

// A misspelt option must stop the run: skipped silently, it changes what gets signed.
function parseArgs(argv: string[]) {
  const command = argv[0];
  if (!(command in OPTIONS)) throw new Error(USAGE);
  const positionals: string[] = [];
  const options = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    if (!OPTIONS[command].includes(arg)) throw new Error(`Unknown option ${arg} for ${command}\n${USAGE}`);
    if (options.has(arg)) throw new Error(`Option ${arg} is given twice`);
    if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value`);
    options.set(arg, argv[++i]);
  }
  return { command, positionals, options };
}

function tonAmount(text: string, what: string): bigint {
  if (!/^\d+(\.\d{1,9})?$/.test(text)) throw new Error(`${what} must be a plain decimal number of TON, got "${text}"`);
  const value = toNano(text);
  if (value <= 0n) throw new Error(`${what} must be above zero`);
  return value;
}

function validForSeconds(text: string | undefined): number {
  if (text === undefined) return VALID_FOR.default;
  const seconds = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(seconds >= VALID_FOR.min && seconds <= VALID_FOR.max)) {
    throw new Error(`--valid-for takes ${VALID_FOR.min} to ${VALID_FOR.max} whole seconds, got "${text}"`);
  }
  return seconds;
}

function parseTarget(text: string): { address: Address; bounceable: boolean } {
  if (!Address.isFriendly(text)) return { address: Address.parse(text), bounceable: true };
  const friendly = Address.parseFriendly(text);
  if (friendly.isTestOnly) throw new Error(`${text} is a testnet address`);
  return { address: friendly.address, bounceable: friendly.isBounceable };
}

// The data of an account describes itself, so it proves nothing alone: the address has to be
// the one the pool's controller code gives for that data, as the pool derives it before lending.
async function readPool(deps: KmsWalletDeps, pool: Address): Promise<PoolState> {
  const account = await deps.readAccount(pool);
  if (!account.data) throw new Error(`Pool ${pool} is not deployed`);
  try {
    return parsePoolData(account.data);
  } catch {
    throw new Error(`${pool} does not hold pool data`);
  }
}

async function readController(deps: KmsWalletDeps, address: Address, pool: Address): Promise<ControllerState> {
  const poolState = await readPool(deps, pool);
  const account = await deps.readAccount(address);
  if (!account.data) throw new Error(`${address} is not deployed`);
  let controller: ControllerState;
  try {
    controller = parseControllerData(address, account.data);
  } catch {
    throw new Error(`${address} does not hold controller data`);
  }
  if (!controller.pool.equals(pool)) throw new Error(`${address} belongs to pool ${controller.pool}, not ${pool}`);
  const derived = controllerInit(poolState.controllerCode, controller.controllerId, controller.validator, pool, controller).address;
  if (!derived.equals(address)) throw new Error(`${address} is not a controller of pool ${pool}: its data describes ${derived}`);
  const { governor, approver, halter } = poolState.roles;
  if (!controller.governor.equals(governor) || !controller.approver.equals(approver) || !controller.halter.equals(halter)) {
    deps.log('Note: the roles of this controller are not the current roles of the pool, the pool does not lend to it now');
  }
  return controller;
}

async function roleTransfer(command: string, target: Address, wallet: Address, value: bigint | undefined, pool: Address, deps: KmsWalletDeps): Promise<WalletTransfer> {
  if (value !== undefined && (value < ROLE_MESSAGE_VALUE_MIN || value > ROLE_MESSAGE_VALUE_MAX)) {
    throw new Error(`--value takes ${fromNano(ROLE_MESSAGE_VALUE_MIN)} to ${fromNano(ROLE_MESSAGE_VALUE_MAX)} TON, got ${fromNano(value)}`);
  }
  if (command === 'halt' && target.equals(pool)) {
    const { halter } = (await readPool(deps, pool)).roles;
    if (!halter.equals(wallet)) throw new Error(`The halter of the pool is ${halter}, not this wallet`);
    deps.log(`Target: the pool ${pool}`);
    return haltTransfer(pool, value ?? ROLE_MESSAGE_VALUE);
  }
  const controller = await readController(deps, target, pool);
  const role = command === 'approve' ? controller.approver : controller.halter;
  if (!role.equals(wallet)) throw new Error(`The ${command === 'approve' ? 'approver' : 'halter'} of ${target} is ${role}, not this wallet`);
  deps.log(`Target: controller ${controller.controllerId} of validator ${controller.validator}, approved ${controller.approved}, halted ${controller.halted}`);
  deps.log(`Its governor is ${controller.governor}`);
  return command === 'approve' ? approveTransfer(target, value ?? ROLE_MESSAGE_VALUE) : haltTransfer(target, value ?? ROLE_MESSAGE_VALUE);
}

export async function runKmsWallet(argv: string[], deps: KmsWalletDeps): Promise<{ wallet: Address; file?: string }> {
  const { command, positionals, options } = parseArgs(argv);

  const publicKey = await deps.signer.publicKey();
  const wallet = walletV4(publicKey);
  const account = await deps.readAccount(wallet.address);
  let seqno = 0;
  if (account.code) {
    const code = account.code.hash().toString('hex');
    if (code !== WALLET_V4R2_CODE_HASH) throw new Error(`The code at ${wallet.address} is ${code}, it is not the wallet v4R2 code`);
    const stored = parseWalletV4Data(account.data!);
    if (!stored.publicKey.equals(publicKey)) throw new Error(`The wallet at ${wallet.address} holds another public key`);
    if (stored.walletId !== wallet.walletId) throw new Error(`The wallet at ${wallet.address} has wallet id ${stored.walletId}, expected ${wallet.walletId}`);
    // A plugin may take money out of the wallet without a signature.
    if (stored.hasPlugins) throw new Error(`The wallet at ${wallet.address} has plugins installed`);
    seqno = stored.seqno;
  }
  deps.log(`Wallet ${wallet.address} (v4R2, public key ${publicKey.toString('hex')})`);
  deps.log(`State: ${account.code ? 'deployed' : 'not deployed'}, seqno ${seqno}, balance ${fromNano(account.balance)} TON`);
  if (command === 'address') {
    if (positionals.length !== 0) throw new Error(USAGE);
    return { wallet: wallet.address };
  }

  const validFor = validForSeconds(options.get('--valid-for'));
  const file = options.get('--out') ?? `kms-wallet-${command}-seqno-${seqno}.boc`;
  if (fs.existsSync(file)) throw new Error(`${file} already exists: name a new file`);

  let transfer: WalletTransfer;
  if (command === 'transfer') {
    if (positionals.length !== 2) throw new Error(USAGE);
    const to = parseTarget(positionals[0]);
    transfer = plainTransfer(to.address, tonAmount(positionals[1], 'The amount'), options.get('--comment'), to.bounceable);
  } else {
    if (positionals.length !== 1) throw new Error(USAGE);
    const value = options.has('--value') ? tonAmount(options.get('--value')!, '--value') : undefined;
    const pool = parseTarget(options.get('--pool') ?? POOL.toString()).address;
    transfer = await roleTransfer(command, parseTarget(positionals[0]).address, wallet.address, value, pool, deps);
  }
  if (transfer.value + BALANCE_RESERVE > account.balance) {
    throw new Error(`The wallet holds ${fromNano(account.balance)} TON and this message sends ${fromNano(transfer.value)} TON: `
      + 'the transfer would be skipped and the seqno spent. Top up the wallet first.');
  }

  const signed = await signWalletV4(deps.signer, { seqno, validUntil: deps.now() + validFor, transfers: [transfer] });
  // The state above was read for the first key the signer named; a signer that answers differently now signed for another wallet.
  if (!signed.wallet.equals(wallet.address)) throw new Error(`The signer named another public key while signing: the message is for ${signed.wallet}`);
  // Printed from the bytes that go into the file, not from what was asked for.
  const decoded = decodeWalletV4External(signed.external);
  for (const t of decoded.transfers) {
    deps.log(`Sends: ${t.what} to ${t.to.toString({ bounceable: t.bounce })}, ${fromNano(t.value)} TON, mode ${t.mode}`);
  }
  deps.log(`Valid until ${new Date(decoded.validUntil * 1000).toISOString()}, ${decoded.hasInit ? 'deploys the wallet' : 'no state init'}`);
  deps.log(`Hash signed: ${decoded.hashSigned.toString('hex')}`);

  const boc = signed.external.toBoc();
  fs.writeFileSync(file, boc, { flag: 'wx' });
  deps.log(`Wrote ${file} (${boc.length} bytes), message hash ${signed.external.hash().toString('hex')}`);
  deps.log('Nothing was sent to the network.');
  return { wallet: wallet.address, file };
}

function ownOption(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${name} needs a value\n${USAGE}`);
  return argv[i + 1];
}

async function main() {
  const argv = process.argv.slice(2);
  const keyId = ownOption(argv, '--key-id');
  if (!keyId) throw new Error(USAGE);
  const own = new Set(['--key-id', '--profile', '--region']);
  const rest = argv.filter((a, i) => !own.has(a) && !own.has(argv[i - 1]));
  await runKmsWallet(rest, {
    signer: kmsSigner(keyId, awsCli(ownOption(argv, '--profile'), ownOption(argv, '--region'))),
    readAccount: fetchLiveAccount,
    now: () => Math.floor(Date.now() / 1000),
    log: (line) => console.log(line),
  });
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
