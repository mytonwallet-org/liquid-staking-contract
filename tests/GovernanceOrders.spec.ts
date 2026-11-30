import * as fs from 'fs';
import * as path from 'path';
import { Blockchain, createShardAccount } from '@ton/sandbox';
import { Address, Cell, Dictionary, beginCell, internal, storeMessageRelaxed, toNano } from '@ton/core';
import { keyPairFromSeed, sign } from '@ton/crypto';
import { Op } from '../PoolConstants';
import {
  GOVERNOR_QUARANTINE,
  MultisigV2Op,
  POOL_MESSAGE_VALUE,
  RESTORE_ROLES_CODE_HASH,
  buildOrder,
  measureOrder,
  orderMessage,
  parseRestoreRolesAfterUpgrade,
  prepareGovernanceMigrationBody,
  restoreRolesAfterUpgrade,
  setRolesBody,
  setSudoerBody,
  sudoUpgradeBody,
  v2OrderActions,
} from '../wrappers/GovernanceMigration';
import { compileRestoreRoles } from '../wrappers/RollbackRoles';
import {
  MULTISIG_V1_CODE_HASH,
  MultisigV1State,
  SignatureFile,
  assembleExternalBody,
  orderQueryId,
  packMultisigV1Data,
  parseExternalBody,
  pendingQueryIds,
  signOrderToFile,
  verifyExternalBody,
} from '../wrappers/MultisigV1';
import { expectTx } from './expectTx';
import {
  BuiltFile, GOV_NOT_BEFORE, assertFreshQueryIds, checkRoleKey, checkSchedule, describeNewGovernor, lastSend, oneShotNote, parseTime,
} from '../scripts/governanceMigration';
import {
  decodeBoc, decodeV1Order, decodeV2Actions, decodeV2OrderData, liveV2OrderFindings, parseMultisigV2Data, poolStageProblems, problemsOf, render,
} from '../wrappers/OrderDecoder';
import { PoolRoles } from '../wrappers/MainnetSnapshot';
import { walletV4 } from '../wrappers/KmsWallet';

const POOL = Address.parse('EQD2_4d91M4TVbEBVyBF8J1UwpMJc361LKVCz6bBlffMW05o');
const MULTISIG = Address.parse('EQDbsFaxyZERqMVfeS4BI1ElUynogUXM62-AquTbh71CMP2C');
const addr = (n: number, wc = 0) => new Address(wc, Buffer.alloc(32, n));
const EXPIRE = 1797552000;
const T = 1796630400;
const toPool = (body: Cell) => ({ to: POOL, value: POOL_MESSAGE_VALUE, body });

describe('multisig v1 orders of the governance migration', () => {
  let restoreRoles: Cell;
  beforeAll(async () => { restoreRoles = await compileRestoreRoles(); });

  it('restore_roles compiled from contracts/rollback_roles.func is the pinned code', () => {
    expect(restoreRoles.hash().toString('hex')).toBe(RESTORE_ROLES_CODE_HASH);
  });

  it('measures an order the way calc_boc_size does: every cell under it, query id excluded', () => {
    const body = beginCell().storeUint(7, 100).endCell();
    const order = buildOrder([toPool(body)], EXPIRE, 1);
    const message = order.refs[0];
    expect(measureOrder(order)).toEqual({ cells: 3, bits: 8 + message.bits.length + 100 });
    expect(order.bits.length).toBe(64 + 8);
  });

  it('keeps every body in a ref, where the dapp reads it', () => {
    const order = buildOrder([toPool(setSudoerBody(null))], EXPIRE, 1);
    const message = order.refs[0];
    expect(message.refs.length).toBe(1);
    expect(message.refs[0].hash().equals(setSudoerBody(null).hash())).toBe(true);
    expect(message.beginParse().skip(message.bits.length - 1).loadBit()).toBe(true);
  });

  it('writes every message with send mode 3 and flags any other mode when read back', () => {
    const order = buildOrder([toPool(setSudoerBody(null)), toPool(prepareGovernanceMigrationBody(T))], EXPIRE, 1);
    const modes = order.beginParse().skip(64);
    expect([modes.loadUint(8), modes.loadUint(8)]).toEqual([3, 3]);
    expect(decodeV1Order(order).problems).toEqual([]);
    const other = buildOrder([{ ...toPool(setSudoerBody(null)), mode: 1 }], EXPIRE, 1);
    expect(decodeV1Order(other).problems).toEqual(['message 1: send mode 1, expected 3']);
  });

  it('order 1 (prepare + interest manager), order 2 and a controller pair fit, with the measured sizes', () => {
    const order1 = buildOrder([
      toPool(prepareGovernanceMigrationBody(T)),
      toPool(setRolesBody({ interestManager: addr(4) })),
    ], EXPIRE, 1);
    expect(measureOrder(order1)).toEqual({ cells: 5, bits: 1359 });

    const order2 = buildOrder([toPool(setRolesBody({ governor: addr(1), halter: addr(2), approver: addr(3) }))], EXPIRE, 2);
    expect(measureOrder(order2)).toEqual({ cells: 3, bits: 1325 });

    const pair = buildOrder([
      { to: addr(5, -1), value: POOL_MESSAGE_VALUE, body: setSudoerBody(addr(1)) },
      { to: addr(6, -1), value: POOL_MESSAGE_VALUE, body: setSudoerBody(addr(1)) },
    ], EXPIRE, 3);
    expect(measureOrder(pair)).toEqual({ cells: 5, bits: 1574 });
  });

  it('refuses an order over the multisig limit: three controllers at once, or all four roles with a second message', () => {
    const three = [5, 6, 7].map((n) => ({ to: addr(n, -1), value: POOL_MESSAGE_VALUE, body: setSudoerBody(addr(1)) }));
    expect(() => buildOrder(three, EXPIRE, 1)).toThrow(/2361 bits/);
    expect(() => buildOrder([
      toPool(setRolesBody({ governor: addr(1), halter: addr(2), approver: addr(3) })),
      toPool(setRolesBody({ interestManager: addr(4) })),
    ], EXPIRE, 1)).toThrow(/2116 bits/);
  });

  it('refuses an order of 8 cells even under the bit limit: it would run out of gas before the multisig accepts it', () => {
    const withRef = beginCell().storeUint(Op.governor.set_sudoer, 32).storeUint(1, 64).storeRef(beginCell().endCell()).endCell();
    const seven = [toPool(setSudoerBody(null)), toPool(setSudoerBody(null)), toPool(setSudoerBody(null))];
    expect(measureOrder(buildOrder(seven, EXPIRE, 1)).cells).toBe(7);
    expect(() => buildOrder([toPool(withRef), ...seven.slice(1)], EXPIRE, 1)).toThrow(/8 cells \/ \d+ bits, the multisig takes at most 7 \/ 2048/);
  });

  it('the rollback order is 5 cells: the roles ride inline in after_upgrade, next to a ref to the pinned code', () => {
    const roles = { governor: MULTISIG, halter: addr(2), approver: addr(3) };
    const order = buildOrder([toPool(sudoUpgradeBody(restoreRolesAfterUpgrade(restoreRoles, roles)))], EXPIRE, 7);
    expect(measureOrder(order)).toEqual({ cells: 5, bits: 1931 });
    const afterUpgrade = order.refs[0].refs[0].refs[0];
    expect([afterUpgrade.bits.length, afterUpgrade.refs.length, afterUpgrade.refs[0].hash().toString('hex')]).toEqual([840, 1, RESTORE_ROLES_CODE_HASH]);
    const code = afterUpgrade.beginParse();
    const [pushSlice, pushRefs, pushLength] = [code.loadUint(8), code.loadUint(3), code.loadUint(7)];
    const pushed = code.loadBits(8 * pushLength + 6);
    expect([pushSlice, pushRefs, pushLength, code.loadUint(16), code.remainingBits]).toEqual([0x8d, 0, 100, 0xdb3d, 0]);
    // PUSHSLICE strips the completion tag, a 1 and the zeros after it, so restore_roles reads exactly the three addresses.
    expect(pushed.equals(beginCell().storeAddress(roles.governor).storeAddress(roles.halter).storeAddress(roles.approver)
      .storeBit(true).storeUint(0, 4).endCell().bits)).toBe(true);
    const parsed = parseRestoreRolesAfterUpgrade(afterUpgrade)!;
    expect([parsed.governor, parsed.halter, parsed.approver].map(String)).toEqual([roles.governor, roles.halter, roles.approver].map(String));
  });

  it('tells a signer which orders a copy pending on chain can still complete: 5 cells can, the rollback among them, 6 never', () => {
    const rollback = buildOrder([toPool(sudoUpgradeBody(restoreRolesAfterUpgrade(restoreRoles, { governor: MULTISIG, halter: addr(2), approver: addr(3) })))], EXPIRE, 7);
    const pair = buildOrder([toPool(setSudoerBody(addr(1))), toPool(setRolesBody({ interestManager: addr(4) }))], EXPIRE, 3);
    const withRef = beginCell().storeUint(Op.governor.set_sudoer, 32).storeUint(1, 64).storeRef(beginCell().endCell()).endCell();
    const six = buildOrder([toPool(withRef), toPool(setSudoerBody(null))], EXPIRE, 8);
    expect([pair, rollback, six].map((o) => measureOrder(o).cells)).toEqual([5, 5, 6]);
    const expiry = (o: Cell) => render(decodeV1Order(o)).find((l) => l.startsWith('  expires'));
    for (const o of [pair, rollback]) {
      expect(expiry(o)).toMatch(/for a new query; one already pending on chain is still completed up to the expiry$/);
      expect(oneShotNote(o)).toBe('');
    }
    expect(expiry(six)).toMatch(/for a new query; a copy left pending on chain can NEVER be completed \(6 cells, over 5\): send it only as one message carrying every signature$/);
    expect(oneShotNote(six)).toMatch(/never with a plain "Sign & send": a copy left pending on chain can never be completed/);
  });

  it('reads the roles only out of the exact cell restoreRolesAfterUpgrade builds: a bit flipped outside them, another ref or more code is unknown', () => {
    const roles = { governor: MULTISIG, halter: addr(2), approver: addr(3) };
    const cell = restoreRolesAfterUpgrade(restoreRoles, roles);
    const bits = cell.beginParse().loadBits(cell.bits.length);
    const flipped = (i: number) => {
      const b = beginCell();
      for (let j = 0; j < bits.length; j++) b.storeBit(j === i ? !bits.at(j) : bits.at(j));
      return b.storeRef(restoreRoles).endCell();
    };
    const [rolesFrom, rolesTo] = [8 + 3 + 7, 8 + 3 + 7 + 3 * 267];
    const outside = [...Array(bits.length).keys()].filter((i) => i < rolesFrom || i >= rolesTo);
    expect(outside).toHaveLength(18 + 5 + 16);
    for (const i of outside) expect([i, parseRestoreRolesAfterUpgrade(flipped(i))]).toEqual([i, null]);
    const otherGovernor = parseRestoreRolesAfterUpgrade(flipped(rolesFrom + 11))!;
    expect([otherGovernor.governor.equals(MULTISIG), otherGovernor.halter.equals(addr(2)), otherGovernor.approver.equals(addr(3))]).toEqual([false, true, true]);
    const s = cell.beginParse();
    expect(parseRestoreRolesAfterUpgrade(beginCell().storeSlice(s.clone()).storeRef(beginCell().endCell()).endCell())).toBeNull();
    expect(parseRestoreRolesAfterUpgrade(beginCell().storeBits(s.clone().loadBits(cell.bits.length)).storeUint(0, 8).storeRef(restoreRoles).endCell())).toBeNull();
    expect(parseRestoreRolesAfterUpgrade(beginCell().storeBits(s.clone().loadBits(cell.bits.length)).storeRef(beginCell().storeSlice(restoreRoles.beginParse()).storeUint(0, 8).endCell()).endCell())).toBeNull();
  });

  it('restoreRolesAfterUpgrade refuses any code but the pinned one', () => {
    const other = beginCell().storeUint(1, 8).endCell();
    expect(() => restoreRolesAfterUpgrade(other, { governor: MULTISIG, halter: addr(2), approver: addr(3) })).toThrow(/pinned/);
  });
});

describe('offline signatures of the v1 multisig', () => {
  const keys = [1, 2, 3, 4].map((n) => keyPairFromSeed(Buffer.alloc(32, n)));
  const state: MultisigV1State = {
    walletId: 0, n: 4, k: 3, lastCleaned: 1n, pendingQueries: null,
    owners: new Map(keys.map((kp, i) => [i, kp.publicKey])),
  };
  const order = buildOrder([toPool(setSudoerBody(null))], EXPIRE, 1);
  const fileOf = (ownerId: number, o: Cell = order) => signOrderToFile({
    multisig: MULTISIG, walletId: 0, order: o, ownerId, secretKey: keys[ownerId].secretKey,
  });
  const assemble = (files: ReturnType<typeof fileOf>[], rootOwnerId = 2) => assembleExternalBody({
    multisig: MULTISIG, state, order, files, rootOwnerId, signRoot: (h) => sign(h, keys[rootOwnerId].secretKey),
  });

  it('assembles two signature files and the sender into one body the multisig would count as three owners', () => {
    const body = assemble([fileOf(3), fileOf(1)]);
    expect(verifyExternalBody(body, state)).toEqual([1, 2, 3]);
    const parsed = parseExternalBody(body);
    expect(parsed.order.hash().equals(order.hash())).toBe(true);
    expect(parsed.signatures.map((s) => s.ownerId)).toEqual([3, 1]);
  });

  it('refuses a root signature made with a key that is not the sender owner', () => {
    expect(() => assembleExternalBody({
      multisig: MULTISIG, state, order, files: [fileOf(3), fileOf(1)], rootOwnerId: 2, signRoot: (h) => sign(h, keys[0].secretKey),
    })).toThrow(/root signature/i);
  });

  it('refuses to assemble fewer signatures than the threshold', () => {
    expect(() => assemble([fileOf(1)])).toThrow(/2 of 3 signatures/);
  });

  it('refuses a signature made for another order, a forged one, a repeated owner and a foreign multisig', () => {
    const other = buildOrder([toPool(setSudoerBody(addr(9)))], EXPIRE, 1);
    expect(() => assemble([fileOf(3), fileOf(1, other)])).toThrow(/another order/);
    expect(() => assemble([fileOf(1), { ...fileOf(1), ownerId: '1' as unknown as number }])).toThrow(/owner id/);
    expect(() => assemble([fileOf(3), { ...fileOf(1), signature: fileOf(3).signature }])).toThrow(/does not verify/);
    expect(() => assemble([fileOf(3), fileOf(3)])).toThrow(/twice/);
    expect(() => assemble([fileOf(3), fileOf(2)])).toThrow(/twice/);
    expect(() => assemble([fileOf(3), { ...fileOf(1), multisig: POOL.toString() }])).toThrow(/for multisig/);
    expect(() => assemble([fileOf(3), { ...fileOf(1), format: 'something-else' }])).toThrow(/format/);
  });
});

describe('order decoder', () => {
  let restoreRoles: Cell;
  beforeAll(async () => { restoreRoles = await compileRestoreRoles(); });
  const single = (body: Cell, patch: Partial<Parameters<typeof orderMessage>[0]> = {}) =>
    decodeV1Order(buildOrder([{ ...toPool(body), ...patch }], EXPIRE, 5));

  it('reads order 1: the switch time and the new interest manager, nothing suspicious', () => {
    const decoded = decodeV1Order(buildOrder([
      toPool(prepareGovernanceMigrationBody(T)),
      toPool(setRolesBody({ interestManager: addr(4) })),
    ], EXPIRE, 1));
    expect(problemsOf(decoded)).toEqual([]);
    expect(decoded.expireAt).toBe(EXPIRE);
    expect(decoded.nonce).toBe(1);
    expect(decoded.size).toEqual({ cells: 5, bits: 1359 });
    expect(decoded.messages.map((m) => m.body.op)).toEqual(['prepare_governance_migration', 'set_roles']);
    expect(decoded.messages[0].to.equals(POOL)).toBe(true);
    expect(decoded.messages[0].value).toBe(POOL_MESSAGE_VALUE);
    expect(decoded.messages[0].mode).toBe(3);
    expect(decoded.messages[0].body.fields).toContainEqual(['governor_update_after', `${T} = 2026-12-07T08:00:00Z`]);
    expect(decoded.messages[1].body.fields).toEqual([
      ['governor', '(unchanged)'],
      ['interest_manager', addr(4).toString()],
      ['halter', '(unchanged)'],
      ['approver', '(unchanged)'],
    ]);
    expect(decoded.messages[0].body.hash).toBe(prepareGovernanceMigrationBody(T).hash().toString('hex'));
  });

  it('reads set_sudoer with an address and with none', () => {
    expect(single(setSudoerBody(addr(1))).messages[0].body.fields).toEqual([['sudoer', addr(1).toString()]]);
    const none = single(setSudoerBody(null));
    expect(none.messages[0].body.fields).toEqual([['sudoer', '(none: sudo revoked)']]);
    expect(problemsOf(none)).toEqual([]);
  });

  it('recognises the rollback upgrade and prints the roles it restores', () => {
    const roles = { governor: MULTISIG, halter: addr(2), approver: addr(3) };
    const decoded = single(sudoUpgradeBody(restoreRolesAfterUpgrade(restoreRoles, roles)));
    expect(problemsOf(decoded)).toEqual([]);
    expect(decoded.messages[0].body.op).toBe('sudo_upgrade');
    expect(decoded.messages[0].body.fields).toEqual([
      ['new data', '(none)'],
      ['new code', '(none)'],
      ['after_upgrade', `restore_roles ${RESTORE_ROLES_CODE_HASH}`],
      ['governor', MULTISIG.toString()],
      ['halter', addr(2).toString()],
      ['approver', addr(3).toString()],
    ]);
  });

  it('names an upgrade it does not know instead of passing it', () => {
    const foreign = beginCell().storeUint(0x88db3d, 24).storeRef(beginCell().endCell()).storeRef(beginCell().storeUint(1, 8).endCell()).endCell();
    expect(problemsOf(single(sudoUpgradeBody(foreign)))).toEqual([
      expect.stringMatching(/UNKNOWN after_upgrade code/),
    ]);
    const withCode = beginCell().storeUint(Op.sudo.upgrade, 32).storeUint(1, 64)
      .storeMaybeRef(null).storeMaybeRef(beginCell().storeUint(1, 8).endCell()).storeMaybeRef(null).endCell();
    expect(problemsOf(single(withCode))).toEqual([expect.stringMatching(/replaces the contract code/)]);
    const withData = beginCell().storeUint(Op.sudo.upgrade, 32).storeUint(1, 64)
      .storeMaybeRef(beginCell().storeUint(1, 8).endCell()).storeMaybeRef(null).storeMaybeRef(null).endCell();
    expect(problemsOf(single(withData))).toEqual([expect.stringMatching(/replaces the contract data/)]);
  });

  it('names an unknown operation, trailing data and an empty body', () => {
    const unknown = beginCell().storeUint(0xdeadbeef, 32).storeUint(1, 64).endCell();
    expect(problemsOf(single(unknown))).toEqual([expect.stringMatching(/UNKNOWN operation 0xdeadbeef/)]);
    const trailing = beginCell().storeSlice(setSudoerBody(null).beginParse()).storeUint(1, 1).endCell();
    expect(problemsOf(single(trailing))).toEqual([expect.stringMatching(/set_sudoer.*1 bits and 0 refs left/)]);
    const truncated = beginCell().storeUint(Op.governor.set_roles, 32).storeUint(1, 64).storeBit(true).endCell();
    expect(problemsOf(single(truncated))).toEqual([expect.stringMatching(/set_roles.*does not parse/)]);
  });

  it('names an unexpected send mode, an attached state init and an inlined body', () => {
    expect(problemsOf(single(setSudoerBody(null), { mode: 128 }))).toEqual([expect.stringMatching(/send mode 128/)]);

    const withInit = beginCell().store(storeMessageRelaxed(internal({
      to: POOL, value: toNano('0.5'), bounce: true, body: beginCell().storeRef(setSudoerBody(null)).endCell(),
      init: { code: beginCell().endCell(), data: beginCell().endCell() },
    }))).endCell();
    const inlined = beginCell().store(storeMessageRelaxed(internal({
      to: POOL, value: toNano('0.5'), bounce: true, body: setSudoerBody(null),
    }))).endCell();
    const wrap = (message: Cell) => beginCell().storeUint(BigInt(EXPIRE) << 32n, 64).storeUint(3, 8).storeRef(message).endCell();
    expect(problemsOf(decodeV1Order(wrap(withInit)))).toContainEqual(expect.stringMatching(/state init/));
    expect(problemsOf(decodeV1Order(wrap(inlined)))).toContainEqual(expect.stringMatching(/body is inlined/));
  });

  it('names a set_sudoer to a masterchain controller that carries too little to pay for its gas', () => {
    const controller = (value: bigint) => buildOrder([{ to: addr(5, -1), value, body: setSudoerBody(addr(1)) }], EXPIRE, 1);
    expect(decodeV1Order(controller(toNano('0.05'))).problems).toEqual([
      'message 1: 0.05 TON to a masterchain controller, under 0.2: it runs out of gas and keeps its sudoer',
    ]);
    expect(decodeV1Order(controller(toNano('0.2'))).problems).toEqual([]);
    expect(decodeV1Order(buildOrder([{ to: POOL, value: toNano('0.05'), body: setSudoerBody(null) }], EXPIRE, 1)).problems).toEqual([]);
  });

  it('names an order the multisig would reject for its size or its layout', () => {
    const big = beginCell().storeUint(BigInt(EXPIRE) << 32n, 64);
    for (const n of [5, 6, 7]) {
      big.storeUint(3, 8).storeRef(orderMessage({ to: addr(n, -1), value: POOL_MESSAGE_VALUE, body: setSudoerBody(addr(1)) }));
    }
    expect(problemsOf(decodeV1Order(big.endCell()))).toContainEqual(expect.stringMatching(/over the multisig limit/));
  });

  it('calls a file it cannot place unrecognised', () => {
    const decoded = decodeBoc(beginCell().storeUint(0x1234, 16).endCell());
    expect(decoded.kind).toBe('unknown');
    expect(problemsOf(decoded)).toEqual([expect.stringMatching(/UNRECOGNISED/)]);
    expect(render(decoded).join('\n')).toMatch(/UNRECOGNISED/);
  });

  it('tells a v1 order, an assembled v1 message and v2 order actions apart by content', () => {
    const order = buildOrder([toPool(setSudoerBody(null))], EXPIRE, 1);
    expect(decodeBoc(order).kind).toBe('multisig-v1-order');

    const keys = [1, 2, 3].map((n) => keyPairFromSeed(Buffer.alloc(32, n)));
    const state: MultisigV1State = {
      walletId: 0, n: 3, k: 3, lastCleaned: 1n, pendingQueries: null, owners: new Map(keys.map((kp, i) => [i, kp.publicKey])),
    };
    const body = assembleExternalBody({
      multisig: MULTISIG, state, order, rootOwnerId: 0, signRoot: (h) => sign(h, keys[0].secretKey),
      files: [1, 2].map((ownerId) => signOrderToFile({ multisig: MULTISIG, walletId: 0, order, ownerId, secretKey: keys[ownerId].secretKey })),
    });
    const assembled = decodeBoc(body);
    expect(assembled.kind).toBe('multisig-v1-signed');
    if (assembled.kind !== 'multisig-v1-signed') throw new Error('unreachable');
    expect(assembled.rootOwnerId).toBe(0);
    expect(assembled.listedOwnerIds).toEqual([1, 2]);
    expect(assembled.order.orderHash).toBe(order.hash().toString('hex'));

    const actions = v2OrderActions([{ to: POOL, value: toNano('0.5'), body: setSudoerBody(null) }]);
    const v2 = decodeBoc(actions);
    expect(v2.kind).toBe('multisig-v2-actions');
  });

  it('reads the first order of the new multisig and flags a signer change hidden next to it', () => {
    const actions = v2OrderActions([{ to: POOL, value: toNano('0.5'), body: setSudoerBody(null) }]);
    const decoded = decodeV2Actions(actions);
    expect(problemsOf(decoded)).toEqual([]);
    expect(decoded.actions).toHaveLength(1);
    const action = decoded.actions[0];
    if (action.type !== 'send_message') throw new Error('unreachable');
    expect(action.message.mode).toBe(1);
    expect(action.message.to.equals(POOL)).toBe(true);
    expect(action.message.body.op).toBe('set_sudoer');
    expect(decoded.actionsHash).toBe(actions.hash().toString('hex'));

    const dict = Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Cell(), actions);
    const signers = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
    signers.set(0, addr(7));
    dict.set(1, beginCell().storeUint(MultisigV2Op.actions.update_multisig_params, 32).storeUint(1, 8)
      .storeRef(beginCell().storeDictDirect(signers).endCell()).storeDict(null).endCell());
    const tampered = decodeV2Actions(beginCell().storeDictDirect(dict).endCell());
    expect(problemsOf(tampered)).toContainEqual(expect.stringMatching(/CHANGES THE MULTISIG SIGNERS/));
  });

  it('renders the fingerprints a signer compares: order hash, hash to sign and each body hash', () => {
    const order = buildOrder([toPool(setSudoerBody(null))], EXPIRE, 1);
    const text = render(decodeV1Order(order, { walletId: 0 })).join('\n');
    expect(text).toContain(order.hash().toString('hex'));
    expect(text).toContain(setSudoerBody(null).hash().toString('hex'));
    const dapp = path.join(__dirname, 'fixtures', 'multisig-v1', 'dapp');
    const golden = JSON.parse(fs.readFileSync(path.join(dapp, 'signature-owner-1.json'), 'utf8')) as SignatureFile;
    const goldenText = render(decodeV1Order(Cell.fromBoc(fs.readFileSync(path.join(dapp, 'order.boc')))[0], { walletId: 0 })).join('\n');
    expect(goldenText).toMatch(new RegExp(`order hash\\s+${golden.orderHash}`));
    expect(goldenText).toMatch(new RegExp(`hash to sign\\s+${golden.signedHash}`));
    expect(golden.signedHash).not.toBe(golden.orderHash);
    expect(text).toMatch(/expires\s+2026-12-18T00:00:00Z \(nonce 1\), last send = expiry - 3600 = 2026-12-17T23:00:00Z for a new query; one already pending/);
    expect(text).toContain('0.5 TON');
    expect(text).toContain(POOL.toString());
  });
});

describe('checks the script makes before it writes orders', () => {
  const v2Code = Cell.fromBoc(Buffer.from(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'multisig-v2', 'Multisig.compiled.json'), 'utf8')).hex, 'hex'))[0];
  const SIGNERS = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => addr(0x50 + i));
  const expected = { threshold: 5, signers: [...SIGNERS].reverse() };
  const account = (data: Cell, balance = toNano('1'), code = v2Code) => ({ balance: balance.toString(), code: code.toBoc().toString('base64'), data: data.toBoc().toString('base64') });
  const refusal = (data: Cell, balance?: bigint, list = expected) => {
    try {
      describeNewGovernor(account(data, balance), list);
    } catch (e) {
      return (e as Error).message;
    }
    return 'accepted';
  };

  it('takes the agreed multisig v2 whatever the order of its signers, and maps each one to its place in EXPECTED_V2_SIGNERS', () => {
    const governor = describeNewGovernor(account(v2Data({ signers: SIGNERS })), expected);
    expect(governor).toMatchObject({ threshold: 5, signersNum: 8, expectedIndexOf: [7, 6, 5, 4, 3, 2, 1, 0], allowArbitraryOrderSeqno: true, balance: toNano('1') });
    expect(governor.signers.map(String)).toEqual(SIGNERS.map(String));
  });

  it('refuses a new governor that is not deployed or carries any other code', () => {
    expect(() => describeNewGovernor(undefined, expected)).toThrow(/not deployed/);
    expect(() => describeNewGovernor(account(v2Data({}), toNano('1'), v2Data({})), expected)).toThrow(/not the official multisig v2/);
  });

  it('refuses another threshold, a 1 of 8 included', () => {
    expect(refusal(v2Data({ threshold: 4 }))).toMatch(/threshold is 4, expected 5/);
    expect(refusal(v2Data({ threshold: 1 }))).toMatch(/threshold is 1, expected 5/);
  });

  it('refuses a signer that is not on the list, naming both sides', () => {
    const swapped = SIGNERS.map((a, i) => (i === 3 ? addr(0x99) : a));
    const message = refusal(v2Data({ signers: swapped }));
    expect(message).toContain(`signer 3 ${addr(0x99)} is not in EXPECTED_V2_SIGNERS`);
    expect(message).toContain(`EXPECTED_V2_SIGNERS[4] ${SIGNERS[3]} is not a signer`);
  });

  it('refuses seven signers, a signers_num that does not match the dictionary and a gap in its indexes', () => {
    expect(refusal(v2Data({ signers: SIGNERS.slice(0, 7) }))).toMatch(/signers_num is 7, expected 8/);
    expect(refusal(v2Data({ signers: SIGNERS.slice(0, 7), signersNum: 8 }))).toMatch(/holds indexes 0, 1, 2, 3, 4, 5, 6, signers_num says 8/);
    expect(refusal(v2Data({ keys: [0, 1, 2, 3, 4, 5, 6, 9] }))).toMatch(/holds indexes 0, 1, 2, 3, 4, 5, 6, 9/);
  });

  it('refuses proposers and a balance under 1 TON', () => {
    expect(refusal(v2Data({ proposers: [addr(0x70)] }))).toMatch(/1 proposers, expected none/);
    expect(refusal(v2Data({}), toNano('1') - 1n)).toMatch(/holds 0.999999999 TON, SUDO needs at least 1/);
  });

  it('refuses an EXPECTED_V2_SIGNERS list that is not eight distinct addresses', () => {
    expect(refusal(v2Data({}), undefined, { threshold: 5, signers: SIGNERS.slice(0, 7) })).toMatch(/must list 8 distinct addresses, it lists 7/);
    expect(refusal(v2Data({}), undefined, { threshold: 5, signers: [...SIGNERS.slice(0, 7), SIGNERS[0]] })).toMatch(/must list 8 distinct addresses, it lists 8 with 7 distinct/);
  });

  it('takes a role address only when it is the wallet v4R2 of the KMS public key given with it', () => {
    const key = keyPairFromSeed(Buffer.alloc(32, 113)).publicKey;
    const other = keyPairFromSeed(Buffer.alloc(32, 114)).publicKey;
    expect(() => checkRoleKey('NEW_HALTER', walletV4(key).address, key.toString('hex'))).not.toThrow();
    expect(() => checkRoleKey('NEW_HALTER', walletV4(other).address, key.toString('hex')))
      .toThrow(`NEW_HALTER is ${walletV4(other).address}, but the wallet v4R2 of NEW_HALTER_PUBKEY is ${walletV4(key).address}`);
    expect(() => checkRoleKey('NEW_HALTER', walletV4(key).address, key.toString('hex').slice(2))).toThrow(/64 hex characters/);
  });

  it('refuses to write a v1 file whose query id the old multisig already holds', () => {
    const gov = buildOrder([toPool(setSudoerBody(null))], EXPIRE, 2);
    const files: BuiltFile[] = [{ file: 'GOV.boc', title: '', when: '', kind: 'multisig-v1-order', cell: gov }];
    const pending = (queryId: bigint) => {
      const dict = Dictionary.empty(Dictionary.Keys.BigUint(64), Dictionary.Values.Bool());
      dict.set(queryId, false);
      return beginCell().storeDictDirect(dict).endCell();
    };
    expect(pendingQueryIds(pending(orderQueryId(gov)))).toEqual([orderQueryId(gov)]);
    expect(() => assertFreshQueryIds(files, pending(orderQueryId(gov)))).toThrow(`GOV.boc (query id ${orderQueryId(gov)}) already in pending_queries of the old multisig: raise NONCE_BASE`);
    expect(() => assertFreshQueryIds(files, pending(orderQueryId(gov) + 1n))).not.toThrow();
    expect(() => assertFreshQueryIds(files, null)).not.toThrow();
  });
});

describe('the schedule the script takes', () => {
  const at = (s: string) => Math.floor(Date.parse(s) / 1000);
  const plan = { migrationAt: at('2026-12-07T09:00:00+01:00'), sendNowExpiresAt: at('2026-12-06T09:00:00+01:00'), heldExpiresAt: at('2026-12-18T00:00:00Z') };
  const built = at('2026-11-30T12:00:00+01:00');

  it('takes the plan, built a week ahead or right before the Saturday send', () => {
    expect(plan.migrationAt).toBe(1796630400);
    expect(() => checkSchedule(plan, built)).not.toThrow();
    expect(() => checkSchedule({ ...plan, sendNowFrom: at('2026-12-05T16:34:00+01:00') }, at('2026-12-05T16:00:00+01:00'))).not.toThrow();
  });

  it('refuses send-now orders that outlive T - 24h, where IM would replace the interest manager and lose prepare', () => {
    expect(() => checkSchedule({ ...plan, sendNowExpiresAt: plan.migrationAt - GOVERNOR_QUARANTINE + 1 }, built)).toThrow(/a late IM would replace the interest manager/);
  });

  it('refuses send-now orders the multisig already refuses when they are built', () => {
    const last = lastSend(plan.sendNowExpiresAt);
    expect(last).toBe(at('2026-12-06T08:00:00+01:00'));
    expect(() => checkSchedule(plan, last)).toThrow(/the multisig already refuses these files/);
    expect(() => checkSchedule(plan, last - 1)).not.toThrow();
  });

  it('refuses held orders whose last send is not past T + 300, the earliest send the GOV instructions give', () => {
    expect(GOV_NOT_BEFORE).toBe(300);
    expect(() => checkSchedule({ ...plan, heldExpiresAt: plan.migrationAt + 3600 + 300 }, built)).toThrow(/GOV and Rollback would have no send window/);
    expect(() => checkSchedule({ ...plan, heldExpiresAt: plan.migrationAt + 3600 + 301 }, built)).not.toThrow();
  });

  it('takes a time only as unix seconds or ISO 8601 with Z or an offset, never in the zone of the machine', () => {
    expect(parseTime('MIGRATION_AT', '2026-12-07T09:00:00+01:00')).toBe(1796630400);
    expect(parseTime('MIGRATION_AT', '2026-12-07T08:00:00Z')).toBe(1796630400);
    expect(parseTime('MIGRATION_AT', '1796630400')).toBe(1796630400);
    for (const bad of ['2026-12-07T09:00:00', '2026-12-07 09:00:00+01:00', '2026-12-07T09:00+01:00', '2026-12-07T09:00:00.5Z', 'Mon 07.12 09:00', '']) {
      expect(() => parseTime('MIGRATION_AT', bad)).toThrow(/MIGRATION_AT must be unix time or ISO 8601 with seconds and Z or an offset/);
    }
    for (const missing of ['2026-11-31T09:00:00+01:00', '2026-12-06T24:00:00Z', '2026-02-29T09:00:00Z']) {
      expect(() => parseTime('MIGRATION_AT', missing)).toThrow(/names a time that does not exist/);
    }
    expect(parseTime('HELD_EXPIRES_AT', '2026-12-18T00:00:00Z')).toBe(1797552000);
    expect(parseTime('SEND_NOW_EXPIRES_AT', '2026-12-05T23:30:00-05:30')).toBe(Date.UTC(2026, 11, 6, 5, 0) / 1000);
  });

  it('refuses a switch time inside the quarantine and a send window that opens after it closes', () => {
    expect(() => checkSchedule(plan, plan.migrationAt - GOVERNOR_QUARANTINE)).toThrow(/MIGRATION_AT must be more than 86400s ahead/);
    expect(() => checkSchedule({ ...plan, sendNowFrom: lastSend(plan.sendNowExpiresAt) }, built)).toThrow(/SEND_NOW_FROM .* must be before the last send/);
  });
});

describe('checks of the decoder on chain state', () => {
  const SIGNERS = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => addr(0x50 + i));
  const V2 = addr(0x40);
  const multisig = parseMultisigV2Data(v2Data({ signers: SIGNERS }));
  const orderData = (o: { approvals: number; executed?: boolean; expireAt?: number; signers?: Address[] }) => {
    const signers = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
    (o.signers ?? SIGNERS).forEach((a, i) => signers.set(i, a));
    return decodeV2OrderData(beginCell()
      .storeAddress(V2).storeUint(1, 256).storeUint(5, 8).storeBit(o.executed ?? false)
      .storeRef(beginCell().storeDictDirect(signers).endCell())
      .storeUint((1n << BigInt(o.approvals)) - 1n, 256).storeUint(o.approvals, 8).storeUint(o.expireAt ?? EXPIRE, 48)
      .storeRef(v2OrderActions([{ to: POOL, value: toNano('0.5'), body: setSudoerBody(null) }]))
      .endCell());
  };

  it('a live SUDO order four approvals in is clean, with a warning that the next approval executes it', () => {
    expect(liveV2OrderFindings(orderData({ approvals: 4 }), multisig, T)).toEqual({
      problems: [], warnings: ['4 of 5 approvals: the NEXT approval executes the order at once'],
    });
    expect(liveV2OrderFindings(orderData({ approvals: 3 }), multisig, T)).toEqual({ problems: [], warnings: [] });
  });

  it('names an executed order, an expired one and one whose signers the multisig no longer has', () => {
    expect(liveV2OrderFindings(orderData({ approvals: 5, executed: true }), multisig, T).problems).toEqual([expect.stringMatching(/^executed = yes/)]);
    expect(liveV2OrderFindings(orderData({ approvals: 4, expireAt: T }), multisig, T).problems).toEqual([expect.stringMatching(/expired at 2026-12-07T08:00:00Z/)]);
    const changed = orderData({ approvals: 4, signers: SIGNERS.map((a, i) => (i === 7 ? addr(0x99) : a)) });
    expect(liveV2OrderFindings(changed, multisig, T).problems).toEqual([expect.stringMatching(/the multisig refuses to execute it/)]);
  });

  const plan = { migrationAt: T, oldMultisig: MULTISIG, newGovernor: V2, newHalter: addr(0x41), newApprover: addr(0x42) };
  const roles = (patch: Partial<PoolRoles>): PoolRoles => ({
    sudoer: MULTISIG, sudoerSetAt: 0, governor: MULTISIG, governorUpdateAfter: T, interestManager: addr(0x43), halter: addr(2), approver: addr(2), ...patch,
  });

  it('before GOV the pool must carry T as governor_update_after, and T must be behind', () => {
    expect(poolStageProblems('before-gov', roles({}), plan, T + 1)).toEqual([]);
    expect(poolStageProblems('before-gov', roles({}), plan, T)).toEqual([expect.stringMatching(/is not after T/)]);
    expect(poolStageProblems('before-gov', roles({ governorUpdateAfter: 0xffffffffffff }), plan, T + 1))
      .toEqual([expect.stringMatching(/governor_update_after is 281474976710655, the plan's T is 1796630400/)]);
  });

  it('after GOV the pool carries the new governor, halter and approver; after SUDO no sudoer at all', () => {
    const afterGov = roles({ governor: V2, halter: plan.newHalter, approver: plan.newApprover, governorUpdateAfter: 0xffffffffffff });
    expect(poolStageProblems('after-gov', afterGov, plan, T + 60)).toEqual([]);
    expect(poolStageProblems('after-gov', roles({}), plan, T + 60)).toHaveLength(3);
    expect(poolStageProblems('after-sudo', afterGov, plan, T + 60)).toEqual([expect.stringMatching(/sudoer is still/)]);
    expect(poolStageProblems('after-sudo', { ...afterGov, sudoer: null }, plan, T + 60)).toEqual([]);
  });

  it('after GOV the old multisig must still be sudoer, or Rollback can no longer execute', () => {
    const afterGov = roles({ governor: V2, halter: plan.newHalter, approver: plan.newApprover, governorUpdateAfter: 0xffffffffffff });
    expect(poolStageProblems('after-gov', { ...afterGov, sudoer: null }, plan, T + 60))
      .toEqual(['sudoer is (none), not the old multisig: Rollback can no longer execute and SUDO has nothing left to revoke']);
    expect(poolStageProblems('after-gov', { ...afterGov, sudoer: V2 }, plan, T + 60)).toEqual([expect.stringMatching(/Rollback can no longer execute/)]);
  });
});

describe('files written by the dapp on the real multisig v1 code', () => {
  const DAPP = path.join(__dirname, 'fixtures', 'multisig-v1', 'dapp');
  const keys = [1, 2, 3, 4].map((n) => keyPairFromSeed(Buffer.alloc(32, n)));
  const state: MultisigV1State = {
    walletId: 0, n: 4, k: 3, lastCleaned: 0n, pendingQueries: null,
    owners: new Map(keys.map((kp, i) => [i, kp.publicKey])),
  };
  const order = Cell.fromBoc(fs.readFileSync(path.join(DAPP, 'order.boc')))[0];
  const fileOf = (ownerId: number) => JSON.parse(fs.readFileSync(path.join(DAPP, `signature-owner-${ownerId}.json`), 'utf8')) as SignatureFile;
  const signedBody = JSON.parse(fs.readFileSync(path.join(DAPP, 'signed-body.json'), 'utf8')) as { rootOwnerId: number; hash: string; boc: string };
  const dappBody = Cell.fromBoc(Buffer.from(signedBody.boc, 'hex'))[0];
  let bc: Blockchain;

  const external = (body: Cell) => bc.sendMessage({ info: { type: 'external-in', src: undefined, dest: MULTISIG, importFee: 0n }, body });
  async function queryState(): Promise<[number, bigint]> {
    const { stackReader } = await (await bc.getContract(MULTISIG)).get('get_query_state', [{ type: 'int', value: orderQueryId(order) }]);
    return [stackReader.readNumber(), stackReader.readBigNumber()];
  }
  const rootSigned = (ownerId: number, list: Cell | null) => {
    const signed = beginCell().storeUint(ownerId, 8).storeMaybeRef(list).storeUint(state.walletId, 32).storeSlice(order.beginParse()).endCell();
    return beginCell().storeBuffer(sign(signed.hash(), keys[ownerId].secretKey), 64).storeSlice(signed.beginParse()).endCell();
  };

  beforeEach(async () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'multisig-v1', 'multisig-code.compiled.json'), 'utf8')) as { hex: string };
    const code = Cell.fromBoc(Buffer.from(fixture.hex, 'hex'))[0];
    expect(code.hash().toString('hex')).toBe(MULTISIG_V1_CODE_HASH);
    bc = await Blockchain.create();
    bc.now = 1795000000;
    await bc.setShardAccount(MULTISIG, createShardAccount({ address: MULTISIG, balance: toNano('10'), code, data: packMultisigV1Data(state) }));
  });

  it('this repo writes the same signature files and the same signed body as the dapp, byte for byte', () => {
    for (const ownerId of [1, 3]) {
      expect(signOrderToFile({ multisig: MULTISIG, walletId: 0, order, ownerId, secretKey: keys[ownerId].secretKey })).toEqual(fileOf(ownerId));
    }
    const body = assembleExternalBody({
      multisig: MULTISIG, state, order, files: [fileOf(3), fileOf(1)], rootOwnerId: signedBody.rootOwnerId,
      signRoot: (hash) => sign(hash, keys[signedBody.rootOwnerId].secretKey),
    });
    expect(body.hash().toString('hex')).toBe(signedBody.hash);
    expect(dappBody.hash().toString('hex')).toBe(signedBody.hash);
  });

  it('the body the dapp assembled from two files executes the order in one transaction', async () => {
    expect(await queryState()).toEqual([0, 0n]);
    const res = await external(dappBody);
    expectTx(res.transactions).toHaveTransaction({ on: MULTISIG, success: true, outMessagesCount: 1 });
    expectTx(res.transactions).toHaveTransaction({ from: MULTISIG, to: POOL, op: Op.governor.set_roles, value: POOL_MESSAGE_VALUE });
    expect(res.transactions[1].inMessage!.body.hash().equals(order.refs[0].refs[0].hash())).toBe(true);
    expect((await queryState())[0]).toBe(-1);
  });

  it('refuses the same body a second time: an executed order cannot be replayed', async () => {
    await external(dappBody);
    await expect(external(dappBody)).rejects.toThrow(/Exit code: 35/);
    await expect(external(rootSigned(0, null))).rejects.toThrow(/Exit code: 35/);
  });

  it('a forged signature in the list fails the message but leaves the sender signature recorded on chain', async () => {
    const forged = beginCell().storeBuffer(Buffer.alloc(64, 7), 64).storeUint(1, 8).storeMaybeRef(null).endCell();
    const res = await external(rootSigned(2, forged));
    // The contract commits before it checks the list, so the transaction stands with exit code 38.
    expectTx(res.transactions).toHaveTransaction({ on: MULTISIG, exitCode: 38, outMessagesCount: 0 });
    expect(res.transactions).toHaveLength(1);
    expect(await queryState()).toEqual([0, 0b100n]);
  });

  it('the stock path still works: three owners each send their own message', async () => {
    for (const ownerId of [0, 1]) {
      const res = await external(rootSigned(ownerId, null));
      expectTx(res.transactions).toHaveTransaction({ on: MULTISIG, success: true, outMessagesCount: 0 });
    }
    expect(await queryState()).toEqual([0, 0b011n]);
    const res = await external(rootSigned(3, null));
    expectTx(res.transactions).toHaveTransaction({ from: MULTISIG, to: POOL, op: Op.governor.set_roles });
    expect((await queryState())[0]).toBe(-1);
  });
});

function v2Data(o: { threshold?: number; signers?: Address[]; signersNum?: number; keys?: number[]; proposers?: Address[] }): Cell {
  const signers = o.signers ?? [0, 1, 2, 3, 4, 5, 6, 7].map((i) => addr(0x50 + i));
  const dict = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
  signers.forEach((a, i) => dict.set(o.keys?.[i] ?? i, a));
  const proposers = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
  (o.proposers ?? []).forEach((a, i) => proposers.set(i, a));
  return beginCell()
    .storeUint(0, 256)
    .storeUint(o.threshold ?? 5, 8)
    .storeRef(beginCell().storeDictDirect(dict).endCell())
    .storeUint(o.signersNum ?? signers.length, 8)
    .storeDict(proposers.size > 0 ? proposers : null)
    .storeBit(true)
    .endCell();
}
