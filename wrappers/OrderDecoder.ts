import {
  Address, Cell, Dictionary, Slice, beginCell, contractAddress, fromNano,
  loadCommonMessageInfoRelaxed, loadMessage, loadStateInit, toNano,
} from '@ton/core';
import { Op } from '../PoolConstants';
import {
  MultisigV2Op, V1_COMPLETABLE_CELLS, V1_ORDER_LIMIT, measureOrder, parseRestoreRolesAfterUpgrade, RESTORE_ROLES_CODE_HASH,
} from './GovernanceMigration';
import { PoolRoles } from './MainnetSnapshot';
import { V1_NEW_QUERY_CUTOFF, parseExternalBody, querySigningHash } from './MultisigV1';

export const MULTISIG_V2_CODE_HASH = 'd3d14da9a627f0ec3533341829762af92b9540b21bf03665fac09c2b46eabbac';
export const MULTISIG_V2_ORDER_CODE_HASH = '6305a8061c856c2ccf05dcb0df5815c71475870567cab5f049e340bcf59251f3';
const V2_UI_SEND_MODE = 1;

export type DecodedBody = { op: string; fields: [string, string][]; hash: string; problems: string[]; inner?: DecodedMessage };
export type DecodedMessage = { mode: number; to: Address; value: bigint; bounce: boolean; body: DecodedBody; problems: string[] };
export type DecodedV1Order = {
  kind: 'multisig-v1-order'; queryId: bigint; expireAt: number; nonce: number; size: { cells: number; bits: number };
  orderHash: string; signedHash?: string; messages: DecodedMessage[]; problems: string[];
};
export type DecodedV1Signed = {
  kind: 'multisig-v1-signed'; rootOwnerId: number; listedOwnerIds: number[]; walletId: number; order: DecodedV1Order; problems: string[];
};
export type DecodedV2Action =
  | { type: 'send_message'; message: DecodedMessage }
  | { type: 'update_multisig_params'; threshold: number; signers: Address[]; proposers: Address[] }
  | { type: 'unknown'; op: number };
export type DecodedV2Actions = { kind: 'multisig-v2-actions'; actionsHash: string; actions: DecodedV2Action[]; problems: string[] };
export type DecodedV2Order = {
  kind: 'multisig-v2-order'; multisig: Address; orderSeqno: bigint; threshold: number; executed: boolean; signers: Address[];
  signersHash: string; approvedBy: number[]; expireAt: number; address: Address; actions: DecodedV2Actions; problems: string[];
};
export type DecodedUnknown = { kind: 'unknown'; hash: string; problems: string[] };
export type Decoded = DecodedV1Order | DecodedV1Signed | DecodedV2Actions | DecodedV2Order | DecodedUnknown;

const iso = (unix: number) => new Date(unix * 1000).toISOString().replace('.000Z', 'Z');
const hex = (c: Cell) => c.hash().toString('hex');
const role = (s: Slice): string => (s.loadBit() ? s.loadAddress().toString() : '(unchanged)');

type BodyReader = (s: Slice, out: DecodedBody) => void;

const BODY_READERS = new Map<number, [string, BodyReader]>([
  [Op.governor.prepare_governance_migration, ['prepare_governance_migration', (s, out) => {
    const at = s.loadUint(48);
    out.fields.push(['governor_update_after', `${at} = ${iso(at)}`]);
  }]],
  [Op.governor.set_roles, ['set_roles', (s, out) => {
    for (const name of ['governor', 'interest_manager', 'halter', 'approver']) out.fields.push([name, role(s)]);
  }]],
  [Op.governor.set_sudoer, ['set_sudoer', (s, out) => {
    const sudoer = s.loadMaybeAddress();
    out.fields.push(['sudoer', sudoer ? sudoer.toString() : '(none: sudo revoked)']);
  }]],
  [Op.governor.unhalt, ['unhalt', () => {}]],
  [Op.halter.halt, ['halt', () => {}]],
  [Op.controller.approve, ['approve', () => {}]],
  [Op.controller.disapprove, ['disapprove', () => {}]],
  [Op.governor.set_deposit_settings, ['set_deposit_settings', (s, out) => {
    out.fields.push(['optimistic_deposit_withdrawals', String(s.loadBit())], ['deposits_open', String(s.loadBit())]);
  }]],
  [Op.governor.set_governance_fee, ['set_governance_fee', (s, out) => {
    out.fields.push(['governance_fee', `${s.loadUint(24)} / 2^24`]);
  }]],
  [Op.sudo.send_message, ['sudo_send_message', (s, out) => {
    const mode = s.loadUint(8);
    out.inner = decodeMessage(s.loadRef(), mode);
    out.problems.push(...out.inner.problems.map((p) => `inner message: ${p}`));
  }]],
  [Op.sudo.upgrade, ['sudo_upgrade', (s, out) => {
    const data = s.loadMaybeRef();
    const code = s.loadMaybeRef();
    const afterUpgrade = s.loadMaybeRef();
    out.fields.push(['new data', data ? hex(data) : '(none)'], ['new code', code ? hex(code) : '(none)']);
    if (data) out.problems.push(`sudo_upgrade replaces the contract data with ${hex(data)}`);
    if (code) out.problems.push(`sudo_upgrade replaces the contract code with ${hex(code)}`);
    if (!afterUpgrade) {
      out.fields.push(['after_upgrade', '(none)']);
      return;
    }
    const roles = parseRestoreRolesAfterUpgrade(afterUpgrade);
    if (!roles) {
      out.fields.push(['after_upgrade', `UNKNOWN code ${hex(afterUpgrade)}`]);
      out.problems.push(`sudo_upgrade runs UNKNOWN after_upgrade code ${hex(afterUpgrade)}`);
      return;
    }
    out.fields.push(
      ['after_upgrade', `restore_roles ${RESTORE_ROLES_CODE_HASH}`],
      ['governor', roles.governor.toString()],
      ['halter', roles.halter.toString()],
      ['approver', roles.approver.toString()],
    );
  }]],
]);

export function decodeBody(body: Cell): DecodedBody {
  const out: DecodedBody = { op: '', fields: [], hash: hex(body), problems: [] };
  if (body.bits.length === 0 && body.refs.length === 0) {
    out.op = 'plain transfer, empty body';
    return out;
  }
  const s = body.beginParse();
  if (s.remainingBits < 32) {
    out.op = 'UNKNOWN';
    out.problems.push(`UNKNOWN body of ${s.remainingBits} bits`);
    return out;
  }
  const op = s.loadUint(32);
  if (op === 0) {
    out.op = 'plain transfer with a comment';
    try {
      out.fields.push(['comment', JSON.stringify(s.loadStringTail())]);
    } catch (e) {
      out.problems.push(`comment does not parse: ${(e as Error).message}`);
    }
    return out;
  }
  const known = BODY_READERS.get(op);
  if (!known) {
    out.op = `UNKNOWN 0x${op.toString(16).padStart(8, '0')}`;
    out.problems.push(`UNKNOWN operation 0x${op.toString(16).padStart(8, '0')}, body ${out.hash}`);
    return out;
  }
  const [name, read] = known;
  out.op = name;
  try {
    s.loadUintBig(64);
    read(s, out);
    if (s.remainingBits !== 0 || s.remainingRefs !== 0) {
      out.problems.push(`${name}: ${s.remainingBits} bits and ${s.remainingRefs} refs left after the known fields`);
    }
  } catch (e) {
    out.problems.push(`${name} does not parse: ${(e as Error).message}`);
  }
  return out;
}

export function decodeMessage(message: Cell, mode: number, expectedMode?: number): DecodedMessage {
  const problems: string[] = [];
  if (expectedMode !== undefined && mode !== expectedMode) problems.push(`send mode ${mode}, expected ${expectedMode}`);
  const s = message.beginParse();
  const info = loadCommonMessageInfoRelaxed(s);
  if (info.type !== 'internal') throw new Error(`message is ${info.type}, not internal`);
  if (info.value.other && info.value.other.size > 0) problems.push('message carries extra currencies');
  if (s.loadBit()) {
    problems.push('message carries a state init');
    if (s.loadBit()) s.loadRef();
    else loadStateInit(s);
  }
  let bodyCell: Cell;
  if (s.loadBit()) {
    bodyCell = s.loadRef();
    if (s.remainingBits !== 0 || s.remainingRefs !== 0) problems.push('message has data after its body ref');
  } else {
    bodyCell = s.asCell();
    problems.push('body is inlined, multisig-dapp reads it from a ref and cannot display this one');
  }
  const body = decodeBody(bodyCell);
  return { mode, to: info.dest, value: info.value.coins, bounce: info.bounce, body, problems: [...problems, ...body.problems] };
}

// Written out here, not imported from the builder: a decoder that shares the builder's constant agrees with its mistakes.
const V1_EXPECTED_SEND_MODE = 3;
// A masterchain controller pays for set_sudoer out of the value attached: under this it runs out of gas and the order is spent for nothing.
const V1_MIN_CONTROLLER_VALUE = toNano('0.2');

export function decodeV1Order(order: Cell, opts: { walletId?: number } = {}): DecodedV1Order {
  const problems: string[] = [];
  const s = order.beginParse();
  const queryId = s.loadUintBig(64);
  const size = measureOrder(order);
  if (size.cells > V1_ORDER_LIMIT.cells || size.bits > V1_ORDER_LIMIT.bits) {
    problems.push(`order is ${size.cells} cells / ${size.bits} bits, over the multisig limit ${V1_ORDER_LIMIT.cells} / ${V1_ORDER_LIMIT.bits}`);
  }
  if (s.remainingRefs === 0 || s.remainingBits !== 8 * s.remainingRefs) {
    problems.push(`order layout is ${s.remainingBits} bits and ${s.remainingRefs} refs, the multisig wants one mode byte per message`);
  }
  const messages: DecodedMessage[] = [];
  while (s.remainingRefs > 0 && s.remainingBits >= 8) {
    const mode = s.loadUint(8);
    const index = messages.length + 1;
    try {
      const m = decodeMessage(s.loadRef(), mode, V1_EXPECTED_SEND_MODE);
      messages.push(m);
      problems.push(...m.problems.map((p) => `message ${index}: ${p}`));
      if (m.body.op === 'set_sudoer' && m.to.workChain === -1 && m.value < V1_MIN_CONTROLLER_VALUE) {
        problems.push(`message ${index}: ${fromNano(m.value)} TON to a masterchain controller, under ${fromNano(V1_MIN_CONTROLLER_VALUE)}: it runs out of gas and keeps its sudoer`);
      }
    } catch (e) {
      problems.push(`message ${index} does not parse: ${(e as Error).message}`);
    }
  }
  return {
    kind: 'multisig-v1-order',
    queryId,
    expireAt: Number(queryId >> 32n),
    nonce: Number(queryId & 0xffffffffn),
    size,
    orderHash: hex(order),
    signedHash: opts.walletId === undefined ? undefined : querySigningHash(opts.walletId, order).toString('hex'),
    messages,
    problems,
  };
}

function looksLikeV1Order(c: Cell): boolean {
  return c.refs.length >= 1 && c.bits.length === 64 + 8 * c.refs.length;
}

export function decodeV2Actions(actions: Cell): DecodedV2Actions {
  const problems: string[] = [];
  const decoded: DecodedV2Action[] = [];
  const dict = Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Cell(), actions);
  for (const [index, action] of dict) {
    const s = action.beginParse();
    const op = s.loadUint(32);
    if (op === MultisigV2Op.actions.send_message) {
      const mode = s.loadUint(8);
      const message = decodeMessage(s.loadRef(), mode, V2_UI_SEND_MODE);
      // multisig.ton.org inlines a short body; only the v1 dapp needs it in a ref.
      message.problems = message.problems.filter((p) => !p.startsWith('body is inlined'));
      decoded.push({ type: 'send_message', message });
      problems.push(...message.problems.map((p) => `action ${index}: ${p}`));
      if (s.remainingBits !== 0 || s.remainingRefs !== 0) problems.push(`action ${index}: data after the message`);
    } else if (op === MultisigV2Op.actions.update_multisig_params) {
      const threshold = s.loadUint(8);
      const signers = Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Address(), s.loadRef()).values();
      const proposers = s.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.Address()).values();
      decoded.push({ type: 'update_multisig_params', threshold, signers, proposers });
      problems.push(`action ${index} CHANGES THE MULTISIG SIGNERS: threshold ${threshold} of ${signers.length}, ${proposers.length} proposers`);
    } else {
      decoded.push({ type: 'unknown', op });
      problems.push(`action ${index}: UNKNOWN action 0x${op.toString(16).padStart(8, '0')}`);
    }
  }
  if (decoded.length === 0) problems.push('order has no actions');
  return { kind: 'multisig-v2-actions', actionsHash: hex(actions), actions: decoded, problems };
}

export function multisigV2OrderAddress(multisig: Address, orderSeqno: bigint): Address {
  const code = beginCell().storeUint(2, 8).storeBuffer(Buffer.from(MULTISIG_V2_ORDER_CODE_HASH, 'hex')).endCell({ exotic: true });
  const data = beginCell().storeAddress(multisig).storeUint(orderSeqno, 256).endCell();
  return contractAddress(0, { code, data });
}

const V2_ORDER_DATA_BITS = 267 + 256 + 8 + 1 + 256 + 8 + 48;

export function decodeV2OrderData(data: Cell): DecodedV2Order {
  const s = data.beginParse();
  const multisig = s.loadAddress();
  const orderSeqno = s.loadUintBig(256);
  const threshold = s.loadUint(8);
  const executed = s.loadBit();
  const signersCell = s.loadRef();
  const signers = Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Address(), signersCell).values();
  const mask = s.loadUintBig(256);
  const approvalsNum = s.loadUint(8);
  const expireAt = s.loadUint(48);
  const actions = decodeV2Actions(s.loadRef());
  s.endParse();
  const approvedBy = signers.map((_, i) => i).filter((i) => (mask >> BigInt(i)) & 1n);
  const problems = [...actions.problems];
  if (approvedBy.length !== approvalsNum) problems.push(`approvals mask lists ${approvedBy.length} signers, the counter says ${approvalsNum}`);
  return {
    kind: 'multisig-v2-order', multisig, orderSeqno, threshold, executed, signers, signersHash: hex(signersCell), approvedBy, expireAt,
    address: multisigV2OrderAddress(multisig, orderSeqno), actions, problems,
  };
}

export type MultisigV2State = {
  nextOrderSeqno: bigint; threshold: number; signers: Map<number, Address>; signersHash: string; signersNum: number;
  proposers: Map<number, Address>; allowArbitraryOrderSeqno: boolean;
};

const toMap = (d: Dictionary<number, Address>) => new Map(d.keys().sort((a, b) => a - b).map((k) => [k, d.get(k)!]));

// Layout of load_data in multisig.func of multisig-contract-v2.
export function parseMultisigV2Data(data: Cell): MultisigV2State {
  const s = data.beginParse();
  const nextOrderSeqno = s.loadUintBig(256);
  const threshold = s.loadUint(8);
  const signersCell = s.loadRef();
  const signers = toMap(Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Address(), signersCell));
  const signersNum = s.loadUint(8);
  const proposers = toMap(s.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.Address()));
  const allowArbitraryOrderSeqno = s.loadBit();
  s.endParse();
  return { nextOrderSeqno, threshold, signers, signersHash: hex(signersCell), signersNum, proposers, allowArbitraryOrderSeqno };
}

// "Executed: Yes" of the UI is only the sent_for_execution bit, so a spent order looks the same whatever the pool did with it.
export function liveV2OrderFindings(order: DecodedV2Order, multisig: MultisigV2State, now: number): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (order.executed) problems.push('executed = yes: the order is spent, no approval can make it act again');
  if (order.expireAt <= now) problems.push(`the order expired at ${iso(order.expireAt)}, now is ${iso(now)}`);
  if (order.signersHash !== multisig.signersHash) {
    problems.push(`the order carries signers ${order.signersHash}, the multisig now has ${multisig.signersHash}: the multisig refuses to execute it`);
  }
  if (!order.executed && order.approvedBy.length === order.threshold - 1) {
    warnings.push(`${order.approvedBy.length} of ${order.threshold} approvals: the NEXT approval executes the order at once`);
  }
  return { problems, warnings };
}

export type PoolStage = 'before-gov' | 'after-gov' | 'after-sudo';
export const POOL_STAGES: PoolStage[] = ['before-gov', 'after-gov', 'after-sudo'];
export type PoolPlan = { migrationAt: number; oldMultisig: Address; newGovernor: Address; newHalter: Address; newApprover: Address };

export function poolStageProblems(stage: PoolStage, roles: PoolRoles, plan: PoolPlan, now: number): string[] {
  const problems: string[] = [];
  if (stage === 'before-gov') {
    if (roles.governorUpdateAfter !== plan.migrationAt) {
      problems.push(`governor_update_after is ${roles.governorUpdateAfter}, the plan's T is ${plan.migrationAt}: GOV would be refused and burned`);
    }
    if (now <= plan.migrationAt) problems.push(`now ${iso(now)} is not after T ${iso(plan.migrationAt)}: the pool refuses GOV until T has passed`);
  }
  if (stage === 'after-gov' || stage === 'after-sudo') {
    for (const [name, actual, expected] of [
      ['governor', roles.governor, plan.newGovernor],
      ['halter', roles.halter, plan.newHalter],
      ['approver', roles.approver, plan.newApprover],
    ] as const) {
      if (!actual.equals(expected)) problems.push(`${name} is ${actual}, the plan names ${expected}`);
    }
  }
  if (stage === 'after-gov' && !roles.sudoer?.equals(plan.oldMultisig)) {
    problems.push(`sudoer is ${roles.sudoer ?? '(none)'}, not the old multisig: Rollback can no longer execute and SUDO has nothing left to revoke`);
  }
  if (stage === 'after-sudo' && roles.sudoer !== null) problems.push(`sudoer is still ${roles.sudoer}, SUDO has not revoked it`);
  return problems;
}

export function decodeBoc(root: Cell, opts: { walletId?: number } = {}): Decoded {
  const unknown = (why: string): DecodedUnknown => ({
    kind: 'unknown', hash: hex(root),
    problems: [`UNRECOGNISED file (${why}): not an order of multisig v1 or v2, root hash ${hex(root)}`],
  });
  try {
    if (looksLikeV1Order(root)) return decodeV1Order(root, opts);
    if (root.bits.length === V2_ORDER_DATA_BITS && root.refs.length === 2) return decodeV2OrderData(root);
    if (root.bits.length >= 32 && root.beginParse().loadUint(32) === MultisigV2Op.new_order && root.refs.length === 1) {
      return decodeV2Actions(root.refs[0]);
    }
    if (root.bits.length >= 2 && root.beginParse().loadUint(2) === 2 && root.refs.length >= 1) {
      const message = loadMessage(root.beginParse());
      if (message.info.type === 'external-in') return decodeSigned(message.body, opts);
    }
    if (root.bits.length >= 512 + 8 + 1 + 32 + 64) return decodeSigned(root, opts);
    return decodeV2Actions(root);
  } catch (e) {
    return unknown((e as Error).message);
  }
}

function decodeSigned(body: Cell, opts: { walletId?: number }): DecodedV1Signed {
  const parsed = parseExternalBody(body);
  if (!looksLikeV1Order(parsed.order)) throw new Error('signed body does not hold a multisig v1 order');
  const order = decodeV1Order(parsed.order, { walletId: parsed.walletId });
  const problems = [...order.problems];
  if (opts.walletId !== undefined && opts.walletId !== parsed.walletId) {
    problems.push(`signed for wallet_id ${parsed.walletId}, expected ${opts.walletId}`);
  }
  return {
    kind: 'multisig-v1-signed', rootOwnerId: parsed.rootOwnerId, listedOwnerIds: parsed.signatures.map((x) => x.ownerId),
    walletId: parsed.walletId, order, problems,
  };
}

export function problemsOf(decoded: Decoded): string[] {
  return decoded.problems;
}

export type Labels = Map<string, string>;

function renderMessage(m: DecodedMessage, labels: Labels, indent: string): string[] {
  const label = labels.get(m.to.toRawString());
  const lines = [
    `${indent}to           ${m.to.toString()}${label ? `  <- ${label}` : '  <- NOT IN THE ADDRESS BOOK'}`,
    `${indent}value        ${fromNano(m.value)} TON`,
    `${indent}send mode    ${m.mode}`,
    `${indent}bounce       ${m.bounce ? 'yes' : 'no'}`,
    `${indent}operation    ${m.body.op}`,
    ...m.body.fields.map(([k, v]) => {
      let known: string | undefined;
      try { known = labels.get(Address.parse(v).toRawString()); } catch { known = undefined; }
      return `${indent}  ${k.padEnd(24)} ${v}${known ? `  <- ${known}` : ''}`;
    }),
    `${indent}body hash    ${m.body.hash}`,
  ];
  if (m.body.inner) lines.push(`${indent}inner message`, ...renderMessage(m.body.inner, labels, `${indent}  `));
  return lines;
}

function renderV2Actions(a: DecodedV2Actions, labels: Labels): string[] {
  const lines = [`  actions hash   ${a.actionsHash}`];
  a.actions.forEach((action, i) => {
    lines.push(`  action ${i + 1} of ${a.actions.length}: ${action.type}`);
    if (action.type === 'send_message') lines.push(...renderMessage(action.message, labels, '    '));
    if (action.type === 'update_multisig_params') {
      lines.push(`    threshold    ${action.threshold}`, ...action.signers.map((x, n) => `    signer ${n}     ${x.toString()}`));
    }
  });
  return lines;
}

function renderV1Order(o: DecodedV1Order, labels: Labels): string[] {
  return [
    `  order hash     ${o.orderHash}`,
    ...(o.signedHash ? [`  hash to sign   ${o.signedHash}`] : []),
    `  query id       ${o.queryId}`,
    `  expires        ${iso(o.expireAt)} (nonce ${o.nonce}), last send = expiry - ${V1_NEW_QUERY_CUTOFF} = ${iso(o.expireAt - V1_NEW_QUERY_CUTOFF)}`
      + ` for a new query; ${o.size.cells <= V1_COMPLETABLE_CELLS
        ? 'one already pending on chain is still completed up to the expiry'
        : `a copy left pending on chain can NEVER be completed (${o.size.cells} cells, over ${V1_COMPLETABLE_CELLS}): send it only as one message carrying every signature`}`,
    `  size           ${o.size.cells} cells / ${o.size.bits} bits of ${V1_ORDER_LIMIT.cells} / ${V1_ORDER_LIMIT.bits}`,
    ...o.messages.flatMap((m, i) => [`  message ${i + 1} of ${o.messages.length}`, ...renderMessage(m, labels, '    ')]),
  ];
}

export function render(decoded: Decoded, labels: Labels = new Map()): string[] {
  const lines: string[] = [];
  if (decoded.kind === 'multisig-v1-order') lines.push('multisig v1 order', ...renderV1Order(decoded, labels));
  if (decoded.kind === 'multisig-v1-signed') {
    lines.push(
      'multisig v1 signed message',
      `  sender         owner ${decoded.rootOwnerId}`,
      `  signatures     owners ${decoded.listedOwnerIds.join(', ') || '(none)'} from files`,
      `  wallet_id      ${decoded.walletId}`,
      ...renderV1Order(decoded.order, labels),
    );
  }
  if (decoded.kind === 'multisig-v2-actions') lines.push('multisig v2 order actions', ...renderV2Actions(decoded, labels));
  if (decoded.kind === 'multisig-v2-order') {
    lines.push(
      'multisig v2 order',
      `  order address  ${decoded.address.toString()}`,
      `  multisig       ${decoded.multisig.toString()}${labels.has(decoded.multisig.toRawString()) ? `  <- ${labels.get(decoded.multisig.toRawString())}` : '  <- NOT IN THE ADDRESS BOOK'}`,
      `  order seqno    ${decoded.orderSeqno}`,
      `  expires        ${iso(decoded.expireAt)}`,
      `  approvals      ${decoded.approvedBy.length} of ${decoded.threshold} needed, by signers ${decoded.approvedBy.join(', ') || '(none)'}`,
      `  executed       ${decoded.executed ? 'yes' : 'no'}`,
      ...decoded.signers.map((x, i) => `  signer ${i}       ${x.toString()}`),
      ...renderV2Actions(decoded.actions, labels),
    );
  }
  if (decoded.problems.length > 0) lines.push('PROBLEMS, DO NOT SIGN:', ...decoded.problems.map((p) => `  - ${p}`));
  else lines.push('no problems found by the decoder');
  return lines;
}
