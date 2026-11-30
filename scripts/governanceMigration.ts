import * as fs from 'fs';
import * as path from 'path';
import { Address, Cell, Dictionary, fromNano, loadMessageRelaxed, toNano } from '@ton/core';
import {
  CONTROLLER_MESSAGE_VALUE,
  ControllerRoles,
  GOVERNOR_QUARANTINE,
  MULTISIG_BALANCE_RESERVE,
  OrderMessage,
  POOL_MESSAGE_VALUE,
  V1_COMPLETABLE_CELLS,
  buildOrder,
  measureOrder,
  prepareGovernanceMigrationBody,
  restoreRolesAfterUpgrade,
  setRolesBody,
  setSudoerBody,
  sudoUpgradeBody,
  v2OrderActions,
} from '../wrappers/GovernanceMigration';
import { walletV4 } from '../wrappers/KmsWallet';
import { AccountSnapshot, ControllerState, discoverControllers, loadOrTakeSnapshot, parsePoolData, snapshotLoader } from '../wrappers/MainnetSnapshot';
import {
  MULTISIG_V1_CODE_HASH, V1_NEW_QUERY_CUTOFF, orderQueryId, parseMultisigV1Data, pendingQueryIds, querySigningHash,
} from '../wrappers/MultisigV1';
import { Labels, MULTISIG_V2_CODE_HASH, decodeV1Order, decodeV2Actions, parseMultisigV2Data, render } from '../wrappers/OrderDecoder';
import { compileRestoreRoles } from '../wrappers/RollbackRoles';

export const POOL = Address.parse('EQD2_4d91M4TVbEBVyBF8J1UwpMJc361LKVCz6bBlffMW05o');
export const OLD_MULTISIG = Address.parse('EQDbsFaxyZERqMVfeS4BI1ElUynogUXM62-AquTbh71CMP2C');
const EXPECTED_CONTROLLERS = 8;
const EXPECTED_V2_THRESHOLD = 5;
export const EXPECTED_V2_SIGNERS_NUM = 8;
// SUDO sends its 0.5 TON with send mode 1 out of the new multisig's own balance: if that cannot cover it, the action phase
// fails (37), the order is spent and the old multisig stays sudoer. The floor keeps a margin over that need.
export const MIN_V2_BALANCE = toNano('1');
// The pool takes GOV only once governor_update_after < now() of its own transaction, so GOV is sent this long after T.
export const GOV_NOT_BEFORE = 300;
// A masterchain controller pays for set_sudoer out of the value attached: under the floor it runs out of gas and keeps its sudoer.
export const CONTROLLER_VALUE_MIN = toNano('0.2');
export const CONTROLLER_VALUE_MAX = toNano('1');
// The governor, pending-query and funding checks read the snapshot, so a real build takes none older than this.
export const MAX_SNAPSHOT_AGE = 1800;

export type MigrationParams = {
  pool: Address;
  oldMultisig: Address;
  walletId: number;
  newGovernor: Address;
  newHalter: Address;
  newApprover: Address;
  newInterestManager: Address;
  migrationAt: number;
  sendNowFrom?: number;
  sendNowExpiresAt: number;
  heldExpiresAt: number;
  nonceBase: number;
  previousRoles: ControllerRoles;
  controllers: ControllerState[];
  restoreRolesCode: Cell;
  controllerValue: bigint;
  draft?: boolean;
};

export type BuiltFile = {
  file: string;
  title: string;
  kind: 'multisig-v1-order' | 'multisig-v2-actions';
  when: string;
  cell: Cell;
  validator?: Address;
  controllers?: ControllerState[];
};

const iso = (t: number) => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
const CET = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', weekday: 'short', day: '2-digit', month: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
});

export function cet(t: number): string {
  const part = Object.fromEntries(CET.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]));
  return `${part.weekday} ${part.day}.${part.month} ${part.hour}:${part.minute}:${part.second} ${part.timeZoneName}`;
}

export const lastSend = (expireAt: number) => expireAt - V1_NEW_QUERY_CUTOFF;

export function oneShotNote(order: Cell): string {
  return measureOrder(order).cells <= V1_COMPLETABLE_CELLS ? ''
    : '. Send it only as one message carrying every signature ("Sign & send with files"), never with a plain "Sign & send": '
      + 'a copy left pending on chain can never be completed, only a new order signed again replaces it';
}

export function buildMigrationFiles(p: MigrationParams): BuiltFile[] {
  if (p.controllerValue < CONTROLLER_VALUE_MIN || p.controllerValue > CONTROLLER_VALUE_MAX) {
    throw new Error(`CONTROLLER_VALUE ${fromNano(p.controllerValue)} TON is outside ${fromNano(CONTROLLER_VALUE_MIN)}..${fromNano(CONTROLLER_VALUE_MAX)} TON`);
  }
  for (const c of p.controllers) {
    if (!c.governor.equals(p.oldMultisig)) throw new Error(`Controller ${c.address} is governed by ${c.governor}, not by the old multisig`);
  }
  const byValidator = new Map<string, ControllerState[]>();
  for (const c of p.controllers) {
    const key = c.validator.toRawString();
    byValidator.set(key, [...(byValidator.get(key) ?? []), c]);
  }
  const pairs = [...byValidator.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => [...byValidator.get(key)!].sort((a, b) => a.controllerId - b.controllerId));
  const name = (file: string) => (p.draft ? `DRAFT-${file}` : file);
  const toPool = (body: Cell): OrderMessage => ({ to: p.pool, value: POOL_MESSAGE_VALUE, body });
  let nonce = p.nonceBase;
  const v1 = (file: string, title: string, when: string, messages: OrderMessage[], expireAt: number): BuiltFile => {
    const cell = buildOrder(messages, expireAt, nonce++);
    return { file: name(file), title, when: `${when}${oneShotNote(cell)}`, kind: 'multisig-v1-order', cell };
  };
  const sendNowWhen = `send ${p.sendNowFrom === undefined ? 'once signed' : `${cet(p.sendNowFrom)} or later`}, `
    + `last send ${cet(lastSend(p.sendNowExpiresAt))}`;
  const heldLastSend = `last send ${cet(lastSend(p.heldExpiresAt))}`;
  const imWhen = `${sendNowWhen}. Send it as one message carrying every signature. The last send binds the last signature of an IM `
    + `already pending on chain too: the multisig would complete that until ${cet(p.sendNowExpiresAt)}, while the pool refuses prepare `
    + `from ${cet(p.migrationAt - GOVERNOR_QUARANTINE)} on and still replaces the interest manager`;

  const files: BuiltFile[] = [];
  files.push(v1('IM.boc', 'IM: announce the switch time T, replace the interest manager', imWhen, [
    toPool(prepareGovernanceMigrationBody(p.migrationAt)),
    toPool(setRolesBody({ interestManager: p.newInterestManager })),
  ], p.sendNowExpiresAt));
  files.push(v1('GOV.boc', 'GOV: hand governor, halter and approver over',
    `HOLD the signatures in files. Send not before ${cet(p.migrationAt + GOV_NOT_BEFORE)}, and only once decodeOrder.ts --pool before-gov `
    + `passes: governor_update_after == ${p.migrationAt} and chain time past T; ${heldLastSend}`,
    [toPool(setRolesBody({ governor: p.newGovernor, halter: p.newHalter, approver: p.newApprover }))], p.heldExpiresAt));
  pairs.forEach((pair, i) => {
    files.push({
      ...v1(`S${i + 1}.boc`, `S${i + 1}: new multisig becomes sudoer of ${pair.length} old controllers of validator ${pair[0].validator}`,
        sendNowWhen, pair.map((c) => ({ to: c.address, value: p.controllerValue, body: setSudoerBody(p.newGovernor) })), p.sendNowExpiresAt),
      validator: pair[0].validator,
      controllers: pair,
    });
  });
  files.push(v1('Rollback.boc', 'Rollback: sudo upgrade that gives governor, halter and approver back',
    'HOLD the signatures in files. Send only while decodeOrder.ts --pool after-gov passes: GOV is on chain and the old multisig '
    + `is still sudoer, which SUDO ends; ${heldLastSend}`,
    [toPool(sudoUpgradeBody(restoreRolesAfterUpgrade(p.restoreRolesCode, p.previousRoles)))], p.heldExpiresAt));
  files.push({
    file: name('SUDO.boc'),
    title: 'SUDO: first order of the NEW multisig, revokes the old multisig as sudoer of the pool',
    when: 'create on multisig.ton.org as "Arbitrary order". Give the 5th approval only once decodeOrder.ts --pool after-gov passes '
      + `(governor == new multisig v2, old multisig still sudoer), and only while the new multisig holds at least ${fromNano(MIN_V2_BALANCE)} TON`,
    kind: 'multisig-v2-actions',
    cell: v2OrderActions([{ to: p.pool, value: POOL_MESSAGE_VALUE, body: setSudoerBody(null) }]),
  });
  return files;
}

export type Schedule = { migrationAt: number; sendNowExpiresAt: number; heldExpiresAt: number; sendNowFrom?: number };

export function checkSchedule(s: Schedule, now: number) {
  const problems: string[] = [];
  if (s.migrationAt - now <= GOVERNOR_QUARANTINE) {
    problems.push(`MIGRATION_AT must be more than ${GOVERNOR_QUARANTINE}s ahead, the pool rejects anything sooner`);
  }
  // From T - 24h on the pool refuses prepare but still takes set_roles. Throw 41 keeps only a NEW IM out after its last send:
  // one already pending on chain is completed up to its expiry, so the IM instructions bind that last signature to the last send.
  if (s.sendNowExpiresAt > s.migrationAt - GOVERNOR_QUARANTINE) {
    problems.push(`SEND_NOW_EXPIRES_AT ${iso(s.sendNowExpiresAt)} is after MIGRATION_AT - ${GOVERNOR_QUARANTINE} = ${iso(s.migrationAt - GOVERNOR_QUARANTINE)}: `
      + 'a late IM would replace the interest manager and lose prepare');
  }
  if (lastSend(s.sendNowExpiresAt) <= now) {
    problems.push(`SEND_NOW_EXPIRES_AT - ${V1_NEW_QUERY_CUTOFF} = ${iso(lastSend(s.sendNowExpiresAt))} is not ahead of now ${iso(now)}: the multisig already refuses these files`);
  }
  if (lastSend(s.heldExpiresAt) <= s.migrationAt + GOV_NOT_BEFORE) {
    problems.push(`HELD_EXPIRES_AT - ${V1_NEW_QUERY_CUTOFF} = ${iso(lastSend(s.heldExpiresAt))} must be later than MIGRATION_AT + ${GOV_NOT_BEFORE} `
      + `= ${iso(s.migrationAt + GOV_NOT_BEFORE)}, the earliest send of GOV: GOV and Rollback would have no send window`);
  }
  if (s.sendNowFrom !== undefined && s.sendNowFrom >= lastSend(s.sendNowExpiresAt)) {
    problems.push(`SEND_NOW_FROM ${iso(s.sendNowFrom)} must be before the last send of IM and S, ${iso(lastSend(s.sendNowExpiresAt))}`);
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));
}

// A query id the old multisig already holds, executed or pending, is refused (exit 35 or 36), so such a file can never execute.
export function assertFreshQueryIds(files: BuiltFile[], pendingQueries: Cell | null) {
  const taken = new Set(pendingQueryIds(pendingQueries));
  const clashes = files.filter((f) => f.kind === 'multisig-v1-order' && taken.has(orderQueryId(f.cell)));
  if (clashes.length > 0) {
    throw new Error(`${clashes.map((f) => `${f.file} (query id ${orderQueryId(f.cell)})`).join(', ')} already in pending_queries of the old multisig: `
      + 'raise NONCE_BASE by 100 and build again');
  }
}

// What the old multisig must hold before its first order: every transfer of every v1 file plus the reserve.
export function multisigFunding(files: BuiltFile[], balance: bigint) {
  const sends = files.filter((f) => f.kind === 'multisig-v1-order')
    .flatMap((f) => decodeV1Order(f.cell).messages)
    .reduce((sum, m) => sum + m.value, 0n);
  const required = sends + MULTISIG_BALANCE_RESERVE;
  return { balance, sends, required, topUp: required > balance ? required - balance : 0n };
}

export type ExpectedGovernor = { threshold: number; signers: Address[] };
export type NewGovernor = {
  codeHash: string; threshold: number; signersNum: number; signers: Address[]; expectedIndexOf: number[];
  allowArbitraryOrderSeqno: boolean; balance: bigint;
};

// GOV and S1..S4 hand the pool and the old controllers to this address for good, so it has to be the agreed multisig v2 and nothing else.
export function describeNewGovernor(account: AccountSnapshot | undefined, expected: ExpectedGovernor): NewGovernor {
  if (!account) throw new Error('NEW_GOVERNOR is not deployed in this snapshot');
  const codeHash = Cell.fromBase64(account.code).hash().toString('hex');
  if (codeHash !== MULTISIG_V2_CODE_HASH) throw new Error(`NEW_GOVERNOR code is ${codeHash}, not the official multisig v2 ${MULTISIG_V2_CODE_HASH}`);
  const expectedRaw = expected.signers.map((a) => a.toRawString());
  if (expectedRaw.length !== EXPECTED_V2_SIGNERS_NUM || new Set(expectedRaw).size !== expectedRaw.length) {
    throw new Error(`EXPECTED_V2_SIGNERS must list ${EXPECTED_V2_SIGNERS_NUM} distinct addresses, it lists ${expectedRaw.length} with ${new Set(expectedRaw).size} distinct`);
  }
  const state = parseMultisigV2Data(Cell.fromBase64(account.data));
  const problems: string[] = [];
  if (state.threshold !== expected.threshold) problems.push(`threshold is ${state.threshold}, expected ${expected.threshold}`);
  if (state.signersNum !== EXPECTED_V2_SIGNERS_NUM) problems.push(`signers_num is ${state.signersNum}, expected ${EXPECTED_V2_SIGNERS_NUM}`);
  const indexes = [...state.signers.keys()];
  if (indexes.length !== state.signersNum || indexes.some((k, i) => k !== i)) {
    problems.push(`the signers dictionary holds indexes ${indexes.join(', ')}, signers_num says ${state.signersNum}`);
  }
  const signers = [...state.signers.values()];
  const expectedIndexOf = signers.map((a) => expectedRaw.indexOf(a.toRawString()));
  signers.forEach((a, i) => {
    if (expectedIndexOf[i] < 0) problems.push(`signer ${i} ${a} is not in EXPECTED_V2_SIGNERS`);
  });
  expected.signers.forEach((a, j) => {
    if (!expectedIndexOf.includes(j)) problems.push(`EXPECTED_V2_SIGNERS[${j}] ${a} is not a signer`);
  });
  if (state.proposers.size > 0) problems.push(`it has ${state.proposers.size} proposers, expected none`);
  const balance = BigInt(account.balance);
  if (balance < MIN_V2_BALANCE) {
    problems.push(`it holds ${fromNano(balance)} TON, SUDO needs at least ${fromNano(MIN_V2_BALANCE)}: send it ${fromNano(MIN_V2_BALANCE - balance)} TON more and build again`);
  }
  if (problems.length > 0) throw new Error(`NEW_GOVERNOR is not the agreed multisig v2:\n${problems.map((x) => `  - ${x}`).join('\n')}`);
  return {
    codeHash, threshold: state.threshold, signersNum: state.signersNum, signers, expectedIndexOf,
    allowArbitraryOrderSeqno: state.allowArbitraryOrderSeqno, balance,
  };
}

// A mistyped address that is still valid passes the CRC of Address.parse; the key held in KMS is what pins the wallet.
export function checkRoleKey(name: string, address: Address, publicKeyHex: string) {
  if (!/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) throw new Error(`${name}_PUBKEY must be the 64 hex characters of an Ed25519 public key`);
  const derived = walletV4(Buffer.from(publicKeyHex, 'hex')).address;
  if (!derived.equals(address)) throw new Error(`${name} is ${address}, but the wallet v4R2 of ${name}_PUBKEY is ${derived}`);
}

export function migrationLabels(p: MigrationParams): Labels {
  const labels: Labels = new Map();
  const put = (a: Address, name: string) => labels.set(a.toRawString(), labels.has(a.toRawString()) ? `${labels.get(a.toRawString())}, ${name}` : name);
  put(p.pool, 'pool');
  put(p.oldMultisig, 'OLD multisig v1');
  put(p.newGovernor, 'NEW multisig v2');
  put(p.newHalter, 'new halter');
  put(p.newApprover, 'new approver');
  put(p.newInterestManager, 'new interest manager');
  put(p.previousRoles.halter, 'halter before the switch');
  put(p.previousRoles.approver, 'approver before the switch');
  for (const c of p.controllers) put(c.address, `old controller id ${c.controllerId} of validator ${c.validator.toString().slice(0, 10)}`);
  return labels;
}

export function describeFile(f: BuiltFile, p: MigrationParams): string[] {
  const labels = migrationLabels(p);
  const decoded = f.kind === 'multisig-v1-order' ? decodeV1Order(f.cell, { walletId: p.walletId }) : decodeV2Actions(f.cell);
  if (decoded.problems.length > 0) throw new Error(`${f.file} does not pass its own decoder:\n${decoded.problems.join('\n')}`);
  const lines = [f.file, `  ${f.title}`, `  ${f.when}`, ...render(decoded, labels).slice(1)];
  if (f.kind === 'multisig-v2-actions' && decoded.kind === 'multisig-v2-actions') {
    const action = decoded.actions[0];
    if (action.type === 'send_message') {
      const message = Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Cell(), f.cell).get(0)!.refs[0];
      lines.push(
        '  to type into multisig.ton.org:',
        `    Destination Address  ${action.message.to.toString()}`,
        `    GRAM Amount          ${fromNano(action.message.value)}`,
        `    Order BOC            ${loadMessageRelaxed(message.beginParse()).body.toBoc().toString('base64')}`,
      );
    }
  }
  return lines;
}

export type ManifestExtra = { multisigBalance?: bigint; governor?: NewGovernor; roleKeys?: Record<string, string> };

export function manifestName(p: MigrationParams) {
  return p.draft ? 'DRAFT-manifest.json' : 'manifest.json';
}

export function writeMigrationFiles(outDir: string, files: BuiltFile[], p: MigrationParams, extra: ManifestExtra = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(outDir, f.file), f.cell.toBoc());
  const g = extra.governor;
  const manifest = {
    dryRun: !!p.draft,
    pool: p.pool.toString(),
    oldMultisig: p.oldMultisig.toString(),
    walletId: p.walletId,
    newGovernor: p.newGovernor.toString(),
    governorChecked: !!g,
    ...(g ? {
      newGovernorState: {
        codeHash: g.codeHash,
        threshold: g.threshold,
        signersNum: g.signersNum,
        signers: g.signers.map((a) => a.toString()),
        proposers: [],
        allowArbitraryOrderSeqno: g.allowArbitraryOrderSeqno,
        balance: fromNano(g.balance),
      },
    } : {}),
    newHalter: p.newHalter.toString(),
    newApprover: p.newApprover.toString(),
    newInterestManager: p.newInterestManager.toString(),
    ...(extra.roleKeys ? { roleKeys: extra.roleKeys } : {}),
    migrationAt: p.migrationAt,
    ...(p.sendNowFrom === undefined ? {} : { sendNowFrom: p.sendNowFrom }),
    sendNowExpiresAt: p.sendNowExpiresAt,
    heldExpiresAt: p.heldExpiresAt,
    previousRoles: {
      governor: p.previousRoles.governor.toString(),
      halter: p.previousRoles.halter.toString(),
      approver: p.previousRoles.approver.toString(),
    },
    controllers: p.controllers.map((c) => ({
      address: c.address.toString(), validator: c.validator.toString(), controllerId: c.controllerId,
    })),
    ...(extra.multisigBalance === undefined ? {} : {
      funding: Object.fromEntries(Object.entries(multisigFunding(files, extra.multisigBalance)).map(([k, v]) => [k, fromNano(v)])),
    }),
    labels: Object.fromEntries(migrationLabels(p)),
    files: files.map((f) => {
      const v1 = f.kind === 'multisig-v1-order' ? decodeV1Order(f.cell) : undefined;
      return {
        file: f.file,
        kind: f.kind,
        title: f.title,
        when: f.when,
        hash: f.cell.hash().toString('hex'),
        ...(v1 ? {
          hashToSign: querySigningHash(p.walletId, f.cell).toString('hex'),
          queryId: v1.queryId.toString(),
          expireAt: iso(v1.expireAt),
          lastSend: iso(lastSend(v1.expireAt)),
        } : {}),
        ...(f.validator ? {
          validator: f.validator.toString(),
          controllers: f.controllers!.map((c) => ({ address: c.address.toString(), controllerId: c.controllerId })),
        } : {}),
      };
    }),
  };
  fs.writeFileSync(path.join(outDir, manifestName(p)), `${JSON.stringify(manifest, null, 2)}\n`);
}

type Env = Record<string, string | undefined>;

function requiredAddress(env: Env, name: string): Address {
  const v = env[name];
  if (!v) throw new Error(`Set ${name}`);
  return Address.parse(v);
}

// Without Z or an offset Date.parse reads the machine's own zone, and the same env would give another T elsewhere.
const TIME = /^(\d+|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2}))$/;

export function parseTime(name: string, value: string): number {
  const t = /^\d+$/.test(value) ? Number(value) : Date.parse(value) / 1000;
  if (!TIME.test(value) || !Number.isInteger(t)) {
    throw new Error(`${name} must be unix time or ISO 8601 with seconds and Z or an offset, such as 2026-12-07T09:00:00+01:00: got ${value}`);
  }
  // Date.parse rolls a day like 31 November into the next month and accepts 24:00, so the wall-clock fields must survive a round trip.
  const offset = value.match(/([+-])(\d{2}):(\d{2})$/);
  const shift = offset ? (offset[1] === '+' ? 1 : -1) * (Number(offset[2]) * 60 + Number(offset[3])) * 60 : 0;
  if (!/^\d+$/.test(value) && new Date((t + shift) * 1000).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new Error(`${name} names a time that does not exist: ${value}`);
  }
  return t;
}

function requiredTime(env: Env, name: string): number {
  const v = env[name];
  if (!v) throw new Error(`Set ${name} (unix time or ISO 8601 with Z or an offset)`);
  return parseTime(name, v);
}

function readExpectedSigners(file: string | undefined): Address[] {
  if (!file) throw new Error(`Set EXPECTED_V2_SIGNERS to a JSON file with the ${EXPECTED_V2_SIGNERS_NUM} signer addresses of the new multisig`);
  const list = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) throw new Error(`EXPECTED_V2_SIGNERS ${file} is not a JSON array of addresses`);
  return list.map((x) => Address.parse(x));
}

export async function run(env: Env = process.env, now = Math.floor(Date.now() / 1000), log: (line: string) => void = console.log) {
  const unchecked = env.NEW_GOVERNOR_UNCHECKED === '1';
  if (unchecked && !env.OUT_DIR) {
    throw new Error('NEW_GOVERNOR_UNCHECKED=1 writes DRAFT files: set OUT_DIR explicitly, away from where the real orders go');
  }
  const schedule: Schedule = {
    migrationAt: requiredTime(env, 'MIGRATION_AT'),
    sendNowFrom: requiredTime(env, 'SEND_NOW_FROM'),
    sendNowExpiresAt: requiredTime(env, 'SEND_NOW_EXPIRES_AT'),
    heldExpiresAt: requiredTime(env, 'HELD_EXPIRES_AT'),
  };
  checkSchedule(schedule, now);
  const newGovernor = requiredAddress(env, 'NEW_GOVERNOR');
  const roles = {
    NEW_HALTER: requiredAddress(env, 'NEW_HALTER'),
    NEW_APPROVER: requiredAddress(env, 'NEW_APPROVER'),
    NEW_INTEREST_MANAGER: requiredAddress(env, 'NEW_INTEREST_MANAGER'),
  };
  const roleKeys: Record<string, string> = {};
  for (const [name, address] of Object.entries(roles)) {
    const key = env[`${name}_PUBKEY`];
    if (!key) {
      if (!unchecked) throw new Error(`Set ${name}_PUBKEY: the address is taken only together with the KMS public key it derives from`);
      continue;
    }
    checkRoleKey(name, address, key);
    roleKeys[name] = key.toLowerCase();
  }
  const expected: ExpectedGovernor | undefined = unchecked ? undefined : {
    threshold: EXPECTED_V2_THRESHOLD,
    signers: readExpectedSigners(env.EXPECTED_V2_SIGNERS),
  };
  const controllerValue = env.CONTROLLER_VALUE ? toNano(env.CONTROLLER_VALUE) : CONTROLLER_MESSAGE_VALUE;

  const snapshot = await loadOrTakeSnapshot(env.SNAPSHOT, POOL, [OLD_MULTISIG, newGovernor]);
  if (!unchecked && now - snapshot.takenAt > MAX_SNAPSHOT_AGE) {
    throw new Error(`SNAPSHOT ${env.SNAPSHOT} was taken at ${iso(snapshot.takenAt)}, ${now - snapshot.takenAt}s ago, more than ${MAX_SNAPSHOT_AGE}s: `
      + 'a real build reads the chain as it is now, so drop SNAPSHOT or point it at a file that does not exist yet');
  }
  const load = snapshotLoader(snapshot);
  const pool = parsePoolData(Cell.fromBase64((await load(POOL))!.data));
  const multisigAccount = (await load(OLD_MULTISIG))!;
  const multisigCodeHash = Cell.fromBase64(multisigAccount.code).hash().toString('hex');
  if (multisigCodeHash !== MULTISIG_V1_CODE_HASH) throw new Error(`Old multisig code is ${multisigCodeHash}, expected ${MULTISIG_V1_CODE_HASH}`);
  const multisig = parseMultisigV1Data(Cell.fromBase64(multisigAccount.data));
  if (!pool.roles.governor.equals(OLD_MULTISIG) || !pool.roles.sudoer?.equals(OLD_MULTISIG)) {
    throw new Error(`The old multisig must be governor and sudoer of the pool, they are ${pool.roles.governor} and ${pool.roles.sudoer}`);
  }
  const controllers = await discoverControllers(POOL, pool, load);
  const expectedControllers = Number(env.EXPECTED_CONTROLLERS ?? EXPECTED_CONTROLLERS);
  if (controllers.length !== expectedControllers) throw new Error(`Found ${controllers.length} controllers, expected ${expectedControllers}`);

  // A dry run on made-up addresses says so itself, in every file name; real orders never skip this check.
  const governor = expected ? describeNewGovernor(await load(newGovernor), expected) : undefined;
  const params: MigrationParams = {
    pool: POOL,
    oldMultisig: OLD_MULTISIG,
    walletId: multisig.walletId,
    newGovernor,
    newHalter: roles.NEW_HALTER,
    newApprover: roles.NEW_APPROVER,
    newInterestManager: roles.NEW_INTEREST_MANAGER,
    ...schedule,
    nonceBase: Number(env.NONCE_BASE ?? 1),
    previousRoles: { governor: pool.roles.governor, halter: pool.roles.halter, approver: pool.roles.approver },
    controllers,
    restoreRolesCode: await compileRestoreRoles(),
    controllerValue,
    draft: unchecked,
  };
  const files = buildMigrationFiles(params);
  assertFreshQueryIds(files, multisig.pendingQueries);
  const funding = multisigFunding(files, BigInt(multisigAccount.balance));
  const outDir = path.resolve(env.OUT_DIR ?? 'orders');
  writeMigrationFiles(outDir, files, params, { multisigBalance: funding.balance, governor, roleKeys });

  const at = (t: number) => `${iso(t)} = ${cet(t)}`;
  log(`State of ${iso(snapshot.takenAt)}; old multisig is ${multisig.k} of ${multisig.n}, wallet_id ${multisig.walletId}`);
  if (governor) {
    log(`New governor is the official multisig v2 (code ${governor.codeHash}): ${governor.threshold} of ${governor.signersNum} signers, no proposers`);
    governor.signers.forEach((a, i) => log(`  signer ${i}  ${a}  = EXPECTED_V2_SIGNERS[${governor.expectedIndexOf[i]}]`));
    log(`  allow_arbitrary_order_seqno ${governor.allowArbitraryOrderSeqno}, balance ${fromNano(governor.balance)} TON`);
  } else {
    log('NEW GOVERNOR WAS NOT CHECKED (NEW_GOVERNOR_UNCHECKED=1): these DRAFT files are for a dry run only');
  }
  for (const name of Object.keys(roles)) {
    log(roleKeys[name] ? `${name} is the wallet v4R2 of ${name}_PUBKEY ${roleKeys[name]}` : `${name} WAS NOT CHECKED against a KMS public key`);
  }
  log(`Old multisig holds ${fromNano(funding.balance)} TON, its orders send ${fromNano(funding.sends)} TON, with the reserve it needs ${fromNano(funding.required)} TON`);
  if (funding.topUp > 0n) {
    log(`TOP UP THE OLD MULTISIG BY ${fromNano(funding.topUp)} TON BEFORE THE FIRST ORDER: an order it cannot pay for is marked executed and sends nothing`);
  }
  log(`Switch time T:                           ${iso(params.migrationAt)} = ${params.migrationAt} = ${cet(params.migrationAt)}`);
  log(`IM must execute strictly before T-86400: ${at(params.migrationAt - GOVERNOR_QUARANTINE)} (the pool wants more than 24h before T)`);
  log(`IM, S1..S4 expire:                       ${iso(params.sendNowExpiresAt)}, last send = expiry - ${V1_NEW_QUERY_CUTOFF} = ${at(lastSend(params.sendNowExpiresAt))}`);
  log('  the multisig refuses a NEW IM after its last send but completes one already pending on chain up to its expiry: '
    + 'the last signature of a pending IM must come by the last send too');
  log(`GOV, Rollback expire:                    ${iso(params.heldExpiresAt)}, last send = expiry - ${V1_NEW_QUERY_CUTOFF} = ${at(lastSend(params.heldExpiresAt))}`);
  log(`The new multisig must hold at least ${fromNano(MIN_V2_BALANCE)} TON before the 5th approval of SUDO`
    + (governor ? ` (it holds ${fromNano(governor.balance)} TON in this snapshot)` : ' (not checked)'));
  for (const f of files) log(`\n${describeFile(f, params).join('\n')}`);
  log(`\n${files.length} files and ${manifestName(params)} written to ${outDir}`);
  return { outDir, manifest: manifestName(params), files: files.map((f) => f.file) };
}

if (require.main === module) {
  run().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
