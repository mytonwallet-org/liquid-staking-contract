import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Blockchain, createShardAccount } from '@ton/sandbox';
import { Address, Cell, Dictionary, beginCell, contractAddress, internal, storeMessageRelaxed, toNano } from '@ton/core';
import { KeyPair, keyPairFromSeed, sign } from '@ton/crypto';
import { flattenTransaction } from '@ton/test-utils';
import { expectTx } from './expectTx';
import { withGovernorUpdateAfter } from './poolData';
import { Errors, Op } from '../PoolConstants';
import {
  ELECTOR,
  GOVERNOR_QUARANTINE,
  POOL_MESSAGE_VALUE,
  SUDOER_QUARANTINE,
  buildOrder,
  controllerInit,
  prepareGovernanceMigrationBody,
  restoreRolesAfterUpgrade,
  setSudoerBody,
  sudoRecoverStakeBody,
  sudoSendMessageBody,
  sudoUpgradeBody,
  v2NewOrderBody,
  v2OrderActions,
} from '../wrappers/GovernanceMigration';
import {
  ControllerState,
  PoolState,
  Snapshot,
  discoverControllers,
  fetchAccount,
  loadOrTakeSnapshot,
  parseControllerData,
  parsePoolData,
  snapshotLoader,
} from '../wrappers/MainnetSnapshot';
import {
  MULTISIG_V1_CODE_HASH,
  MultisigV1State,
  assembleExternalBody,
  orderQueryId,
  packMultisigV1Data,
  parseMultisigV1Data,
  signOrderToFile,
} from '../wrappers/MultisigV1';
import {
  MULTISIG_V2_CODE_HASH,
  MULTISIG_V2_ORDER_CODE_HASH,
  decodeBoc,
  decodeV2OrderData,
  multisigV2OrderAddress,
} from '../wrappers/OrderDecoder';
import { compileRestoreRoles } from '../wrappers/RollbackRoles';
import { HashSigner, walletV4 } from '../wrappers/KmsWallet';
import { WalletAccount, runKmsWallet } from '../scripts/kmsWallet';
import { MigrationParams, OLD_MULTISIG, POOL, buildMigrationFiles, checkSchedule, multisigFunding, writeMigrationFiles } from '../scripts/governanceMigration';

const LIVE_CONTROLLERS = [
  'Ef83fzfgGCb9yY4FBXDCPm36k2JWKBBvMezOee3arWeFhChZ',
  'Ef92uQFrMkwVPlti_qV-mS5FOkZDVsevDO7QLf8VhmhC5t4G',
  'Ef-jWsXzKj7YsM2gyYjZtm4ZFnIy1X1knbDiK9U6uGf9sMFo',
  'Ef_ipTL3uP2mC9WpmJ3pppWxLLaaS7v3wcGcyeTPuAHOaJ7W',
  'Ef8uWHmq2-BsU8q984j_JqDwtZv7SCY2bTz5eBT5GrNeAcHX',
  'Ef8S77rXFmgqImDq0Om9jiyFEXVX6nAgPiqstBOhGKMxVyk6',
  'Ef9haCN08QWiZC11yWJroO8-Sjnb4zlx1hX9J7SatGSUkJN-',
  'Ef_0SUFt8GbIizmxCWdposjm1Hhhirfyvi3cunFqKz0sqNDH',
];
const LIVE_LOAN_REQUEST = { minLoan: toNano('1000000'), maxLoan: toNano('2930000'), maxInterest: 15938 };
const VALIDATOR_WITHDRAWAL_OP = 0x30026327;
const BORROWING_REQUEST_IN_CLOSED_ROUND = 0xf104;
const COLLATERAL = toNano('3100');
const MYTONCTRL_DEPLOY_VALUE = toNano('1');
const SPARE_CONTROLLER_ID = 7;
const V2_NEW_ORDER_VALUE = toNano('0.2');
const V2_APPROVE_VALUE = toNano('0.1');
const V2_SIGNERS = 6;
const V2_THRESHOLD = 4;
// Sasha, Sergey and Tolya by their slots in the old multisig; Sergey sends, the other two sign into files.
const FILE_SIGNERS = [1, 3];
const SENDER = 2;

const RUN = process.env.RUN_MAINNET_FORK === '1';
if (!RUN) console.warn('SKIPPING GovernanceMigration suite - set RUN_MAINNET_FORK=1 to fork mainnet state');
const describeIfReady = RUN ? describe : describe.skip;

type Rounds = { since: number; until: number; electedFor: number; startBefore: number; endBefore: number; heldFor: number };

describeIfReady('Governance migration v1 multisig -> multisig v2 (forked mainnet state, real code of both)', () => {
  let bc: Blockchain;
  let snapshot: Snapshot;
  let liveConfig: Cell;
  let rounds: Rounds;
  let round = 0;
  let poolAtFork: PoolState;
  let controllersAtFork: ControllerState[];
  let v1: MultisigV1State;
  let v1Keys: KeyPair[];
  let V2: Address;
  let newHalter: Address;
  let newApprover: Address;
  let halterSigner: HashSigner;
  let approverSigner: HashSigner;
  let newInterestManager: Address;
  let migrationAt: number;
  let params: MigrationParams;
  let ordersDir: string;
  let adHocNonce = 1000;
  let dataBeforeOrder2: Cell;
  let liveMultisigBalance: bigint;
  let funding: ReturnType<typeof multisigFunding>;
  const preDeployed = new Set<string>();

  const order = (file: string) => Cell.fromBoc(fs.readFileSync(path.join(ordersDir, file)))[0];
  const dataOf = async (a: Address) => {
    const state = (await bc.getContract(a)).account.account?.storage.state;
    if (state?.type !== 'active' || !state.state.data) throw new Error(`${a} is not active`);
    return state.state.data;
  };
  const codeOf = async (a: Address) => {
    const state = (await bc.getContract(a)).account.account?.storage.state;
    if (state?.type !== 'active' || !state.state.code) throw new Error(`${a} is not active`);
    return state.state.code;
  };
  const balanceOf = async (a: Address) => (await bc.getContract(a)).balance;
  const readPool = async () => parsePoolData(await dataOf(POOL));
  const readController = async (a: Address) => parseControllerData(a, await dataOf(a));
  const header = (op: number, queryId: number | bigint = 1) => beginCell().storeUint(op, 32).storeUint(queryId, 64).endCell();
  const send = (from: Address, to: Address, value: bigint, body: Cell, bounce = true) => bc.sendMessage(internalFrom(from, to, value, body, bounce));

  // The owners sign into files, the files are read back, and one external message carries the quorum.
  async function sendV1(o: Cell, files: number[] = FILE_SIGNERS, sender: number = SENDER) {
    const written = files.map((ownerId) => {
      const file = path.join(ordersDir, `signature-${orderQueryId(o)}-owner-${ownerId}.json`);
      fs.writeFileSync(file, JSON.stringify(signOrderToFile({
        multisig: OLD_MULTISIG, walletId: v1.walletId, order: o, ownerId, secretKey: v1Keys[ownerId].secretKey,
      }), null, 2));
      return file;
    });
    const body = assembleExternalBody({
      multisig: OLD_MULTISIG, state: v1, order: o, rootOwnerId: sender,
      files: written.map((file) => JSON.parse(fs.readFileSync(file, 'utf8'))),
      signRoot: (hash) => sign(hash, v1Keys[sender].secretKey),
    });
    return bc.sendMessage({ info: { type: 'external-in', src: undefined, dest: OLD_MULTISIG, importFee: 0n }, body });
  }

  async function queryState(queryId: bigint): Promise<number> {
    const { stackReader } = await (await bc.getContract(OLD_MULTISIG)).get('get_query_state', [{ type: 'int', value: queryId }]);
    return stackReader.readNumber();
  }

  async function setMultisigBalance(balance: bigint) {
    await bc.setShardAccount(OLD_MULTISIG, createShardAccount({
      address: OLD_MULTISIG, balance, code: await codeOf(OLD_MULTISIG), data: await dataOf(OLD_MULTISIG),
    }));
  }

  const adHocV1 = (to: Address, body: Cell) =>
    sendV1(buildOrder([{ to, value: POOL_MESSAGE_VALUE, body }], bc.now! + 2 * 86400, adHocNonce++));

  async function readV2() {
    const s = (await dataOf(V2)).beginParse();
    const nextOrderSeqno = s.loadUintBig(256);
    const threshold = s.loadUint(8);
    const signers = Dictionary.loadDirect(Dictionary.Keys.Uint(8), Dictionary.Values.Address(), s.loadRef()).values();
    return { nextOrderSeqno, threshold, signers };
  }

  // The way multisig.ton.org drives an order: the first signer creates it, the rest approve by a comment transfer.
  async function executeV2(actions: Cell) {
    const { nextOrderSeqno, threshold, signers } = await readV2();
    const orderAddress = multisigV2OrderAddress(V2, nextOrderSeqno);
    const created = await send(signers[0], V2, V2_NEW_ORDER_VALUE, v2NewOrderBody(actions, nextOrderSeqno, 0, bc.now! + 30 * 86400));
    expectTx(created.transactions).toHaveTransaction({ from: V2, to: orderAddress, deploy: true, success: true });
    let last = created;
    for (let i = 1; i < threshold; i++) {
      expect(decodeV2OrderData(await dataOf(orderAddress)).executed).toBe(false);
      last = await send(signers[i], orderAddress, V2_APPROVE_VALUE, beginCell().storeUint(0, 32).storeStringTail('approve').endCell());
      expectTx(last.transactions).toHaveTransaction({ from: signers[i], to: orderAddress, success: true });
    }
    expectTx(last.transactions).toHaveTransaction({ from: orderAddress, to: V2, success: true });
    return { res: last, orderAddress };
  }

  const v2Order = (to: Address, body: Cell, value = POOL_MESSAGE_VALUE) => executeV2(v2OrderActions([{ to, value, body }]));

  const readWalletAccount = async (a: Address): Promise<WalletAccount> => {
    const c = await bc.getContract(a);
    const state = c.accountState;
    return state?.type === 'active'
      ? { balance: c.balance, code: state.state.code ?? undefined, data: state.state.data ?? undefined }
      : { balance: c.balance };
  };
  let walletFiles = 0;
  async function kmsWalletFile(signer: HashSigner, argv: string[]) {
    const lines: string[] = [];
    const file = path.join(ordersDir, `wallet-message-${walletFiles++}.boc`);
    await runKmsWallet([...argv, '--out', file], { signer, readAccount: readWalletAccount, now: () => bc.now!, log: (l) => lines.push(l) });
    return { message: Cell.fromBoc(fs.readFileSync(file))[0], text: lines.join('\n') };
  }

  const windowOf = (k: number) => [rounds.until + k * rounds.electedFor - rounds.startBefore, rounds.until + k * rounds.electedFor - rounds.endBefore];
  function setRound(k: number) {
    round = k;
    bc.setConfig(withValidatorSetRound(liveConfig, k));
  }

  // Puts the chain into the first election window that is still ahead, with the validator set of that round.
  function enterNextElectionWindow() {
    let k = round + 1;
    while (windowOf(k)[1] <= bc.now! + 600) k++;
    setRound(k);
    bc.now = Math.max(bc.now!, windowOf(k)[0] + 1);
  }

  async function poolControllerAddress(controllerId: number, validator: Address): Promise<Address> {
    const { stackReader } = await (await bc.getContract(POOL)).get('get_controller_address', [
      { type: 'int', value: BigInt(controllerId) },
      { type: 'slice', cell: beginCell().storeAddress(validator).endCell() },
    ]);
    return stackReader.readAddress();
  }

  const loanRequest = () => beginCell()
    .storeUint(Op.controller.send_request_loan, 32)
    .storeUint(bc.now!, 64)
    .storeCoins(LIVE_LOAN_REQUEST.minLoan)
    .storeCoins(LIVE_LOAN_REQUEST.maxLoan)
    .storeUint(LIVE_LOAN_REQUEST.maxInterest, 24)
    .endCell();

  beforeAll(async () => {
    // A FORK_SNAPSHOT path that does not exist yet takes a fresh mainnet snapshot there; the fixture is read as is.
    snapshot = await loadOrTakeSnapshot(process.env.FORK_SNAPSHOT ?? path.join(__dirname, 'fixtures', 'mainnet-snapshot.json'), POOL, [OLD_MULTISIG]);
    liveConfig = Cell.fromBase64(snapshot.config);
    rounds = readRounds(liveConfig);
    bc = await Blockchain.create({ config: liveConfig });
    bc.now = snapshot.takenAt;
    for (const [raw, acc] of Object.entries(snapshot.accounts)) {
      const address = Address.parseRaw(raw);
      await bc.setShardAccount(address, createShardAccount({
        address, balance: BigInt(acc.balance), code: Cell.fromBase64(acc.code), data: Cell.fromBase64(acc.data),
      }));
    }
    poolAtFork = await readPool();
    controllersAtFork = await discoverControllers(POOL, poolAtFork, snapshotLoader(snapshot));

    // The real owner keys are not ours: the code, the 3-of-4 rule and the rest of the state stay, the four keys are swapped.
    const live = parseMultisigV1Data(await dataOf(OLD_MULTISIG));
    v1Keys = [...live.owners.keys()].map((i) => keyPairFromSeed(Buffer.alloc(32, i + 1)));
    v1 = { ...live, owners: new Map(v1Keys.map((kp, i) => [i, kp.publicKey])) };
    liveMultisigBalance = await balanceOf(OLD_MULTISIG);
    await bc.setShardAccount(OLD_MULTISIG, createShardAccount({
      address: OLD_MULTISIG, balance: liveMultisigBalance, code: await codeOf(OLD_MULTISIG),
      data: packMultisigV1Data(v1, live.pendingQueries),
    }));

    const v2Code = fixtureCode('multisig-v2/Multisig.compiled.json');
    const v2OrderCode = fixtureCode('multisig-v2/Order.compiled.json');
    const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
    libs.set(BigInt(`0x${v2OrderCode.hash().toString('hex')}`), v2OrderCode);
    bc.libs = beginCell().storeDictDirect(libs).endCell();
    const signers = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
    for (let i = 0; i < V2_SIGNERS; i++) signers.set(i, (await bc.treasury(`v2-signer-${i}`)).address);
    const v2Init = {
      code: v2Code,
      data: beginCell()
        .storeUint(0, 256)
        .storeUint(V2_THRESHOLD, 8)
        .storeRef(beginCell().storeDictDirect(signers).endCell())
        .storeUint(V2_SIGNERS, 8)
        .storeDict(null)
        .storeBit(false)
        .endCell(),
    };
    V2 = contractAddress(0, v2Init);
    const deployer = await bc.treasury('v2-deployer');
    await deployer.send({ to: V2, value: toNano('5'), init: v2Init });

    // Both role wallets are v4R2 with the key behind the interface the KMS adapter implements; here the key is local.
    halterSigner = localSigner(42);
    approverSigner = localSigner(41);
    newHalter = walletV4(await halterSigner.publicKey()).address;
    newApprover = walletV4(await approverSigner.publicKey()).address;
    for (const wallet of [newHalter, newApprover]) await deployer.send({ to: wallet, value: toNano('20'), bounce: false });
    newInterestManager = (await bc.treasury('new-interest-manager')).address;
    migrationAt = bc.now + GOVERNOR_QUARANTINE + 2 * 3600;

    params = {
      pool: POOL,
      oldMultisig: OLD_MULTISIG,
      walletId: v1.walletId,
      newGovernor: V2,
      newHalter,
      newApprover,
      newInterestManager,
      migrationAt,
      sendNowExpiresAt: migrationAt - GOVERNOR_QUARANTINE,
      heldExpiresAt: migrationAt + 10 * 86400,
      nonceBase: 1,
      previousRoles: { governor: poolAtFork.roles.governor, halter: poolAtFork.roles.halter, approver: poolAtFork.roles.approver },
      controllers: controllersAtFork,
      restoreRolesCode: await compileRestoreRoles(),
      controllerValue: POOL_MESSAGE_VALUE,
    };
    checkSchedule(params, bc.now);
    ordersDir = fs.mkdtempSync(path.join(os.tmpdir(), 'governance-migration-'));
    const files = buildMigrationFiles(params);
    writeMigrationFiles(ordersDir, files, params);
    funding = multisigFunding(files, liveMultisigBalance);
    // The main path runs on the top-up the script asks for plus 5 TON for the extra orders the tests themselves send.
    await setMultisigBalance(liveMultisigBalance + funding.topUp + toNano('5'));
  }, 180_000);

  afterAll(() => {
    if (ordersDir) fs.rmSync(ordersDir, { recursive: true, force: true });
  });

  it('starts from the live state: real code of both multisigs, the old one is governor and sudoer', async () => {
    expect((await codeOf(OLD_MULTISIG)).hash().toString('hex')).toBe(MULTISIG_V1_CODE_HASH);
    expect((await codeOf(V2)).hash().toString('hex')).toBe(MULTISIG_V2_CODE_HASH);
    expect(fixtureCode('multisig-v2/Order.compiled.json').hash().toString('hex')).toBe(MULTISIG_V2_ORDER_CODE_HASH);
    expect([v1.n, v1.k]).toEqual([4, 3]);
    expect(poolAtFork.roles.sudoer!.equals(OLD_MULTISIG)).toBe(true);
    expect(poolAtFork.roles.sudoerSetAt).toBe(0);
    expect(poolAtFork.roles.governor.equals(OLD_MULTISIG)).toBe(true);
    expect(controllersAtFork.map((c) => c.address.toString()).sort()).toEqual([...LIVE_CONTROLLERS].sort());
    for (const c of controllersAtFork) expect(c.governor.equals(OLD_MULTISIG)).toBe(true);
  });

  it('every file the script wrote passes the decoder and is of a kind the decoder knows', () => {
    const files = fs.readdirSync(ordersDir).filter((f) => f.endsWith('.boc')).sort();
    expect(files).toEqual(['GOV.boc', 'IM.boc', 'Rollback.boc', 'S1.boc', 'S2.boc', 'S3.boc', 'S4.boc', 'SUDO.boc']);
    for (const file of files) {
      const decoded = decodeBoc(order(file), { walletId: v1.walletId });
      expect(decoded.kind).toBe(file === 'SUDO.boc' ? 'multisig-v2-actions' : 'multisig-v1-order');
      expect(decoded.problems).toEqual([]);
      if (decoded.kind === 'multisig-v1-order') expect(decoded.messages.map((m) => m.mode)).toEqual(decoded.messages.map(() => 3));
    }
  });

  it('the script names what the old multisig is short of: the live balance does not cover the orders', () => {
    expect(funding.sends).toBe(toNano('6'));
    expect(funding.required).toBe(toNano('6.5'));
    expect(liveMultisigBalance).toBeLessThan(funding.sends);
    expect(funding.topUp).toBe(funding.required - liveMultisigBalance);
  });

  it('without that top-up GOV is spent for nothing: the multisig marks it executed and sends no message', async () => {
    const before = bc.snapshot();
    await setMultisigBalance(liveMultisigBalance);
    await sendV1(order('IM.boc'));
    for (const n of [1, 2, 3, 4]) await sendV1(order(`S${n}.boc`));
    bc.now = migrationAt + 60;
    const o = order('GOV.boc');
    const res = await sendV1(o);
    expectTx(res.transactions).toHaveTransaction({ on: OLD_MULTISIG, success: true, exitCode: 0, outMessagesCount: 0 });
    expect(res.transactions).toHaveLength(1);
    expect(await queryState(orderQueryId(o))).toBe(-1);
    expect((await readPool()).roles.governor.equals(OLD_MULTISIG)).toBe(true);
    await bc.loadFrom(before);
    bc.now = snapshot.takenAt;
  });

  it('with exactly that top-up every order leaves the multisig, the rollback included', async () => {
    const before = bc.snapshot();
    await setMultisigBalance(liveMultisigBalance + funding.topUp);
    const leaves = async (file: string, messages: number) => {
      const res = await sendV1(order(file));
      expectTx(res.transactions).toHaveTransaction({ on: OLD_MULTISIG, success: true, outMessagesCount: messages });
      expect(res.transactions.filter((tx) => tx.inMessage?.info.src?.toString() === OLD_MULTISIG.toString() && tx.description.type === 'generic' && tx.description.aborted)).toHaveLength(0);
    };
    await leaves('IM.boc', 2);
    for (const n of [1, 2, 3, 4]) await leaves(`S${n}.boc`, 2);
    bc.now = migrationAt + 60;
    await leaves('GOV.boc', 1);
    expect((await readPool()).roles.governor.equals(V2)).toBe(true);
    await leaves('Rollback.boc', 1);
    expect((await readPool()).roles.governor.equals(OLD_MULTISIG)).toBe(true);
    await bc.loadFrom(before);
    bc.now = snapshot.takenAt;
  });

  it('a switch time inside the 24h quarantine is rejected by the pool', async () => {
    const res = await adHocV1(POOL, prepareGovernanceMigrationBody(bc.now! + 3600));
    expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: false, exitCode: Errors.governor_update_too_soon });
  });

  it('IM: three signatures from files in one message arm the switch time and replace the interest manager', async () => {
    const o = order('IM.boc');
    expect(await queryState(orderQueryId(o))).toBe(0);
    const res = await sendV1(o);
    expectTx(res.transactions).toHaveTransaction({ on: OLD_MULTISIG, success: true, outMessagesCount: 2 });
    expect(res.transactions.filter((tx) => tx.inMessage?.info.type === 'external-in')).toHaveLength(1);
    expect(await queryState(orderQueryId(o))).toBe(-1);

    const { roles } = await readPool();
    expect(roles.governorUpdateAfter).toBe(migrationAt);
    expect(roles.interestManager.equals(newInterestManager)).toBe(true);
    expect(roles.governor.equals(OLD_MULTISIG)).toBe(true);
    expect(roles.halter.equals(poolAtFork.roles.halter)).toBe(true);
    expect(roles.approver.equals(poolAtFork.roles.approver)).toBe(true);
  });

  it('two signatures are not a quorum: the multisig only stores the order', async () => {
    const o = buildOrder([{ to: POOL, value: POOL_MESSAGE_VALUE, body: prepareGovernanceMigrationBody(migrationAt + 1) }], bc.now! + 2 * 86400, adHocNonce++);
    const body = assembleExternalBody({
      multisig: OLD_MULTISIG, state: { ...v1, k: 2 }, order: o, rootOwnerId: SENDER,
      files: [signOrderToFile({ multisig: OLD_MULTISIG, walletId: v1.walletId, order: o, ownerId: 1, secretKey: v1Keys[1].secretKey })],
      signRoot: (hash) => sign(hash, v1Keys[SENDER].secretKey),
    });
    const res = await bc.sendMessage({ info: { type: 'external-in', src: undefined, dest: OLD_MULTISIG, importFee: 0n }, body });
    expectTx(res.transactions).toHaveTransaction({ on: OLD_MULTISIG, success: true, outMessagesCount: 0 });
    expect(await queryState(orderQueryId(o))).toBe(0);
    expect((await readPool()).roles.governorUpdateAfter).toBe(migrationAt);
  });

  it('S1 to S4 make the new multisig sudoer of all eight old controllers', async () => {
    let worstFee = 0n;
    for (const n of [1, 2, 3, 4]) {
      const res = await sendV1(order(`S${n}.boc`));
      expectTx(res.transactions).toHaveTransaction({ on: OLD_MULTISIG, success: true, outMessagesCount: 2 });
      for (const tx of res.transactions) {
        if (tx.inMessage?.info.src?.toString() === OLD_MULTISIG.toString()) worstFee = tx.totalFees.coins > worstFee ? tx.totalFees.coins : worstFee;
      }
    }
    for (const before of controllersAtFork) {
      const c = await readController(before.address);
      expect(c.sudoer?.equals(V2)).toBe(true);
      expect(c.sudoerSetAt).toBe(bc.now);
      expect(c.governor.equals(OLD_MULTISIG)).toBe(true);
      expect(plain({ ...c, sudoer: null, sudoerSetAt: 0 })).toEqual(plain({ ...before, sudoer: null, sudoerSetAt: 0 }));
    }
    expect(worstFee).toBeGreaterThan(0n);
    console.log(`controller set_sudoer: worst fee ${worstFee} nanoTON of ${params.controllerValue} attached`);
    expect(params.controllerValue).toBeGreaterThan(worstFee * 3n);
  });

  it('sudo of the new multisig on an old controller stays closed for 24h after it was granted', async () => {
    const target = controllersAtFork[0].address;
    const ping = sudoSendMessageBody(1, beginCell().store(storeMessageRelaxed(internal({ to: V2, value: toNano('0.01') }))).endCell());
    const early = await v2Order(target, ping);
    expectTx(early.res.transactions).toHaveTransaction({ from: V2, to: target, success: false, exitCode: Errors.sudoer.quarantine });
  });

  it('half of the validators deploy and approve their new controllers before the switch', async () => {
    const roles = { governor: V2, approver: newApprover, halter: newHalter };
    for (const validator of distinctValidators(controllersAtFork).slice(2)) {
      for (const controllerId of [0, 1]) {
        const { init, address } = controllerInit(poolAtFork.controllerCode, controllerId, validator, POOL, roles);
        const deploy = await bc.sendMessage({ ...internalFrom(validator, address, toNano('2'), header(Op.controller.top_up)), init });
        expectTx(deploy.transactions).toHaveTransaction({ from: validator, to: address, deploy: true, success: true });
        await send(newApprover, address, toNano('0.1'), header(Op.controller.approve));
        expect((await readController(address)).approved).toBe(true);
        preDeployed.add(address.toRawString());
      }
    }
    expect(preDeployed.size).toBe(4);
  });

  it('a rollback order sent by mistake before the switch leaves the pool data as it is', async () => {
    const before = bc.snapshot();
    const now = bc.now;
    const data = await dataOf(POOL);
    const res = await sendV1(order('Rollback.boc'));
    expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: true });
    expect((await dataOf(POOL)).hash().toString('hex')).toBe(data.hash().toString('hex'));
    await bc.loadFrom(before);
    bc.now = now;
  });

  it('a third signature of GOV that reaches the chain before the switch time burns the order', async () => {
    const before = bc.snapshot();
    const o = order('GOV.boc');
    expect(bc.now!).toBeLessThan(migrationAt);
    const early = await sendV1(o);
    expectTx(early.transactions).toHaveTransaction({ on: OLD_MULTISIG, success: true, outMessagesCount: 1 });
    expectTx(early.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: false, exitCode: Errors.governor_update_not_matured });
    expect((await readPool()).roles.governor.equals(OLD_MULTISIG)).toBe(true);
    expect(await queryState(orderQueryId(o))).toBe(-1);

    bc.now = migrationAt + 60;
    await expect(sendV1(o)).rejects.toThrow(/Exit code: 35/);
    await expect(sendV1(o, [0, 1], 3)).rejects.toThrow(/Exit code: 35/);
    expect((await readPool()).roles.governor.equals(OLD_MULTISIG)).toBe(true);
    await bc.loadFrom(before);
    bc.now = snapshot.takenAt;
  });

  it('GOV after the switch time hands governor, halter and approver over', async () => {
    bc.now = migrationAt + 60;
    dataBeforeOrder2 = await dataOf(POOL);
    const res = await sendV1(order('GOV.boc'));
    expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: true });

    const { roles } = await readPool();
    expect(roles.governor.equals(V2)).toBe(true);
    expect(roles.halter.equals(newHalter)).toBe(true);
    expect(roles.approver.equals(newApprover)).toBe(true);
    expect(roles.interestManager.equals(newInterestManager)).toBe(true);
    expect(roles.sudoer!.equals(OLD_MULTISIG)).toBe(true);
    expect(roles.governorUpdateAfter).toBe(0xffffffffffff);
  });

  it('the rollback order gives governor, halter and approver back while the old multisig is still sudoer', async () => {
    const afterOrder2 = bc.snapshot();
    const codeBefore = await codeOf(POOL);
    const res = await sendV1(order('Rollback.boc'));
    expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: true, outMessagesCount: 0 });

    const { roles } = await readPool();
    expect(roles.governor.equals(OLD_MULTISIG)).toBe(true);
    expect(roles.halter.equals(poolAtFork.roles.halter)).toBe(true);
    expect(roles.approver.equals(poolAtFork.roles.approver)).toBe(true);
    expect(roles.interestManager.equals(newInterestManager)).toBe(true);
    expect(roles.sudoer!.equals(OLD_MULTISIG)).toBe(true);
    expect((await codeOf(POOL)).hash().equals(codeBefore.hash())).toBe(true);
    // GOV spent the armed switch time; apart from that the pool data is what it was before GOV.
    expect((await dataOf(POOL)).hash().toString('hex')).toBe(withGovernorUpdateAfter(dataBeforeOrder2, 0xffffffffffff).hash().toString('hex'));
    for (const c of controllersAtFork) {
      expect((await poolControllerAddress(c.controllerId, c.validator)).equals(c.address)).toBe(true);
    }
    const governed = await adHocV1(POOL, prepareGovernanceMigrationBody(bc.now! + GOVERNOR_QUARANTINE + 3600));
    expectTx(governed.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: true });

    // On mainnet halter and approver are one address, so the slots are also checked with three different ones.
    const [g, h, a] = [1, 2, 3].map((n) => new Address(0, Buffer.alloc(32, 0xb0 + n)));
    const distinct = await adHocV1(POOL, sudoUpgradeBody(restoreRolesAfterUpgrade(params.restoreRolesCode, { governor: g, halter: h, approver: a })));
    expectTx(distinct.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: true });
    const slots = (await readPool()).roles;
    expect([slots.governor, slots.halter, slots.approver].map(String)).toEqual([g, h, a].map(String));
    await bc.loadFrom(afterOrder2);
    bc.now = migrationAt + 60;
  });

  it('the first order of the new multisig, taken from the file, revokes the old multisig as sudoer', async () => {
    const ping = sudoSendMessageBody(1, beginCell().store(storeMessageRelaxed(internal({ to: OLD_MULTISIG, value: toNano('0.01') }))).endCell());
    const stillSudo = await adHocV1(POOL, ping);
    expectTx(stillSudo.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: true });

    const actions = order('SUDO.boc');
    const { res, orderAddress } = await executeV2(actions);
    expectTx(res.transactions).toHaveTransaction({ from: V2, to: POOL, op: Op.governor.set_sudoer, success: true });
    const onChain = decodeV2OrderData(await dataOf(orderAddress));
    expect(onChain.actions.actionsHash).toBe(actions.hash().toString('hex'));
    expect(onChain.multisig.equals(V2)).toBe(true);
    expect(onChain.problems).toEqual([]);
    expect(onChain.executed).toBe(true);
    expect(onChain.approvedBy).toEqual([0, 1, 2, 3]);

    const { roles } = await readPool();
    expect(roles.sudoer).toBeNull();
    expect(roles.governor.equals(V2)).toBe(true);
    const noSudo = await adHocV1(POOL, ping);
    expectTx(noSudo.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: false, exitCode: Errors.wrong_sender });
  });

  it('after the revoke the rollback order is dead: the pool refuses it and the roles stay', async () => {
    const res = await sendV1(order('Rollback.boc'));
    expectTx(res.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, op: Op.sudo.upgrade, success: false, exitCode: Errors.wrong_sender });
    const { roles } = await readPool();
    expect(roles.governor.equals(V2)).toBe(true);
    expect(roles.halter.equals(newHalter)).toBe(true);
    expect(roles.approver.equals(newApprover)).toBe(true);
  });

  it('the old multisig can no longer govern the pool, the new one can', async () => {
    const body = beginCell().storeUint(Op.governor.set_governance_fee, 32).storeUint(1, 64).storeUint(155 << 8, 24).endCell();
    const old = await adHocV1(POOL, body);
    expectTx(old.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: POOL, success: false, exitCode: Errors.wrong_sender });
    const fresh = await v2Order(POOL, body);
    expectTx(fresh.res.transactions).toHaveTransaction({ from: V2, to: POOL, success: true });
  });

  it('the new multisig can name itself sudoer when an upgrade is due, and that sudo opens 24h later', async () => {
    const before = bc.snapshot();
    const now = bc.now!;
    const ping = sudoSendMessageBody(1, beginCell().store(storeMessageRelaxed(internal({ to: V2, value: toNano('0.01') }))).endCell());
    const grant = await v2Order(POOL, setSudoerBody(V2));
    expectTx(grant.res.transactions).toHaveTransaction({ from: V2, to: POOL, success: true });
    const early = await v2Order(POOL, ping);
    expectTx(early.res.transactions).toHaveTransaction({ from: V2, to: POOL, success: false, exitCode: Errors.sudoer.quarantine });
    bc.now = now + SUDOER_QUARANTINE + 1;
    const late = await v2Order(POOL, ping);
    expectTx(late.res.transactions).toHaveTransaction({ from: V2, to: POOL, success: true });
    await bc.loadFrom(before);
    bc.now = now;
  });

  it('the pool no longer recognises the old controllers, so each validator gets controllers under the new roles', async () => {
    let matchedPreDeployed = 0;
    for (const old of controllersAtFork) {
      const expected = await poolControllerAddress(old.controllerId, old.validator);
      expect(expected.equals(old.address)).toBe(false);
      if (preDeployed.has(expected.toRawString())) {
        expect((await readController(expected)).approved).toBe(true);
        // mytonctrl deploys through the pool anyway: for a controller that already exists it must be a plain top-up.
        const stateBefore = plain(await readController(expected));
        const again = await send(old.validator, POOL, toNano('1'), beginCell()
          .storeUint(Op.pool.deploy_controller, 32).storeUint(1, 64).storeUint(old.controllerId, 32).endCell());
        expectTx(again.transactions).toHaveTransaction({ from: POOL, to: expected, op: Op.controller.top_up, deploy: false, success: true });
        expect(plain(await readController(expected))).toEqual(stateBefore);
        matchedPreDeployed++;
        continue;
      }
      const deploy = await send(old.validator, POOL, MYTONCTRL_DEPLOY_VALUE, mytonctrlDeployRequest(old.controllerId));
      expectTx(deploy.transactions).toHaveTransaction({ from: POOL, to: expected, deploy: true, success: true });
      const fresh = await readController(expected);
      expect(fresh.governor.equals(V2)).toBe(true);
      expect(fresh.approver.equals(newApprover)).toBe(true);
      expect(fresh.halter.equals(newHalter)).toBe(true);
      expect(fresh.approved).toBe(false);

      const byOld = await send(poolAtFork.roles.approver, expected, toNano('0.1'), header(Op.controller.approve));
      expectTx(byOld.transactions).toHaveTransaction({ from: poolAtFork.roles.approver, to: expected, success: false });
      await send(newApprover, expected, toNano('0.1'), header(Op.controller.approve));
      expect((await readController(expected)).approved).toBe(true);
    }
    expect(matchedPreDeployed).toBe(4);
  });

  it('update_controllers of mytonctrl after the switch: both deploy requests reach approved controllers as plain top-ups', async () => {
    const validator = distinctValidators(controllersAtFork).slice(2)[0];
    const poolData = (await dataOf(POOL)).hash().toString('hex');
    for (const controllerId of [0, 1]) {
      const controller = await poolControllerAddress(controllerId, validator);
      expect(preDeployed.has(controller.toRawString())).toBe(true);
      // mytonctrl asks the pool through the legacy get-method and keeps what it answers as the address to check.
      const legacy = (await (await bc.getContract(POOL)).get('get_controller_address_legacy', [
        { type: 'int', value: BigInt(controllerId) },
        { type: 'int', value: BigInt(validator.workChain) },
        { type: 'int', value: BigInt(`0x${validator.hash.toString('hex')}`) },
      ])).stackReader;
      expect(new Address(legacy.readNumber(), Buffer.from(legacy.readBigNumber().toString(16).padStart(64, '0'), 'hex')).equals(controller)).toBe(true);
      const before = {
        state: plain(await readController(controller)),
        data: (await dataOf(controller)).hash().toString('hex'),
        code: (await codeOf(controller)).hash().toString('hex'),
        balance: await balanceOf(controller),
      };
      expect(before.state).toMatchObject({ approved: true });

      const res = await send(validator, POOL, MYTONCTRL_DEPLOY_VALUE, mytonctrlDeployRequest(controllerId));
      expect(res.transactions).toHaveLength(2);
      expectTx(res.transactions).toHaveTransaction({ from: validator, to: POOL, op: Op.pool.deploy_controller, success: true, outMessagesCount: 1 });
      expectTx(res.transactions).toHaveTransaction({
        from: POOL, to: controller, op: Op.controller.top_up, initCode: poolAtFork.controllerCode, deploy: false, success: true, outMessagesCount: 0,
      });

      expect(plain(await readController(controller))).toEqual(before.state);
      expect((await dataOf(controller)).hash().toString('hex')).toBe(before.data);
      expect((await codeOf(controller)).hash().toString('hex')).toBe(before.code);
      // The rest is the price of carrying the controller code to the masterchain once more.
      const gained = (await balanceOf(controller)) - before.balance;
      console.log(`mytonctrl deploy request for an existing controller ${controllerId}: ${gained} nanoTON of ${MYTONCTRL_DEPLOY_VALUE} reach it`);
      expect(gained).toBeGreaterThan(toNano('0.5'));
      expect(gained).toBeLessThan(MYTONCTRL_DEPLOY_VALUE);
    }
    expect((await dataOf(POOL)).hash().toString('hex')).toBe(poolData);
  });

  it('a halted pool bounces the deploy request of mytonctrl and the controller stays as it was', async () => {
    const before = bc.snapshot();
    const now = bc.now;
    const validator = distinctValidators(controllersAtFork).slice(2)[0];
    const controller = await poolControllerAddress(0, validator);
    const state = plain(await readController(controller));
    const balance = await balanceOf(controller);

    const halt = await send(newHalter, POOL, toNano('0.1'), header(Op.halter.halt));
    expectTx(halt.transactions).toHaveTransaction({ from: newHalter, to: POOL, success: true });
    const res = await send(validator, POOL, MYTONCTRL_DEPLOY_VALUE, mytonctrlDeployRequest(0));
    expectTx(res.transactions).toHaveTransaction({ from: validator, to: POOL, success: false, exitCode: Errors.halted });
    expectTx(res.transactions).toHaveTransaction({ from: POOL, to: validator, inMessageBounced: true });
    expectTx(res.transactions).not.toHaveTransaction({ to: controller });
    expect(plain(await readController(controller))).toEqual(state);
    expect(await balanceOf(controller)).toBe(balance);

    await bc.loadFrom(before);
    bc.now = now;
  });

  it('the approver wallet approves a new controller with the file the script writes, its first message deploying the wallet', async () => {
    const validator = distinctValidators(controllersAtFork)[0];
    const controller = await poolControllerAddress(SPARE_CONTROLLER_ID, validator);
    await send(validator, POOL, toNano('2'), beginCell()
      .storeUint(Op.pool.deploy_controller, 32).storeUint(1, 64).storeUint(SPARE_CONTROLLER_ID, 32).endCell());
    expect((await readController(controller)).approved).toBe(false);

    const { message, text } = await kmsWalletFile(approverSigner, ['approve', controller.toString()]);
    expect(text).toContain(`controller ${SPARE_CONTROLLER_ID} of validator ${validator}, approved false`);
    expect(text).toContain(`Its governor is ${V2}`);
    expect(text).not.toContain('not the current roles of the pool');
    expect((await readController(controller)).approved).toBe(false);

    const res = await bc.sendMessage(message);
    expectTx(res.transactions).toHaveTransaction({ on: newApprover, deploy: true, success: true, outMessagesCount: 1 });
    const approve = flattenTransaction(res.transactions.find((t) => t.inMessage?.info.dest?.toString() === controller.toString())!);
    expect(approve).toMatchObject({ op: Op.controller.approve, success: true });
    expect((await readController(controller)).approved).toBe(true);
    console.log(`approve of a controller: fee ${approve.totalFees} nanoTON of ${approve.value} attached`);
    expect(approve.value!).toBeGreaterThan(approve.totalFees! * 3n);
  });

  it('the script refuses an approve or a halt that the target would bounce: wrong role, old controller, foreign pool', async () => {
    const mine = await poolControllerAddress(SPARE_CONTROLLER_ID, distinctValidators(controllersAtFork)[0]);
    const old = controllersAtFork[0].address;
    await expect(kmsWalletFile(approverSigner, ['approve', old.toString()])).rejects.toThrow(`The approver of ${old} is ${poolAtFork.roles.approver}`);
    await expect(kmsWalletFile(halterSigner, ['approve', mine.toString()])).rejects.toThrow(`The approver of ${mine} is ${newApprover}`);
    await expect(kmsWalletFile(approverSigner, ['halt', POOL.toString()])).rejects.toThrow(`The halter of the pool is ${newHalter}`);
    await expect(kmsWalletFile(approverSigner, ['halt', mine.toString()])).rejects.toThrow(`The halter of ${mine} is ${newHalter}`);
    await expect(kmsWalletFile(approverSigner, ['approve', mine.toString(), '--pool', V2.toString()])).rejects.toThrow(`${V2} does not hold pool data`);
    await expect(kmsWalletFile(approverSigner, ['approve', POOL.toString()])).rejects.toThrow(/does not hold controller data|is not a controller of pool|belongs to pool/);
  });

  it('the script refuses an account that only carries the data of a controller: the address must be the one the pool derives', async () => {
    const mine = await poolControllerAddress(SPARE_CONTROLLER_ID, distinctValidators(controllersAtFork)[0]);
    const impostor = (await bc.treasury('impostor')).address;
    await bc.setShardAccount(impostor, createShardAccount({
      address: impostor, balance: toNano('5'), code: beginCell().storeUint(0xff00, 16).endCell(), data: await dataOf(mine),
    }));
    await expect(kmsWalletFile(approverSigner, ['approve', impostor.toString()])).rejects.toThrow(`is not a controller of pool ${POOL}: its data describes ${mine}`);
    await expect(kmsWalletFile(halterSigner, ['halt', impostor.toString()])).rejects.toThrow('is not a controller of pool');

    const foreignPool = (await bc.treasury('foreign-pool')).address;
    const c = await readController(mine);
    const foreign = controllerInit(poolAtFork.controllerCode, 0, c.validator, foreignPool, { governor: V2, approver: newApprover, halter: newHalter });
    await bc.setShardAccount(foreign.address, createShardAccount({ address: foreign.address, balance: toNano('5'), code: foreign.init.code, data: foreign.init.data }));
    await expect(kmsWalletFile(halterSigner, ['halt', foreign.address.toString()])).rejects.toThrow(`belongs to pool ${foreignPool}`);
  });

  it('the script refuses a value the controller would burn without a bounce, and takes one inside its bounds', async () => {
    const mine = await poolControllerAddress(SPARE_CONTROLLER_ID, distinctValidators(controllersAtFork)[0]);
    for (const value of ['0.05', '0.19', '1.5', '0']) {
      await expect(kmsWalletFile(halterSigner, ['halt', mine.toString(), '--value', value])).rejects.toThrow(/--value (takes 0.2 to 1 TON|must be above zero)/);
    }
    const { text } = await kmsWalletFile(halterSigner, ['halt', mine.toString(), '--value', '0.25']);
    expect(text).toContain('0.25 TON, mode 3');
  });

  it('the halter wallet halts a controller and then the pool with files the script writes', async () => {
    const before = bc.snapshot();
    const now = bc.now;
    const controller = await poolControllerAddress(SPARE_CONTROLLER_ID, distinctValidators(controllersAtFork)[0]);

    const first = await kmsWalletFile(halterSigner, ['halt', controller.toString()]);
    expect(first.text).toContain('seqno 0');
    const onController = await bc.sendMessage(first.message);
    expectTx(onController.transactions).toHaveTransaction({ from: newHalter, to: controller, op: Op.halter.halt, success: true });
    expect((await readController(controller)).halted).toBe(true);

    expect((await readPool()).halted).toBe(false);
    const second = await kmsWalletFile(halterSigner, ['halt', POOL.toString()]);
    expect(second.text).toContain('seqno 1');
    expect(second.text).toContain(`Target: the pool ${POOL}`);
    const onPool = await bc.sendMessage(second.message);
    expectTx(onPool.transactions).toHaveTransaction({ from: newHalter, to: POOL, op: Op.halter.halt, success: true });
    expect((await readPool()).halted).toBe(true);

    await bc.loadFrom(before);
    bc.now = now;
  });

  describe('window 1: the controllers due this round return their loans, new controllers borrow', () => {
    let due: ControllerState[];
    let stuck: ControllerState;
    let borrower: Address;
    let borrowerValidator: Address;

    beforeAll(async () => {
      due = poolAtFork.previousBorrowers.map((a) => controllersAtFork.find((c) => c.address.equals(a))!);
      expect(due).toHaveLength(4);
      stuck = due[due.length - 1];
      borrowerValidator = due[0].validator;
      borrower = await poolControllerAddress(1 - due[0].controllerId, borrowerValidator);
      enterNextElectionWindow();
      await forkValidatorWallet(borrowerValidator);
      await forkValidatorWallet(stuck.validator);
      // The advance of the plan: collateral is in the new controller before the window opens.
      const topUp = await send(borrowerValidator, borrower, COLLATERAL, header(Op.controller.top_up));
      expectTx(topUp.transactions).toHaveTransaction({ to: borrower, success: true });
    });

    async function forkValidatorWallet(validator: Address) {
      const acc = snapshot.accounts[validator.toRawString()] ?? await fetchAccount(validator);
      await bc.setShardAccount(validator, createShardAccount({
        address: validator, balance: BigInt(acc.balance), code: Cell.fromBase64(acc.code), data: Cell.fromBase64(acc.data),
      }));
    }

    const electorAnswers = (to: Address, op: number, value: bigint) => send(ELECTOR, to, value, header(op), false);

    it('a sudo recover_stake sent before the stake is unfrozen halts the controller by itself', async () => {
      expect(await readController(stuck.address)).toMatchObject({ state: 3, halted: false });
      const { res } = await v2Order(stuck.address, sudoRecoverStakeBody(), toNano('2'));
      expectTx(res.transactions).toHaveTransaction({ from: V2, to: stuck.address, op: Op.sudo.send_message, success: true });
      expectTx(res.transactions).toHaveTransaction({ from: stuck.address, to: ELECTOR, op: Op.elector.recover_stake });

      await electorAnswers(stuck.address, Op.elector.recover_stake_error, toNano('1'));
      expect(await readController(stuck.address)).toMatchObject({ state: 3, halted: true, borrowed: stuck.borrowed });

      const byValidator = await sendFromWalletV1(bc, stuck.validator, stuck.address, toNano('1.04'), header(Op.controller.recover_stake, 0));
      expectTx(byValidator.transactions).toHaveTransaction({ from: stuck.validator, to: stuck.address, success: false, exitCode: Errors.halted });
    });

    it('one controller that has not returned its loan keeps every new controller from borrowing', async () => {
      for (const c of due.filter((d) => !d.address.equals(stuck.address))) {
        const repaid = await send(c.address, POOL, c.borrowed, header(Op.pool.loan_repayment));
        expectTx(repaid.transactions).toHaveTransaction({ from: c.address, to: POOL, success: true });
      }
      expect((await readPool()).previousBorrowers.map(String)).toEqual([stuck.address.toString()]);

      const blocked = await sendFromWalletV1(bc, borrowerValidator, borrower, toNano('1.01'), loanRequest());
      expectTx(blocked.transactions).toHaveTransaction({
        from: borrower, to: POOL, op: Op.pool.request_loan, success: false, exitCode: BORROWING_REQUEST_IN_CLOSED_ROUND,
      });
      expectTx(blocked.transactions).not.toHaveTransaction({ from: POOL, op: Op.controller.credit });
      expect(await readController(borrower)).toMatchObject({ state: 0, borrowed: 0n });
    });

    it('the new multisig returns the loan of the halted controller through sudo, and the loans resume', async () => {
      const { res } = await v2Order(stuck.address, sudoRecoverStakeBody(2n), toNano('2'));
      expectTx(res.transactions).toHaveTransaction({ from: stuck.address, to: ELECTOR, op: Op.elector.recover_stake });

      const payout = await electorAnswers(stuck.address, Op.elector.recover_stake_ok, stuck.borrowed + COLLATERAL);
      expectTx(payout.transactions).toHaveTransaction({
        from: stuck.address, to: POOL, op: Op.pool.loan_repayment, value: stuck.borrowed, success: true,
      });
      expect(await readController(stuck.address)).toMatchObject({ state: 0, borrowed: 0n, halted: true });
      expect((await readPool()).previousBorrowers.map(String).sort()).toEqual(poolAtFork.currentBorrowers.map(String).sort());

      const loan = await sendFromWalletV1(bc, borrowerValidator, borrower, toNano('1.01'), loanRequest());
      expectTx(loan.transactions).toHaveTransaction({ from: POOL, to: borrower, op: Op.controller.credit, success: true });
      expect((await readController(borrower)).borrowed).toBeGreaterThan(LIVE_LOAN_REQUEST.maxLoan);
    });

    it('update_controllers of mytonctrl while a new controller holds a loan leaves the loan and its state alone', async () => {
      const before = await readController(borrower);
      const dataBefore = (await dataOf(borrower)).hash().toString('hex');
      expect(before.borrowed).toBeGreaterThan(0n);
      const res = await send(borrowerValidator, POOL, MYTONCTRL_DEPLOY_VALUE, mytonctrlDeployRequest(1 - due[0].controllerId));
      expectTx(res.transactions).toHaveTransaction({
        from: POOL, to: borrower, op: Op.controller.top_up, deploy: false, success: true, outMessagesCount: 0,
      });
      expect(plain(await readController(borrower))).toEqual(plain(before));
      expect((await dataOf(borrower)).hash().toString('hex')).toBe(dataBefore);
    });

    it('the collateral left in the halted controller leaves it through sudo too', async () => {
      const withdraw = await sendFromWalletV1(bc, stuck.validator, stuck.address, toNano('1.06'), beginCell()
        .storeUint(Op.controller.withdraw_validator, 32).storeUint(bc.now!, 64).storeCoins(COLLATERAL).endCell());
      expectTx(withdraw.transactions).toHaveTransaction({ from: stuck.validator, to: stuck.address, success: false, exitCode: Errors.halted });

      const toValidator = beginCell().store(storeMessageRelaxed(internal({ to: stuck.validator, value: COLLATERAL, bounce: false }))).endCell();
      const { res } = await v2Order(stuck.address, sudoSendMessageBody(1, toValidator));
      expectTx(res.transactions).toHaveTransaction({ from: stuck.address, to: stuck.validator, value: COLLATERAL, success: true });
    });
  });

  it('window 2: a validator moves its own collateral from the old controller to the new one within one election window', async () => {
    const group = poolAtFork.currentBorrowers.map((a) => controllersAtFork.find((c) => c.address.equals(a))!);
    const busy = (await readPool()).currentBorrowers.map(String);
    let old: ControllerState | undefined;
    let fresh: Address | undefined;
    for (const c of group) {
      const candidate = await poolControllerAddress(c.controllerId, c.validator);
      if (!busy.includes(candidate.toString())) {
        old = await readController(c.address);
        fresh = candidate;
        break;
      }
    }
    if (!old || !fresh) throw new Error('no controller left to migrate');
    expect(old.state).toBe(3);
    expect(old.borrowed).toBeGreaterThan(0n);
    const validator = old.validator;
    expect((await readController(fresh)).approved).toBe(true);
    const acc = snapshot.accounts[validator.toRawString()];
    await bc.setShardAccount(validator, createShardAccount({
      address: validator, balance: BigInt(acc.balance), code: Cell.fromBase64(acc.code), data: Cell.fromBase64(acc.data),
    }));
    const walletStart = await balanceOf(validator);

    // A stake is recoverable once the validator set changed twice after it was sent and held_for plus a minute passed.
    let k = Math.max(round, (old.stakeAt - rounds.since) / rounds.electedFor + old.vsetChanges - 1);
    expect(Number.isInteger(k)).toBe(true);
    let changedAt = old.vsetChangeTime;
    for (let count = old.vsetChanges; count < 2; count++) {
      k++;
      bc.now = Math.max(bc.now!, rounds.since + k * rounds.electedFor);
      setRound(k);
      const res = await sendFromWalletV1(bc, validator, old.address, toNano('1.07'), header(Op.controller.update_validator_hash, 0));
      expectTx(res.transactions).toHaveTransaction({ from: validator, to: old.address, success: true });
      changedAt = bc.now;
    }
    const recoverableAt = Math.max(bc.now!, changedAt + rounds.heldFor + 61);
    while (Math.max(recoverableAt, windowOf(k)[0] + 1) >= windowOf(k)[1]) k++;
    setRound(k);
    bc.now = Math.max(recoverableAt, windowOf(k)[0] + 1);
    const { stackReader: requestWindow } = await (await bc.getContract(fresh)).get('request_window_time');
    expect(requestWindow.readNumber()).toBeLessThan(bc.now);
    expect(requestWindow.readNumber()).toBeGreaterThan(bc.now);

    for (const c of group.filter((g) => !g.address.equals(old!.address))) {
      const repaid = await send(c.address, POOL, c.borrowed, header(Op.pool.loan_repayment));
      expectTx(repaid.transactions).toHaveTransaction({ from: c.address, to: POOL, success: true });
    }

    const recover = await sendFromWalletV1(bc, validator, old.address, toNano('1.04'), header(Op.controller.recover_stake, 0));
    expectTx(recover.transactions).toHaveTransaction({ from: old.address, to: ELECTOR, op: Op.elector.recover_stake });
    expect((await readController(old.address)).state).toBe(4);

    const payout = await send(ELECTOR, old.address, old.borrowed + COLLATERAL, header(Op.elector.recover_stake_ok, 0), false);
    expectTx(payout.transactions).toHaveTransaction({
      from: old.address, to: POOL, op: Op.pool.loan_repayment, value: old.borrowed, success: true,
    });
    expectTx(payout.transactions).not.toHaveTransaction({ from: POOL, to: old.address });
    expect(await readController(old.address)).toMatchObject({ state: 0, borrowed: 0n });

    const byOld = await sendFromWalletV1(bc, validator, old.address, toNano('1.01'), loanRequest());
    expectTx(byOld.transactions).toHaveTransaction({
      from: old.address, to: POOL, op: Op.pool.request_loan, success: false, exitCode: Errors.wrong_sender,
    });
    expectTx(byOld.transactions).not.toHaveTransaction({ from: POOL, op: Op.controller.credit });
    expect(await readController(old.address)).toMatchObject({ state: 0, borrowed: 0n });

    const amount = (await balanceOf(old.address)) - toNano('10.1');
    const withdraw = await sendFromWalletV1(bc, validator, old.address, toNano('1.06'), beginCell()
      .storeUint(Op.controller.withdraw_validator, 32).storeUint(bc.now, 64).storeCoins(amount).endCell());
    const delivered = withdraw.transactions.map(flattenTransaction).find((tx) =>
      tx.from?.equals(old!.address) && tx.to?.equals(validator) && tx.op === VALIDATOR_WITHDRAWAL_OP && tx.success);
    expect(delivered).toBeDefined();
    const received = delivered!.value!;
    expect(received).toBeLessThanOrEqual(amount);
    expect(received).toBeGreaterThan(amount - toNano('0.1'));

    const freshBefore = await balanceOf(fresh);
    const topUp = await sendFromWalletV1(bc, validator, fresh, received, header(Op.controller.top_up, 0));
    expectTx(topUp.transactions).toHaveTransaction({ from: validator, to: fresh, value: received, success: true });
    expect((await balanceOf(fresh)) - freshBefore).toBeLessThanOrEqual(received);

    const { stackReader: need } = await (await bc.getContract(fresh)).get('required_balance_for_loan', [
      { type: 'int', value: LIVE_LOAN_REQUEST.maxLoan },
      { type: 'int', value: BigInt(LIVE_LOAN_REQUEST.maxInterest) },
    ]);
    const required = need.readBigNumber();
    expect(required).toBeLessThanOrEqual(need.readBigNumber());

    const loan = await sendFromWalletV1(bc, validator, fresh, toNano('1.01'), loanRequest());
    expectTx(loan.transactions).toHaveTransaction({ from: POOL, to: fresh, op: Op.controller.credit, success: true });
    const credited = await readController(fresh);
    expect(credited.state).toBe(0);
    expect(credited.borrowed).toBeGreaterThan(LIVE_LOAN_REQUEST.maxLoan);

    const walletSpent = walletStart - (await balanceOf(validator));
    expect(walletSpent).toBeGreaterThan(0n);
    expect(walletSpent).toBeLessThan(toNano('10'));
  });

  it('the old halter can still halt an old controller, and only its old governor could lift that', async () => {
    const target = controllersAtFork[0];
    const halted = await send(target.halter, target.address, toNano('0.1'), header(Op.halter.halt));
    expectTx(halted.transactions).toHaveTransaction({ from: target.halter, to: target.address, success: true });
    expect((await readController(target.address)).halted).toBe(true);
    const byNew = await v2Order(target.address, header(Op.governor.unhalt));
    expectTx(byNew.res.transactions).toHaveTransaction({ from: V2, to: target.address, success: false, exitCode: Errors.wrong_sender });
    expect((await readController(target.address)).halted).toBe(true);
    const byOld = await adHocV1(target.address, header(Op.governor.unhalt));
    expectTx(byOld.transactions).toHaveTransaction({ from: OLD_MULTISIG, to: target.address, success: true });
    expect((await readController(target.address)).halted).toBe(false);
  });
});

// Addresses and bigints as text, so two states compare by value and a mismatch prints readably.
function plain(value: object): unknown {
  return JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

function fixtureCode(name: string): Cell {
  const json = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')) as { hex: string };
  return Cell.fromBoc(Buffer.from(json.hex, 'hex'))[0];
}

// The body mytonctrl signs for update_controllers, byte for byte: fift-scripts/deploy_controller<id>.boc of jetton_pool.
function mytonctrlDeployRequest(controllerId: number): Cell {
  return Cell.fromBoc(fs.readFileSync(path.join(__dirname, 'fixtures', 'mytonctrl', `deploy_controller${controllerId}.boc`)))[0];
}

function localSigner(seed: number): HashSigner {
  const pair = keyPairFromSeed(Buffer.alloc(32, seed));
  return { publicKey: async () => pair.publicKey, sign: async (hash) => sign(hash, pair.secretKey) };
}

function distinctValidators(controllers: ControllerState[]): Address[] {
  const byRaw = new Map<string, Address>();
  for (const c of controllers) byRaw.set(c.validator.toRawString(), c.validator);
  return [...byRaw.values()];
}

function internalFrom(from: Address, to: Address, value: bigint, body: Cell, bounce = true) {
  return {
    info: {
      type: 'internal' as const, ihrDisabled: true, bounce, bounced: false,
      src: from, dest: to, value: { coins: value }, ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0,
    },
    body,
  };
}

function configParams(config: Cell) {
  return Dictionary.loadDirect(Dictionary.Keys.Int(32), Dictionary.Values.Cell(), config);
}

function readRounds(config: Cell): Rounds {
  const params = configParams(config);
  const c15 = params.get(15)!.beginParse();
  const electedFor = c15.loadUint(32);
  const startBefore = c15.loadUint(32);
  const endBefore = c15.loadUint(32);
  const heldFor = c15.loadUint(32);
  const c34 = params.get(34)!.beginParse();
  c34.loadUint(8);
  return { since: c34.loadUint(32), until: c34.loadUint(32), electedFor, startBefore, endBefore, heldFor };
}

// Pool and controller read only the hash and the times of param 34, so the live set
// moved by whole rounds stands for the validator set of that later round.
function withValidatorSetRound(config: Cell, k: number): Cell {
  const params = configParams(config);
  const { electedFor } = readRounds(config);
  const vset = params.get(34)!.beginParse();
  const tag = vset.loadUint(8);
  const since = vset.loadUint(32);
  const until = vset.loadUint(32);
  params.set(34, beginCell()
    .storeUint(tag, 8)
    .storeUint(since + k * electedFor, 32)
    .storeUint(until + k * electedFor, 32)
    .storeSlice(vset)
    .endCell());
  return beginCell().storeDictDirect(params).endCell();
}

// ignoreChksig stands in for the validator's key; the wallet still pays from its own balance.
async function sendFromWalletV1(bc: Blockchain, wallet: Address, to: Address, value: bigint, body: Cell) {
  const state = (await bc.getContract(wallet)).account.account?.storage.state;
  if (state?.type !== 'active' || !state.state.data) throw new Error(`wallet ${wallet} is not active`);
  const res = await bc.sendMessage({
    info: { type: 'external-in', src: undefined, dest: wallet, importFee: 0n },
    body: beginCell()
      .storeBuffer(Buffer.alloc(64))
      .storeUint(state.state.data.beginParse().loadUint(32), 32)
      .storeUint(3, 8)
      .storeRef(beginCell().store(storeMessageRelaxed(internal({ to, value, bounce: true, body }))).endCell())
      .endCell(),
  }, { ignoreChksig: true });
  expectTx(res.transactions).toHaveTransaction({ on: wallet, success: true, outMessagesCount: 1 });
  return res;
}
