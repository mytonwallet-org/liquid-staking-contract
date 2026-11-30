import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Blockchain, BlockchainSnapshot, createShardAccount } from '@ton/sandbox';
import { Address, Cell, Dictionary, SendMode, beginCell, contractAddress, storeMessageRelaxed, toNano } from '@ton/core';
import { KeyPair, keyPairFromSeed, sign } from '@ton/crypto';
import { expectTx } from './expectTx';
import { withGovernorUpdateAfter } from './poolData';
import { Errors, Op } from '../PoolConstants';
import { CONTROLLER_MESSAGE_VALUE, GOVERNOR_QUARANTINE, POOL_MESSAGE_VALUE, buildOrder, setSudoerBody, v2NewOrderBody } from '../wrappers/GovernanceMigration';
import { walletV4 } from '../wrappers/KmsWallet';
import { AccountSnapshot, ControllerState, PoolState, Snapshot, discoverControllers, parseControllerData, parsePoolData, snapshotLoader } from '../wrappers/MainnetSnapshot';
import {
  MultisigV1State, assembleExternalBody, orderQueryId, packMultisigV1Data, parseMultisigV1Data, pendingQueryIds, signOrderToFile,
} from '../wrappers/MultisigV1';
import { decodeBoc, decodeV2OrderData, liveV2OrderFindings, multisigV2OrderAddress, parseMultisigV2Data, poolStageProblems } from '../wrappers/OrderDecoder';
import { compileRestoreRoles } from '../wrappers/RollbackRoles';
import {
  BuiltFile, CONTROLLER_VALUE_MAX, CONTROLLER_VALUE_MIN, MIN_V2_BALANCE, MigrationParams, NewGovernor, OLD_MULTISIG, POOL, assertFreshQueryIds,
  buildMigrationFiles, checkRoleKey, checkSchedule, describeNewGovernor, lastSend, multisigFunding, run, writeMigrationFiles,
} from '../scripts/governanceMigration';

const at = (s: string) => Math.floor(Date.parse(s) / 1000);
const PLAN_ENV = {
  MIGRATION_AT: '2026-12-07T09:00:00+01:00',
  SEND_NOW_FROM: '2026-12-05T16:34:00+01:00',
  SEND_NOW_EXPIRES_AT: '2026-12-06T09:00:00+01:00',
  HELD_EXPIRES_AT: '2026-12-18T00:00:00Z',
};
const T = at(PLAN_ENV.MIGRATION_AT);
const SEND_NOW_FROM = at(PLAN_ENV.SEND_NOW_FROM);
const SEND_NOW_EXPIRES_AT = at(PLAN_ENV.SEND_NOW_EXPIRES_AT);
const HELD_EXPIRES_AT = at(PLAN_ENV.HELD_EXPIRES_AT);
const BUILT_AT = at('2026-12-01T13:00:00+01:00');
const V2_THRESHOLD = 5;
const V2_SIGNERS = 8;
const UI_DEPLOY_VALUE = toNano('1');
const UI_NEW_ORDER_VALUE = toNano('0.2');
const UI_APPROVE_VALUE = toNano('0.1');
const SUDO_ORDER_SEQNO = 1n;
const FILE_SIGNERS = [1, 3];
const SENDER = 2;
const V1_GAS_CREDIT = 10000;

describe('the migration plan on forked mainnet state: IM and S on Saturday, GOV after T, SUDO on the new multisig', () => {
  const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'mainnet-snapshot.json'), 'utf8')) as Snapshot;
  let bc: Blockchain;
  let poolAtFork: PoolState;
  let controllers: ControllerState[];
  let v1: MultisigV1State;
  let v1Keys: KeyPair[];
  let livePending: Cell | null;
  let V2: Address;
  let signers: Address[];
  let roleKeys: Record<'halter' | 'approver' | 'interestManager', Buffer>;
  let params: MigrationParams;
  let built: BuiltFile[];
  let files: Map<string, BuiltFile>;
  let governorAtDeploy: AccountSnapshot;
  let governor: NewGovernor;
  let inputDir: string;
  let outDir: string;
  let sudoOrder: Address;
  const runLog: string[] = [];
  let uiActions: Cell;
  let beforeSaturday: BlockchainSnapshot;
  let afterSaturday: BlockchainSnapshot;
  let afterGov: BlockchainSnapshot;
  let poolBeforeGov: AccountSnapshot;

  const cell = (name: string) => files.get(name)!.cell;
  const printed = (label: string) => {
    const values = runLog.map((l) => l.match(new RegExp(`^ {4}${label} {2,}(\\S+)$`))?.[1]).filter((v) => v !== undefined);
    if (values.length !== 1) throw new Error(`run() printed ${values.length} "${label}" lines`);
    return values[0]!;
  };
  const dataOf = async (a: Address) => {
    const state = (await bc.getContract(a)).accountState;
    if (state?.type !== 'active' || !state.state.data) throw new Error(`${a} is not active`);
    return state.state.data;
  };
  const accountOf = async (a: Address): Promise<AccountSnapshot> => {
    const c = await bc.getContract(a);
    if (c.accountState?.type !== 'active') throw new Error(`${a} is not active`);
    return { balance: c.balance.toString(), code: c.accountState.state.code!.toBoc().toString('base64'), data: c.accountState.state.data!.toBoc().toString('base64') };
  };
  const readPool = async () => parsePoolData(await dataOf(POOL));
  const plan = () => ({ migrationAt: T, oldMultisig: OLD_MULTISIG, newGovernor: V2, newHalter: params.newHalter, newApprover: params.newApprover });
  const send = (from: Address, to: Address, value: bigint, body: Cell, init?: { code: Cell; data: Cell }) => bc.sendMessage({
    info: { type: 'internal', ihrDisabled: true, bounce: true, bounced: false, src: from, dest: to, value: { coins: value }, ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0 },
    init, body,
  });
  const approve = (signer: number) => send(signers[signer], sudoOrder, UI_APPROVE_VALUE, beginCell().storeUint(0, 32).storeStringTail('approve').endCell());

  // One owner, no signature list: what the dapp's stock "Sign and send" does, and what a failed list (exit 38) leaves behind.
  function sendRootOnly(ownerId: number, order: Cell) {
    const signed = beginCell().storeUint(ownerId, 8).storeMaybeRef(null).storeUint(v1.walletId, 32).storeSlice(order.beginParse()).endCell();
    const body = beginCell().storeBuffer(sign(signed.hash(), v1Keys[ownerId].secretKey), 64).storeSlice(signed.beginParse()).endCell();
    return bc.sendMessage({ info: { type: 'external-in', src: undefined, dest: OLD_MULTISIG, importFee: 0n }, body });
  }

  function sendV1(order: Cell) {
    const body = assembleExternalBody({
      multisig: OLD_MULTISIG, state: v1, order, rootOwnerId: SENDER,
      files: FILE_SIGNERS.map((ownerId) => signOrderToFile({ multisig: OLD_MULTISIG, walletId: v1.walletId, order, ownerId, secretKey: v1Keys[ownerId].secretKey })),
      signRoot: (hash) => sign(hash, v1Keys[SENDER].secretKey),
    });
    return bc.sendMessage({ info: { type: 'external-in', src: undefined, dest: OLD_MULTISIG, importFee: 0n }, body });
  }

  // Gas the multisig spends before SETGASLIMIT, its accept, which must fit the gas credit of an external message.
  async function preAcceptGas(body: Promise<unknown>) {
    bc.verbosity = { print: false, blockchainLogs: false, vmLogs: 'vm_logs_gas', debugLogs: false };
    try {
      const res = await body as { transactions: { vmLogs: string }[] };
      const lines = res.transactions[0].vmLogs.split('\n');
      const accept = lines.findIndex((l) => l.includes('execute SETGASLIMIT'));
      const remaining = lines.slice(0, accept).reverse().find((l) => l.startsWith('gas remaining:'));
      if (accept < 0 || !remaining) throw new Error('no SETGASLIMIT in the multisig run');
      return { res, gas: V1_GAS_CREDIT - Number(remaining.split(':')[1]) };
    } finally {
      bc.verbosity = { print: false, blockchainLogs: false, vmLogs: 'none', debugLogs: false };
    }
  }

  async function queryState(order: Cell): Promise<number> {
    const { stackReader } = await (await bc.getContract(OLD_MULTISIG)).get('get_query_state', [{ type: 'int', value: orderQueryId(order) }]);
    return stackReader.readNumber();
  }

  async function restoreAt(state: BlockchainSnapshot, now: number) {
    await bc.loadFrom(state);
    bc.now = now;
  }

  beforeAll(async () => {
    jest.spyOn(global, 'fetch').mockImplementation(() => { throw new Error('this suite never reads the network'); });
    bc = await Blockchain.create({ config: Cell.fromBase64(snapshot.config) });
    for (const [raw, acc] of Object.entries(snapshot.accounts)) {
      const address = Address.parseRaw(raw);
      await bc.setShardAccount(address, createShardAccount({
        address, balance: BigInt(acc.balance), code: Cell.fromBase64(acc.code), data: Cell.fromBase64(acc.data),
      }));
    }
    poolAtFork = await readPool();
    controllers = await discoverControllers(POOL, poolAtFork, snapshotLoader(snapshot));

    // The owner keys are not ours: the code, the 3 of 4 rule and the pending queries stay, the four keys are swapped.
    const live = parseMultisigV1Data(await dataOf(OLD_MULTISIG));
    livePending = live.pendingQueries;
    v1Keys = [...live.owners.keys()].map((i) => keyPairFromSeed(Buffer.alloc(32, i + 1)));
    v1 = { ...live, owners: new Map(v1Keys.map((kp, i) => [i, kp.publicKey])) };
    const msCode = Cell.fromBase64(snapshot.accounts[OLD_MULTISIG.toRawString()].code);
    const liveBalance = BigInt(snapshot.accounts[OLD_MULTISIG.toRawString()].balance);

    // The new multisig exactly as multisig.ton.org deploys it: allow_arbitrary_order_seqno, 1 TON from the first signer.
    const orderCode = fixtureCode('multisig-v2/Order.compiled.json');
    const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
    libs.set(BigInt(`0x${orderCode.hash().toString('hex')}`), orderCode);
    bc.libs = beginCell().storeDictDirect(libs).endCell();
    signers = Array.from({ length: V2_SIGNERS }, (_, i) => new Address(0, Buffer.alloc(32, 0x60 + i)));
    const signersDict = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
    signers.forEach((a, i) => signersDict.set(i, a));
    const v2Init = {
      code: fixtureCode('multisig-v2/Multisig.compiled.json'),
      data: beginCell().storeUint(0, 256).storeUint(V2_THRESHOLD, 8).storeRef(beginCell().storeDictDirect(signersDict).endCell())
        .storeUint(V2_SIGNERS, 8).storeDict(null).storeBit(true).endCell(),
    };
    V2 = contractAddress(0, v2Init);
    bc.now = at('2026-12-01T12:00:00+01:00');
    await send(signers[0], V2, UI_DEPLOY_VALUE, new Cell(), v2Init);
    governorAtDeploy = await accountOf(V2);
    await send(signers[0], V2, toNano('0.1'), new Cell());
    bc.now = BUILT_AT;
    const expectedSigners = [...signers.slice(3), ...signers.slice(0, 3)];
    governor = describeNewGovernor(await accountOf(V2), { threshold: V2_THRESHOLD, signers: expectedSigners });

    roleKeys = {
      halter: keyPairFromSeed(Buffer.alloc(32, 113)).publicKey,
      approver: keyPairFromSeed(Buffer.alloc(32, 114)).publicKey,
      interestManager: keyPairFromSeed(Buffer.alloc(32, 115)).publicKey,
    };
    params = {
      pool: POOL,
      oldMultisig: OLD_MULTISIG,
      walletId: v1.walletId,
      newGovernor: V2,
      newHalter: walletV4(roleKeys.halter).address,
      newApprover: walletV4(roleKeys.approver).address,
      newInterestManager: walletV4(roleKeys.interestManager).address,
      migrationAt: T,
      sendNowFrom: SEND_NOW_FROM,
      sendNowExpiresAt: SEND_NOW_EXPIRES_AT,
      heldExpiresAt: HELD_EXPIRES_AT,
      nonceBase: 1,
      previousRoles: { governor: poolAtFork.roles.governor, halter: poolAtFork.roles.halter, approver: poolAtFork.roles.approver },
      controllers,
      restoreRolesCode: await compileRestoreRoles(),
      controllerValue: CONTROLLER_MESSAGE_VALUE,
    };
    checkSchedule(params, BUILT_AT);
    checkRoleKey('NEW_HALTER', params.newHalter, roleKeys.halter.toString('hex'));
    checkRoleKey('NEW_APPROVER', params.newApprover, roleKeys.approver.toString('hex'));
    checkRoleKey('NEW_INTEREST_MANAGER', params.newInterestManager, roleKeys.interestManager.toString('hex'));
    built = buildMigrationFiles(params);
    assertFreshQueryIds(built, livePending);

    // Every order this suite sends is the one run() wrote from the env, so a role it wires to the wrong field fails the emulation.
    inputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'governance-plan-input-'));
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'governance-plan-'));
    const forkedFile = path.join(inputDir, 'snapshot.json');
    fs.writeFileSync(forkedFile, JSON.stringify({ ...snapshot, takenAt: BUILT_AT, accounts: { ...snapshot.accounts, [V2.toRawString()]: await accountOf(V2) } }));
    const signersFile = path.join(inputDir, 'signers.json');
    fs.writeFileSync(signersFile, JSON.stringify(expectedSigners.map(String)));
    const roleEnv = (name: string, key: Buffer) => ({ [name]: walletV4(key).address.toString(), [`${name}_PUBKEY`]: key.toString('hex') });
    await run({
      ...PLAN_ENV,
      SNAPSHOT: forkedFile,
      OUT_DIR: outDir,
      NEW_GOVERNOR: V2.toString(),
      ...roleEnv('NEW_HALTER', roleKeys.halter),
      ...roleEnv('NEW_APPROVER', roleKeys.approver),
      ...roleEnv('NEW_INTEREST_MANAGER', roleKeys.interestManager),
      EXPECTED_V2_SIGNERS: signersFile,
      NONCE_BASE: '1',
      CONTROLLER_VALUE: '0.5',
    }, BUILT_AT, (line) => runLog.push(...line.split('\n')));
    files = new Map(built.map((f) => [f.file, { ...f, cell: Cell.fromBoc(fs.readFileSync(path.join(outDir, f.file)))[0] }]));
    uiActions = packArbitraryOrderAsTheUi(printed('Destination Address'), printed('GRAM Amount'), printed('Order BOC'));
    const funding = multisigFunding(built, liveBalance);
    await bc.setShardAccount(OLD_MULTISIG, createShardAccount({
      address: OLD_MULTISIG, balance: liveBalance + funding.topUp, code: msCode, data: packMultisigV1Data(v1, live.pendingQueries),
    }));

    bc.now = at('2026-12-03T10:00:00+01:00');
    sudoOrder = multisigV2OrderAddress(V2, SUDO_ORDER_SEQNO);
    const created = await send(signers[0], V2, UI_NEW_ORDER_VALUE, v2NewOrderBody(uiActions, SUDO_ORDER_SEQNO, 0, bc.now + 30 * 86400));
    expectTx(created.transactions).toHaveTransaction({ from: V2, to: sudoOrder, deploy: true, success: true });
    for (const [signer, when] of [[1, '2026-12-04T12:00:00+01:00'], [2, '2026-12-05T10:00:00+01:00'], [3, '2026-12-05T12:00:00+01:00']] as const) {
      bc.now = at(when);
      await approve(signer);
    }
    beforeSaturday = bc.snapshot();
  }, 120_000);

  afterAll(() => {
    jest.restoreAllMocks();
    for (const d of [inputDir, outDir]) if (d) fs.rmSync(d, { recursive: true, force: true });
  });

  it('a new multisig deployed with exactly 1 TON falls short of it by its own deploy fee, so the script wants it topped up', () => {
    expect(BigInt(governorAtDeploy.balance)).toBeLessThan(MIN_V2_BALANCE);
    expect(() => describeNewGovernor(governorAtDeploy, { threshold: V2_THRESHOLD, signers })).toThrow(/SUDO needs at least 1: send it 0\.0000\d+ TON more/);
    expect(governor).toMatchObject({ threshold: 5, signersNum: 8, allowArbitraryOrderSeqno: true, expectedIndexOf: [5, 6, 7, 0, 1, 2, 3, 4] });
  });

  it('run() on the forked state writes, byte for byte, what buildMigrationFiles gives for the plan with these roles', () => {
    expect(fs.readdirSync(outDir).sort()).toEqual([...built.map((f) => f.file), 'manifest.json'].sort());
    for (const f of built) expect([f.file, files.get(f.file)!.cell.hash().toString('hex')]).toEqual([f.file, f.cell.hash().toString('hex')]);
  });

  it('run() prints T, the T-86400 deadline and both last sends in UTC and CET, and SUDO as three fields multisig.ton.org packs into SUDO.boc', () => {
    expect(runLog).toEqual(expect.arrayContaining([
      'Switch time T:                           2026-12-07T08:00:00Z = 1796630400 = Mon 07.12 09:00:00 CET',
      'IM must execute strictly before T-86400: 2026-12-06T08:00:00Z = Sun 06.12 09:00:00 CET (the pool wants more than 24h before T)',
      'IM, S1..S4 expire:                       2026-12-06T08:00:00Z, last send = expiry - 3600 = 2026-12-06T07:00:00Z = Sun 06.12 08:00:00 CET',
      'GOV, Rollback expire:                    2026-12-18T00:00:00Z, last send = expiry - 3600 = 2026-12-17T23:00:00Z = Fri 18.12 00:00:00 CET',
      expect.stringMatching(/^The new multisig must hold at least 1 TON before the 5th approval of SUDO \(it holds 1\.\d+ TON in this snapshot\)$/),
      '  expires        2026-12-06T08:00:00Z (nonce 1), last send = expiry - 3600 = 2026-12-06T07:00:00Z for a new query; '
        + 'one already pending on chain is still completed up to the expiry',
      '  expires        2026-12-18T00:00:00Z (nonce 7), last send = expiry - 3600 = 2026-12-17T23:00:00Z for a new query; '
        + 'one already pending on chain is still completed up to the expiry',
    ]));
    expect([printed('Destination Address'), printed('GRAM Amount')]).toEqual(['EQD2_4d91M4TVbEBVyBF8J1UwpMJc361LKVCz6bBlffMW05o', '0.5']);
    expect(uiActions.hash().toString('hex')).toBe(cell('SUDO.boc').hash().toString('hex'));
  });

  it('the files are IM, GOV, S1..S4 by validator address, Rollback and SUDO, with the query ids and send windows of the plan', () => {
    expect([...files.keys()]).toEqual(['IM.boc', 'GOV.boc', 'S1.boc', 'S2.boc', 'S3.boc', 'S4.boc', 'Rollback.boc', 'SUDO.boc']);
    const query = (expireAt: number, nonce: number) => (BigInt(expireAt) << 32n) | BigInt(nonce);
    expect(['IM.boc', 'GOV.boc', 'S1.boc', 'S2.boc', 'S3.boc', 'S4.boc', 'Rollback.boc'].map((f) => orderQueryId(cell(f)))).toEqual([
      query(SEND_NOW_EXPIRES_AT, 1), query(HELD_EXPIRES_AT, 2),
      ...[3, 4, 5, 6].map((n) => query(SEND_NOW_EXPIRES_AT, n)), query(HELD_EXPIRES_AT, 7),
    ]);
    for (const [name, f] of files) expect([name, decodeBoc(f.cell, { walletId: v1.walletId }).problems]).toEqual([name, []]);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({
      dryRun: false, governorChecked: true, migrationAt: T, newGovernorState: { threshold: 5, signersNum: 8, allowArbitraryOrderSeqno: true },
      newGovernor: V2.toString(), newHalter: params.newHalter.toString(), newApprover: params.newApprover.toString(),
      newInterestManager: params.newInterestManager.toString(),
      previousRoles: { governor: OLD_MULTISIG.toString(), halter: poolAtFork.roles.halter.toString(), approver: poolAtFork.roles.approver.toString() },
    });
    for (const f of manifest.files) expect([f.file, f.hash]).toEqual([f.file, files.get(f.file)!.cell.hash().toString('hex')]);
    const sFiles = manifest.files.filter((f: { file: string }) => /^S\d\.boc$/.test(f.file));
    const validators = sFiles.map((f: { validator: string }) => Address.parse(f.validator).toRawString());
    expect(validators).toEqual([...validators].sort());
    expect(new Set(validators).size).toBe(4);
    for (const f of sFiles) {
      const own = controllers.filter((c) => c.validator.equals(Address.parse(f.validator)));
      expect(f.controllers.map((c: { address: string }) => c.address)).toEqual(own.sort((a, b) => a.controllerId - b.controllerId).map((c) => c.address.toString()));
    }
    expect(files.get('IM.boc')!.when).toBe('send Sat 05.12 16:34:00 CET or later, last send Sun 06.12 08:00:00 CET. '
      + 'Send it as one message carrying every signature. The last send binds the last signature of an IM already pending on chain too: '
      + 'the multisig would complete that until Sun 06.12 09:00:00 CET, while the pool refuses prepare from Sun 06.12 09:00:00 CET on '
      + 'and still replaces the interest manager');
    for (const n of [1, 2, 3, 4]) expect(files.get(`S${n}.boc`)!.when).toBe('send Sat 05.12 16:34:00 CET or later, last send Sun 06.12 08:00:00 CET');
    expect(files.get('GOV.boc')!.when).toMatch(/Send not before Mon 07\.12 09:05:00 CET, and only once decodeOrder\.ts --pool before-gov passes: governor_update_after == 1796630400 and chain time past T; last send Fri 18\.12 00:00:00 CET$/);
    expect(files.get('Rollback.boc')!.when).toContain('Send only while decodeOrder.ts --pool after-gov passes: GOV is on chain and the old multisig is still sudoer');
    expect(manifest.files.find((f: { file: string }) => f.file === 'GOV.boc').lastSend).toBe('2026-12-17T23:00:00Z');

    const draft = buildMigrationFiles({ ...params, draft: true });
    expect(draft.map((f) => f.file)).toEqual([...files.keys()].map((f) => `DRAFT-${f}`));
    writeMigrationFiles(inputDir, draft, { ...params, draft: true });
    expect(JSON.parse(fs.readFileSync(path.join(inputDir, 'DRAFT-manifest.json'), 'utf8'))).toMatchObject({ dryRun: true, governorChecked: false });
  });

  it('refuses a file whose query id is the one the live multisig already holds', () => {
    const [held] = pendingQueryIds(livePending);
    expect(pendingQueryIds(livePending)).toEqual([0x6a2e71ff00000000n]);
    const clash = buildOrder([{ to: POOL, value: POOL_MESSAGE_VALUE, body: setSudoerBody(null) }], Number(held >> 32n), Number(held & 0xffffffffn));
    expect(() => assertFreshQueryIds([...files.values(), { ...files.get('IM.boc')!, cell: clash }], livePending)).toThrow(/raise NONCE_BASE/);
  });

  it('SUDO created on Thursday holds 4 of 5 approvals by Saturday, and the decoder warns that the next one executes it', async () => {
    await restoreAt(beforeSaturday, at('2026-12-05T13:00:00+01:00'));
    const order = decodeV2OrderData(await dataOf(sudoOrder));
    expect(order.actions.actionsHash).toBe(cell('SUDO.boc').hash().toString('hex'));
    expect([order.approvedBy, order.threshold, order.executed]).toEqual([[0, 1, 2, 3], 5, false]);
    expect(liveV2OrderFindings(order, parseMultisigV2Data(await dataOf(V2)), bc.now!)).toEqual({
      problems: [], warnings: ['4 of 5 approvals: the NEXT approval executes the order at once'],
    });
  });

  it('Saturday after 16:34 CET: IM arms T and replaces the interest manager, S1..S4 make the new multisig sudoer of all eight old controllers', async () => {
    await restoreAt(beforeSaturday, SEND_NOW_FROM + 60);
    const im = await sendV1(cell('IM.boc'));
    expectTx(im.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.governor.prepare_governance_migration, success: true });
    expectTx(im.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.governor.set_roles, success: true });
    const { roles } = await readPool();
    expect(roles.governorUpdateAfter).toBe(T);
    expect(roles.interestManager.equals(params.newInterestManager)).toBe(true);
    for (const n of [1, 2, 3, 4]) {
      const res = await sendV1(cell(`S${n}.boc`));
      for (const c of files.get(`S${n}.boc`)!.controllers!) {
        expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: c.address, op: Op.governor.set_sudoer, success: true });
      }
    }
    for (const c of controllers) {
      const now = parseControllerData(c.address, await dataOf(c.address));
      expect([c.address.toString(), now.sudoer?.toString(), now.sudoerSetAt]).toEqual([c.address.toString(), V2.toString(), bc.now]);
    }
    afterSaturday = bc.snapshot();
  });

  it('IM and S1..S4 are accepted at their last send, Sun 06.12 08:00:00 CET, and refused with exit 41 a second later', async () => {
    const last = at('2026-12-06T08:00:00+01:00');
    expect(lastSend(SEND_NOW_EXPIRES_AT)).toBe(last);
    await restoreAt(beforeSaturday, last);
    for (const name of ['IM.boc', 'S1.boc', 'S2.boc', 'S3.boc', 'S4.boc']) {
      const res = await sendV1(cell(name));
      expectTx(res.transactions).toHaveTransaction({ on: OLD_MULTISIG, success: true, outMessagesCount: 2 });
      expectTx(res.transactions).not.toHaveTransaction({ from: OLD_MULTISIG, success: false });
    }
    expect((await readPool()).roles.governorUpdateAfter).toBe(T);
    await restoreAt(beforeSaturday, last + 1);
    for (const name of ['IM.boc', 'S1.boc', 'S2.boc', 'S3.boc', 'S4.boc']) await expect(sendV1(cell(name))).rejects.toThrow(/Exit code: 41/);
  });

  it('a NEW IM after its last send is refused whole, 41 before its expiry and 33 after, and the pool keeps its interest manager', async () => {
    for (const [now, exit] of [[T - GOVERNOR_QUARANTINE - 1, 41], [T - GOVERNOR_QUARANTINE + 5, 33]] as const) {
      await restoreAt(beforeSaturday, now);
      await expect(sendV1(cell('IM.boc'))).rejects.toThrow(`Exit code: ${exit}`);
      const { roles } = await readPool();
      expect([roles.governorUpdateAfter, roles.interestManager.toString()]).toEqual([poolAtFork.roles.governorUpdateAfter, poolAtFork.roles.interestManager.toString()]);
    }
  });

  it('an IM already pending on chain is still completed after its last send: by the last send it arms T, at its expiry second it runs half', async () => {
    await restoreAt(beforeSaturday, SEND_NOW_FROM + 360);
    for (const owner of [0, 1]) await sendRootOnly(owner, cell('IM.boc'));
    expect(await queryState(cell('IM.boc'))).toBe(0);
    const pending = bc.snapshot();

    bc.now = lastSend(SEND_NOW_EXPIRES_AT);
    await sendRootOnly(3, cell('IM.boc'));
    expect([(await readPool()).roles.governorUpdateAfter, await queryState(cell('IM.boc'))]).toEqual([T, -1]);

    await restoreAt(pending, SEND_NOW_EXPIRES_AT);
    expect(SEND_NOW_EXPIRES_AT).toBe(T - GOVERNOR_QUARANTINE);
    const late = await sendRootOnly(3, cell('IM.boc'));
    expectTx(late.transactions).toHaveTransaction({
      from: OLD_MULTISIG, to: POOL, op: Op.governor.prepare_governance_migration, success: false, exitCode: Errors.governor_update_too_soon,
    });
    expectTx(late.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.governor.set_roles, success: true });
    const { roles } = await readPool();
    expect([roles.governorUpdateAfter, roles.interestManager.toString(), await queryState(cell('IM.boc'))])
      .toEqual([poolAtFork.roles.governorUpdateAfter, params.newInterestManager.toString(), -1]);

    await restoreAt(pending, SEND_NOW_EXPIRES_AT + 1);
    await expect(sendRootOnly(3, cell('IM.boc'))).rejects.toThrow('Exit code: 33');
  });

  it('S files take CONTROLLER_VALUE only in 0.2..1 TON, and 0.2 TON is enough for both controllers to take the new sudoer', async () => {
    for (const value of [CONTROLLER_VALUE_MIN - 1n, CONTROLLER_VALUE_MAX + 1n]) {
      expect(() => buildMigrationFiles({ ...params, controllerValue: value })).toThrow(/CONTROLLER_VALUE \S+ TON is outside 0\.2\.\.1 TON/);
    }
    const lean = buildMigrationFiles({ ...params, controllerValue: CONTROLLER_VALUE_MIN }).find((f) => f.file === 'S1.boc')!;
    expect(decodeBoc(lean.cell).problems).toEqual([]);
    await restoreAt(beforeSaturday, SEND_NOW_FROM + 60);
    const res = await sendV1(lean.cell);
    for (const c of lean.controllers!) {
      expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: c.address, op: Op.governor.set_sudoer, success: true });
      expect(parseControllerData(c.address, await dataOf(c.address)).sudoer?.equals(V2)).toBe(true);
    }
  });

  it('GOV at exactly T is spent by the multisig and refused by the pool, which the pool check names beforehand', async () => {
    await restoreAt(afterSaturday, T);
    expect(poolStageProblems('before-gov', (await readPool()).roles, plan(), T)).toEqual([expect.stringMatching(/is not after T/)]);
    const res = await sendV1(cell('GOV.boc'));
    expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: false, exitCode: Errors.governor_update_not_matured });
    expect(await queryState(cell('GOV.boc'))).toBe(-1);
    expect((await readPool()).roles.governor.equals(OLD_MULTISIG)).toBe(true);
  });

  it('GOV goes through at T+1, on Thu 10.12 and at its last send 17.12 23:00:00Z; it is refused with exit 41 a second later and with 33 after expiry', async () => {
    for (const now of [T + 1, at('2026-12-10T10:00:00+01:00'), at('2026-12-17T23:00:00Z')]) {
      await restoreAt(afterSaturday, now);
      expect(poolStageProblems('before-gov', (await readPool()).roles, plan(), now)).toEqual([]);
      const res = await sendV1(cell('GOV.boc'));
      expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.governor.set_roles, success: true });
      expect((await readPool()).roles.governor.equals(V2)).toBe(true);
    }
    expect(lastSend(HELD_EXPIRES_AT)).toBe(at('2026-12-17T23:00:00Z'));
    for (const [now, exit] of [[at('2026-12-17T23:00:01Z'), 41], [at('2026-12-18T00:00:01Z'), 33]] as const) {
      await restoreAt(afterSaturday, now);
      await expect(sendV1(cell('GOV.boc'))).rejects.toThrow(`Exit code: ${exit}`);
    }
  });

  it('GOV at 09:05 CET hands governor, halter and approver over, and the pool check says after-gov', async () => {
    await restoreAt(afterSaturday, T + 300);
    poolBeforeGov = await accountOf(POOL);
    await sendV1(cell('GOV.boc'));
    const { roles } = await readPool();
    expect(poolStageProblems('after-gov', roles, plan(), bc.now!)).toEqual([]);
    expect(poolStageProblems('after-sudo', roles, plan(), bc.now!)).toEqual([expect.stringMatching(/sudoer is still/)]);
    expect(roles.sudoer!.equals(OLD_MULTISIG)).toBe(true);
    expect(roles.interestManager.equals(params.newInterestManager)).toBe(true);
    afterGov = bc.snapshot();
  });

  it('Rollback after GOV gives governor, halter and approver back and keeps the new interest manager, up to its last send', async () => {
    for (const now of [T + 3 * 3600, at('2026-12-17T23:00:00Z')]) {
      await restoreAt(afterGov, now);
      const res = await sendV1(cell('Rollback.boc'));
      expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: true });
      const { roles } = await readPool();
      expect([roles.governor, roles.halter, roles.approver, roles.interestManager, roles.sudoer].map(String))
        .toEqual([OLD_MULTISIG, poolAtFork.roles.halter, poolAtFork.roles.approver, params.newInterestManager, OLD_MULTISIG].map(String));
    }
    await restoreAt(afterGov, at('2026-12-17T23:00:01Z'));
    await expect(sendV1(cell('Rollback.boc'))).rejects.toThrow('Exit code: 41');
  });

  it('a Rollback left pending by a plain Sign & send after GOV is completed by the next owner up to its expiry: '
    + 'the roles come back and every other byte of the pool stays', async () => {
    for (const completeAt of [T + 3 * 3600 + 60, HELD_EXPIRES_AT]) {
      await restoreAt(afterGov, T + 3 * 3600);
      await sendRootOnly(0, cell('Rollback.boc'));
      expect(await queryState(cell('Rollback.boc'))).toBe(0);
      bc.now = completeAt;
      const { res, gas } = await preAcceptGas(sendV1(cell('Rollback.boc')));
      expect(gas).toBeLessThan(V1_GAS_CREDIT);
      expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: true });
      expect(await queryState(cell('Rollback.boc'))).toBe(-1);
      // GOV spent the armed switch time; apart from that the pool is what it was right before GOV.
      const pool = await accountOf(POOL);
      expect(pool.code).toBe(poolBeforeGov.code);
      expect(Cell.fromBase64(pool.data).hash().toString('hex'))
        .toBe(withGovernorUpdateAfter(Cell.fromBase64(poolBeforeGov.data), 0xffffffffffff).hash().toString('hex'));
      const { roles } = parsePoolData(Cell.fromBase64(pool.data));
      expect([roles.governor, roles.halter, roles.approver].map(String))
        .toEqual([poolAtFork.roles.governor, poolAtFork.roles.halter, poolAtFork.roles.approver].map(String));
    }
    await restoreAt(afterGov, T + 3 * 3600);
    await sendRootOnly(0, cell('Rollback.boc'));
    bc.now = HELD_EXPIRES_AT + 1;
    await expect(sendV1(cell('Rollback.boc'))).rejects.toThrow('Exit code: 33');
    expect(files.get('Rollback.boc')!.when).not.toContain('plain "Sign & send"');
  });

  it('three plain Sign & send of Rollback complete it too, with IM, S1..S4 and a pending GOV still in the multisig', async () => {
    await restoreAt(afterSaturday, SEND_NOW_FROM + 120);
    const poolBefore = await accountOf(POOL);
    await sendRootOnly(0, cell('GOV.boc'));
    await sendRootOnly(0, cell('Rollback.boc'));
    await sendRootOnly(1, cell('Rollback.boc'));
    const ascending = (ids: bigint[]) => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(ascending(pendingQueryIds(parseMultisigV1Data(await dataOf(OLD_MULTISIG)).pendingQueries)))
      .toEqual(ascending(['IM.boc', 'S1.boc', 'S2.boc', 'S3.boc', 'S4.boc', 'GOV.boc', 'Rollback.boc'].map((f) => orderQueryId(cell(f)))));
    const { res, gas } = await preAcceptGas(sendRootOnly(3, cell('Rollback.boc')));
    expect(gas).toBeLessThan(V1_GAS_CREDIT);
    expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: true });
    expect([await queryState(cell('Rollback.boc')), await queryState(cell('GOV.boc'))]).toEqual([-1, 0]);
    expect(await accountOf(POOL)).toMatchObject({ code: poolBefore.code, data: poolBefore.data });
  });

  it('a 5th SUDO approval before GOV spends the order for nothing: the old multisig stays sudoer', async () => {
    await restoreAt(afterSaturday, at('2026-12-06T12:00:00+01:00'));
    const res = await approve(4);
    expectTx(res.transactions).toHaveTransaction({ from: V2, to: POOL, op: Op.governor.set_sudoer, success: false, exitCode: Errors.wrong_sender });
    const order = decodeV2OrderData(await dataOf(sudoOrder));
    expect(order.executed).toBe(true);
    expect((await readPool()).roles.sudoer!.equals(OLD_MULTISIG)).toBe(true);
    expect(liveV2OrderFindings(order, parseMultisigV2Data(await dataOf(V2)), bc.now!).problems).toEqual([expect.stringMatching(/^executed = yes/)]);
  });

  it('SUDO after GOV: the 5th approval leaves the pool with no sudoer, and Rollback is refused from then on', async () => {
    await restoreAt(afterGov, T + 600);
    expect((await bc.getContract(V2)).balance).toBeGreaterThanOrEqual(MIN_V2_BALANCE);
    const res = await approve(4);
    expectTx(res.transactions).toHaveTransaction({ from: V2, to: POOL, op: Op.governor.set_sudoer, success: true });
    const { roles } = await readPool();
    expect(roles.sudoer).toBeNull();
    expect(poolStageProblems('after-sudo', roles, plan(), bc.now!)).toEqual([]);
    expect(poolStageProblems('after-gov', roles, plan(), bc.now!)).toEqual([expect.stringMatching(/Rollback can no longer execute/)]);

    bc.now = T + 1200;
    const rollback = await sendV1(cell('Rollback.boc'));
    expectTx(rollback.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: false, exitCode: Errors.wrong_sender });
    expect((await readPool()).roles.governor.equals(V2)).toBe(true);
  });
});

// Multisig.packOrder of multisig.ton.org for its "Arbitrary order" form, copied rather than taken from the builder:
// this is what the browser of the signer who creates SUDO makes of the three printed fields.
function packArbitraryOrderAsTheUi(destination: string, amount: string, orderBoc: string): Cell {
  const message = beginCell().store(storeMessageRelaxed({
    info: {
      type: 'internal', ihrDisabled: false, bounce: true, bounced: false, dest: Address.parseFriendly(destination).address,
      value: { coins: toNano(amount) }, ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0,
    },
    body: Cell.fromBase64(orderBoc),
  })).endCell();
  const actions = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Cell());
  actions.set(0, beginCell().storeUint(0xf1381e5b, 32).storeUint(SendMode.PAY_GAS_SEPARATELY, 8).storeRef(message).endCell());
  return beginCell().storeDictDirect(actions).endCell();
}

function fixtureCode(name: string): Cell {
  const json = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')) as { hex: string };
  return Cell.fromBoc(Buffer.from(json.hex, 'hex'))[0];
}
