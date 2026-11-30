import * as fs from 'fs';
import * as path from 'path';
import { Address, Cell, beginCell } from '@ton/core';
import { LiveAccount, fetchLiveAccount, parsePoolData } from '../wrappers/MainnetSnapshot';
import { SIGNATURE_FILE_FORMAT, SignatureFile, querySigningHash } from '../wrappers/MultisigV1';
import {
  Decoded, Labels, MULTISIG_V2_ORDER_CODE_HASH, POOL_STAGES, PoolStage, decodeBoc, decodeV2OrderData, liveV2OrderFindings,
  parseMultisigV2Data, poolStageProblems, render,
} from '../wrappers/OrderDecoder';

const USAGE = `Usage: npx ts-node scripts/decodeOrder.ts <order.boc | signature.json | order address> [options]
       npx ts-node scripts/decodeOrder.ts --pool <${POOL_STAGES.join(' | ')}> --manifest <manifest.json>
  --manifest <manifest.json>  names for the addresses and the list of files this migration expects
  --wallet-id <n>             wallet_id of the v1 multisig, to print the hash an owner signs (default: from the manifest, else 0)
  --order <order.boc>         with a signature file: the order it must belong to
  --expect <file.boc>         the decoded order must be this file
  --pool <stage>              read the pool on chain and check the roles the plan expects at that stage:
                              before-gov  GOV may go: governor_update_after == T and chain time past T
                              after-gov   governor, halter and approver are the new ones and the old multisig is still sudoer:
                                          the 5th SUDO approval and Rollback may go
                              after-sudo  SUDO has executed: sudoer is none
  Every time-dependent check uses the chain time of the account read (sync_utime), never this machine's clock.
  A file named DRAFT-*, and a manifest that does not record a checked build (dryRun false, governorChecked true), is refused.`;

type Manifest = {
  dryRun?: boolean; governorChecked?: boolean; pool: string; walletId: number; oldMultisig: string; newGovernor: string; newHalter: string; newApprover: string;
  migrationAt: number; labels: Record<string, string>; files: { file: string; hash: string; title: string }[];
};

export type DecodeDeps = { readAccount: (a: Address) => Promise<LiveAccount>; localNow: () => number; log: (line: string) => void };

const iso = (t: number) => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
const NOT_ARMED = 0xffffffffffff;

async function activeAccount(deps: DecodeDeps, address: Address): Promise<{ code: Cell; data: Cell; syncUtime: number }> {
  const account = await deps.readAccount(address);
  if (account.state !== 'active' || !account.code || !account.data) throw new Error(`${address} is ${account.state}, not an active contract`);
  if (account.syncUtime === undefined) throw new Error(`toncenter gave no sync_utime for ${address}: the chain time is unknown, nothing is decided by it`);
  return { code: account.code, data: account.data, syncUtime: account.syncUtime };
}

const clocks = (deps: DecodeDeps, chainNow: number) => `chain time ${iso(chainNow)}, this machine's clock ${iso(deps.localNow())}`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new Error(`${name} needs a value\n${USAGE}`);
  return args[i + 1];
}

function contentHash(decoded: Decoded): string | undefined {
  if (decoded.kind === 'multisig-v1-order') return decoded.orderHash;
  if (decoded.kind === 'multisig-v1-signed') return decoded.order.orderHash;
  if (decoded.kind === 'multisig-v2-actions') return decoded.actionsHash;
  if (decoded.kind === 'multisig-v2-order') return decoded.actions.actionsHash;
  return undefined;
}

function describeSignatureFile(text: string, orderPath: string | undefined, manifest: Manifest | undefined): { lines: string[]; problems: string[] } {
  const file = JSON.parse(text) as SignatureFile;
  const problems: string[] = [];
  if (file.format !== SIGNATURE_FILE_FORMAT) problems.push(`UNRECOGNISED signature file format ${file.format}`);
  const lines = [
    'multisig v1 signature file',
    `  multisig       ${file.multisig}`,
    `  owner          ${file.ownerId}`,
    `  query id       ${file.queryId}`,
    `  order hash     ${file.orderHash}`,
    `  hash signed    ${file.signedHash}`,
  ];
  if (orderPath) {
    const order = Cell.fromBoc(fs.readFileSync(orderPath))[0];
    const same = order.hash().toString('hex') === file.orderHash
      && querySigningHash(file.walletId, order).toString('hex') === file.signedHash;
    lines.push(`  belongs to     ${orderPath}: ${same ? 'yes' : 'NO'}`);
    if (!same) problems.push(`the signature is not for ${orderPath}`);
  }
  if (manifest) {
    const listed = manifest.files.find((f) => f.hash === file.orderHash);
    lines.push(listed ? `  signs          ${listed.file}: ${listed.title}` : '  signs          AN ORDER THAT IS NOT IN THE MANIFEST');
    if (!listed) problems.push(`the signed order ${file.orderHash} is not one of the files of the manifest`);
    if (!Address.parse(file.multisig).equals(Address.parse(manifest.oldMultisig))) {
      problems.push(`the signature is for multisig ${file.multisig}, the manifest names ${manifest.oldMultisig}`);
    }
  } else {
    lines.push('  NO MANIFEST was given: which order this signs is not checked against the plan');
  }
  lines.push('  the signature itself is checked against the owner key when the message is assembled');
  return { lines, problems };
}

async function decodeV2OrderAt(address: Address, deps: DecodeDeps): Promise<{ decoded: Decoded; problems: string[]; warnings: string[] }> {
  const account = await activeAccount(deps, address);
  const problems: string[] = [];
  const library = beginCell().storeUint(2, 8).storeBuffer(Buffer.from(MULTISIG_V2_ORDER_CODE_HASH, 'hex')).endCell({ exotic: true });
  if (!account.code.hash().equals(library.hash())) problems.push(`code of ${address} is ${account.code.hash().toString('hex')}, not the multisig v2 order`);
  const decoded = decodeV2OrderData(account.data);
  if (!decoded.address.equals(address)) problems.push(`order data belongs to ${decoded.address}, read from ${address}`);
  const multisig = parseMultisigV2Data((await activeAccount(deps, decoded.multisig)).data);
  deps.log(`order ${address} read at ${clocks(deps, account.syncUtime)}`);
  const live = liveV2OrderFindings(decoded, multisig, account.syncUtime);
  return { decoded, problems: [...problems, ...live.problems], warnings: live.warnings };
}

const DRAFT_PREFIX = 'DRAFT-';

function refusalsOf(args: string[], manifestPath: string | undefined, manifest: Manifest | undefined): string[] {
  const refusals: string[] = [];
  // Fail closed: a manifest without both fields may come from a builder that never recorded whether it checked the governor.
  if (manifest && !(manifest.dryRun === false && manifest.governorChecked === true)) {
    refusals.push(`DRY RUN manifest ${manifestPath}: dryRun is ${manifest.dryRun ?? 'missing'} and governorChecked is ${manifest.governorChecked ?? 'missing'}, `
      + 'only a build that checked the new governor writes false and true: nothing built from it may be signed or sent');
  }
  for (const file of [args[0], flag(args, '--order'), flag(args, '--expect'), manifestPath]) {
    if (file && !file.startsWith('--') && path.basename(file).startsWith(DRAFT_PREFIX)) {
      refusals.push(`${file} is a DRAFT file of a dry run built with NEW_GOVERNOR_UNCHECKED=1: nothing named ${DRAFT_PREFIX}* may be signed or sent`);
    }
  }
  return refusals;
}

async function checkPool(stage: string, manifest: Manifest | undefined, refusals: string[], deps: DecodeDeps): Promise<number> {
  if (!POOL_STAGES.includes(stage as PoolStage)) throw new Error(`--pool takes ${POOL_STAGES.join(', ')}, got ${stage}\n${USAGE}`);
  if (!manifest) throw new Error(`--pool needs --manifest: the expected roles and T come from it\n${USAGE}`);
  const pool = await activeAccount(deps, Address.parse(manifest.pool));
  const now = pool.syncUtime;
  const { roles } = parsePoolData(pool.data);
  const labels: Labels = new Map(Object.entries(manifest.labels));
  const named = (a: Address | null) => (a ? `${a}${labels.has(a.toRawString()) ? `  <- ${labels.get(a.toRawString())}` : ''}` : '(none)');
  deps.log([
    `pool ${manifest.pool} at ${clocks(deps, now)}`,
    `  governor               ${named(roles.governor)}`,
    `  governor_update_after  ${roles.governorUpdateAfter}${roles.governorUpdateAfter === NOT_ARMED ? ' (not armed)' : ` = ${iso(roles.governorUpdateAfter)}`}`
      + ` (T of the plan: ${manifest.migrationAt})`,
    `  halter                 ${named(roles.halter)}`,
    `  approver               ${named(roles.approver)}`,
    `  interest manager       ${named(roles.interestManager)}`,
    `  sudoer                 ${named(roles.sudoer)}`,
  ].join('\n'));
  const problems = [...refusals, ...poolStageProblems(stage as PoolStage, roles, {
    migrationAt: manifest.migrationAt,
    oldMultisig: Address.parse(manifest.oldMultisig),
    newGovernor: Address.parse(manifest.newGovernor),
    newHalter: Address.parse(manifest.newHalter),
    newApprover: Address.parse(manifest.newApprover),
  }, now)];
  if (problems.length > 0) {
    deps.log(`NOT ${stage.toUpperCase()}, DO NOT SEND OR APPROVE:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    return 1;
  }
  deps.log(`the pool is ${stage} as the plan expects`);
  return 0;
}

export async function decodeOrder(args: string[], deps: DecodeDeps): Promise<number> {
  const manifestPath = flag(args, '--manifest');
  const manifest = manifestPath ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Manifest : undefined;
  const refusals = refusalsOf(args, manifestPath, manifest);
  const stage = flag(args, '--pool');
  if (stage) return checkPool(stage, manifest, refusals, deps);
  const labels: Labels = new Map(Object.entries(manifest?.labels ?? {}));
  const walletId = Number(flag(args, '--wallet-id') ?? manifest?.walletId ?? 0);
  const target = args[0];
  if (!target || target.startsWith('--')) throw new Error(USAGE);
  const problems: string[] = [];
  const warnings: string[] = [];
  let decoded: Decoded;

  if (fs.existsSync(target)) {
    const raw = fs.readFileSync(target);
    if (raw.subarray(0, 1).toString() === '{') {
      const described = describeSignatureFile(raw.toString('utf8'), flag(args, '--order'), manifest);
      const fileProblems = [...refusals, ...described.problems];
      deps.log(described.lines.join('\n'));
      if (fileProblems.length > 0) {
        deps.log(`PROBLEMS, DO NOT USE:\n${fileProblems.map((p) => `  - ${p}`).join('\n')}`);
        return 1;
      }
      return 0;
    }
    let roots: Cell[];
    try {
      roots = Cell.fromBoc(raw);
    } catch (e) {
      deps.log(`UNRECOGNISED file ${target}: it is neither a bag of cells nor a signature file (${(e as Error).message})\nPROBLEMS, DO NOT SIGN`);
      return 1;
    }
    if (roots.length !== 1) {
      deps.log(`UNRECOGNISED file ${target}: ${roots.length} root cells where an order has one\nPROBLEMS, DO NOT SIGN`);
      return 1;
    }
    decoded = decodeBoc(roots[0], { walletId });
  } else {
    const fromChain = await decodeV2OrderAt(Address.parse(target), deps);
    decoded = fromChain.decoded;
    problems.push(...fromChain.problems);
    warnings.push(...fromChain.warnings);
  }

  const hash = contentHash(decoded);
  const lines = render({ ...decoded, problems: [] } as Decoded, labels).slice(0, -1);
  const expectPath = flag(args, '--expect');
  if (expectPath) {
    const expected = Cell.fromBoc(fs.readFileSync(expectPath))[0].hash().toString('hex');
    lines.push(`  same as ${expectPath}: ${expected === hash ? 'yes' : 'NO'}`);
    if (expected !== hash) problems.push(`content ${hash} is not ${expectPath} (${expected})`);
  }
  if (manifest) {
    const listed = manifest.files.find((f) => f.hash === hash);
    lines.push(listed ? `  in the manifest as ${listed.file}: ${listed.title}` : '  NOT IN THE MANIFEST');
    if (!listed) problems.push(`content ${hash} is not one of the files of ${manifestPath}`);
  }
  if (manifest && decoded.kind === 'multisig-v2-order' && !decoded.multisig.equals(Address.parse(manifest.newGovernor))) {
    problems.push(`this order belongs to multisig ${decoded.multisig}, the manifest names ${manifest.newGovernor}`);
  }
  problems.push(...decoded.problems);
  problems.unshift(...refusals);
  deps.log(lines.join('\n'));
  for (const w of warnings) deps.log(`WARNING: ${w}`);
  if (problems.length > 0) {
    deps.log(`PROBLEMS, DO NOT SIGN:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    return 1;
  }
  deps.log(manifest
    ? 'no problems found by the decoder'
    : 'the format is clean, but NO MANIFEST was given: addresses, amounts and roles are not checked against the plan');
  return 0;
}

if (require.main === module) {
  decodeOrder(process.argv.slice(2), {
    readAccount: fetchLiveAccount,
    localNow: () => Math.floor(Date.now() / 1000),
    log: (line) => console.log(line),
  }).then((code) => process.exit(code), (e) => {
    console.error(e.message);
    process.exit(2);
  });
}
