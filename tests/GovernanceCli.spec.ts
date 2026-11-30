import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Address, Cell, Dictionary, beginCell, contractAddress, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { POOL_MESSAGE_VALUE, buildOrder, setRolesBody, setSudoerBody, v2OrderActions } from '../wrappers/GovernanceMigration';
import { walletV4 } from '../wrappers/KmsWallet';
import { LiveAccount, Snapshot } from '../wrappers/MainnetSnapshot';
import { packMultisigV1Data, parseMultisigV1Data, signOrderToFile } from '../wrappers/MultisigV1';
import { MULTISIG_V2_ORDER_CODE_HASH, multisigV2OrderAddress } from '../wrappers/OrderDecoder';
import { MAX_SNAPSHOT_AGE, OLD_MULTISIG, POOL, run } from '../scripts/governanceMigration';
import { decodeOrder } from '../scripts/decodeOrder';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'mainnet-snapshot.json'), 'utf8')) as Snapshot;
const NOW = fixture.takenAt + 60;
const T = 1796630400;
const PLAN = {
  MIGRATION_AT: '2026-12-07T09:00:00+01:00',
  SEND_NOW_FROM: '2026-12-05T16:34:00+01:00',
  SEND_NOW_EXPIRES_AT: '2026-12-06T09:00:00+01:00',
  HELD_EXPIRES_AT: '2026-12-18T00:00:00Z',
};
const IM_QUERY_ID = (BigInt(T - 86400) << 32n) | 1n;
const REAL_FILES = ['IM.boc', 'GOV.boc', 'S1.boc', 'S2.boc', 'S3.boc', 'S4.boc', 'Rollback.boc', 'SUDO.boc'];

const signers = Array.from({ length: 8 }, (_, i) => new Address(0, Buffer.alloc(32, 0x60 + i)));
const v2Code = fixtureCode('multisig-v2/Multisig.compiled.json');
const signersCell = (() => {
  const dict = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Address());
  signers.forEach((a, i) => dict.set(i, a));
  return beginCell().storeDictDirect(dict).endCell();
})();
const v2DataWith = (threshold: number) => beginCell().storeUint(0, 256).storeUint(threshold, 8).storeRef(signersCell).storeUint(signers.length, 8)
  .storeDict(null).storeBit(true).endCell();
const v2Data = v2DataWith(5);
const V2 = contractAddress(0, { code: v2Code, data: v2Data });
const orderLibrary = beginCell().storeUint(2, 8).storeBuffer(Buffer.from(MULTISIG_V2_ORDER_CODE_HASH, 'hex')).endCell({ exotic: true });
const liveSudoOrderData = (multisig: Address, expireAt: number) => beginCell().storeAddress(multisig).storeUint(1n, 256).storeUint(5, 8).storeBit(false)
  .storeRef(signersCell).storeUint(0b1111n, 256).storeUint(4, 8).storeUint(expireAt, 48)
  .storeRef(v2OrderActions([{ to: POOL, value: POOL_MESSAGE_VALUE, body: setSudoerBody(null) }])).endCell();
const stranger = new Address(0, Buffer.alloc(32, 0x99));
const roleKey = (seed: number) => keyPairFromSeed(Buffer.alloc(32, seed)).publicKey;
const ROLE_KEYS = { NEW_HALTER: roleKey(113), NEW_APPROVER: roleKey(114), NEW_INTEREST_MANAGER: roleKey(115) };

describe('the migration CLIs end to end on the fixture snapshot: what run() refuses and what decodeOrder() says', () => {
  let dir: string;
  let snapshots: Record<'good' | 'uiDeployed' | 'clash', string>;
  let signersFile: string;
  let realDir: string;
  let draftDir: string;
  let draftLog: string[];

  const writeSnapshot = (name: string, v2Balance: bigint, pending?: bigint) => {
    const s = JSON.parse(JSON.stringify(fixture)) as Snapshot;
    s.accounts[V2.toRawString()] = { balance: v2Balance.toString(), code: v2Code.toBoc().toString('base64'), data: v2Data.toBoc().toString('base64') };
    if (pending !== undefined) {
      const ms = s.accounts[OLD_MULTISIG.toRawString()];
      const queries = Dictionary.empty(Dictionary.Keys.BigUint(64), Dictionary.Values.Bool());
      queries.set(pending, false);
      const state = parseMultisigV1Data(Cell.fromBase64(ms.data));
      ms.data = packMultisigV1Data(state, beginCell().storeDictDirect(queries).endCell()).toBoc().toString('base64');
    }
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(s));
    return file;
  };
  const checkedEnv = (patch: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
    ...PLAN,
    SNAPSHOT: snapshots.good,
    OUT_DIR: fs.mkdtempSync(path.join(dir, 'out-')),
    NEW_GOVERNOR: V2.toString(),
    ...Object.fromEntries(Object.entries(ROLE_KEYS).flatMap(([name, key]) => [[name, walletV4(key).address.toString()], [`${name}_PUBKEY`, key.toString('hex')]])),
    EXPECTED_V2_SIGNERS: signersFile,
    NONCE_BASE: '1',
    EXPECTED_CONTROLLERS: '8',
    CONTROLLER_VALUE: '0.5',
    ...patch,
  });
  const build = (env: Record<string, string | undefined>, now = NOW, log: string[] = []) => run(env, now, (line) => log.push(line));
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const decode = async (args: string[], readAccount: (a: Address) => Promise<LiveAccount> = fromFixture(undefined), localNow = NOW) => {
    const log: string[] = [];
    const code = await decodeOrder(args, { readAccount, localNow: () => localNow, log: (line) => log.push(line) });
    return { code, text: log.join('\n') };
  };

  beforeAll(async () => {
    jest.spyOn(global, 'fetch').mockImplementation(() => { throw new Error('this suite never reads the network'); });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'governance-cli-'));
    snapshots = {
      good: writeSnapshot('good', toNano('1.1')),
      uiDeployed: writeSnapshot('ui-deployed', 999952066n),
      clash: writeSnapshot('clash', toNano('1.1'), IM_QUERY_ID),
    };
    signersFile = path.join(dir, 'signers.json');
    fs.writeFileSync(signersFile, JSON.stringify([...signers].reverse().map(String)));

    realDir = (await build(checkedEnv())).outDir;
    draftLog = [];
    draftDir = (await build({
      ...PLAN,
      NEW_GOVERNOR_UNCHECKED: '1',
      SNAPSHOT: snapshots.good,
      OUT_DIR: path.join(dir, 'draft'),
      NEW_GOVERNOR: V2.toString(),
      ...Object.fromEntries(Object.entries(ROLE_KEYS).map(([name, key]) => [name, walletV4(key).address.toString()])),
    }, fixture.takenAt + 7 * 86400 - 3600 * 24, draftLog)).outDir;
  }, 120_000);

  afterAll(() => {
    jest.restoreAllMocks();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a checked build of the plan writes the real names and a manifest that records the governor it checked', () => {
    expect(fs.readdirSync(realDir).sort()).toEqual([...REAL_FILES, 'manifest.json'].sort());
    expect(readJson(path.join(realDir, 'manifest.json'))).toMatchObject({
      dryRun: false, governorChecked: true, migrationAt: T, sendNowFrom: T - 86400 - 59160,
      newGovernorState: { threshold: 5, signersNum: 8, proposers: [], allowArbitraryOrderSeqno: true, balance: '1.1' },
    });
  });

  it('refuses each of the four times of the plan when it is missing, and a time without Z or an offset', async () => {
    for (const name of Object.keys(PLAN)) await expect(build(checkedEnv({ [name]: undefined }))).rejects.toThrow(`Set ${name} `);
    await expect(build(checkedEnv({ MIGRATION_AT: '2026-12-07T09:00:00' }))).rejects.toThrow(/MIGRATION_AT must be unix time or ISO 8601 with seconds and Z/);
  });

  it('checks the schedule: an IM that outlives T - 24h and held orders that expire before GOV can go are refused', async () => {
    await expect(build(checkedEnv({ SEND_NOW_EXPIRES_AT: String(T - 86400 + 1) }))).rejects.toThrow(/a late IM would replace the interest manager/);
    await expect(build(checkedEnv({ HELD_EXPIRES_AT: String(T + 3600 + 300) }))).rejects.toThrow(/GOV and Rollback would have no send window/);
  });

  it('a checked build takes a role address only with the KMS public key it derives from', async () => {
    await expect(build(checkedEnv({ NEW_HALTER_PUBKEY: undefined }))).rejects.toThrow(/Set NEW_HALTER_PUBKEY/);
    await expect(build(checkedEnv({ NEW_APPROVER_PUBKEY: ROLE_KEYS.NEW_HALTER.toString('hex') })))
      .rejects.toThrow(/NEW_APPROVER is \S+, but the wallet v4R2 of NEW_APPROVER_PUBKEY is/);
  });

  it('a checked build checks the new governor: EXPECTED_V2_SIGNERS is required, a stranger and a V2 just under 1 TON are refused', async () => {
    await expect(build(checkedEnv({ EXPECTED_V2_SIGNERS: undefined }))).rejects.toThrow(/Set EXPECTED_V2_SIGNERS/);
    const strangerList = path.join(dir, 'stranger.json');
    fs.writeFileSync(strangerList, JSON.stringify([...signers.slice(0, 7), stranger].map(String)));
    await expect(build(checkedEnv({ EXPECTED_V2_SIGNERS: strangerList }))).rejects.toThrow(/signer 7 \S+ is not in EXPECTED_V2_SIGNERS/);
    await expect(build(checkedEnv({ SNAPSHOT: snapshots.uiDeployed }))).rejects.toThrow(/holds 0.999952066 TON, SUDO needs at least 1: send it 0.000047934 TON more/);
  });

  it(`a checked build refuses a snapshot older than ${MAX_SNAPSHOT_AGE}s, a query id the old multisig holds and a CONTROLLER_VALUE typo`, async () => {
    await expect(build(checkedEnv(), fixture.takenAt + MAX_SNAPSHOT_AGE + 1)).rejects.toThrow(/was taken at 2026-11-29T23:25:54Z, 1801s ago, more than 1800s/);
    await expect(build(checkedEnv({ SNAPSHOT: snapshots.clash }))).rejects.toThrow(`IM.boc (query id ${IM_QUERY_ID}) already in pending_queries of the old multisig: raise NONCE_BASE`);
    await expect(build(checkedEnv({ CONTROLLER_VALUE: '0.05' }))).rejects.toThrow(/CONTROLLER_VALUE 0.05 TON is outside 0.2..1 TON/);
  });

  it('NEW_GOVERNOR_UNCHECKED=1 wants an explicit OUT_DIR and writes nothing but DRAFT files with a dry-run manifest', async () => {
    await expect(build({ ...checkedEnv(), NEW_GOVERNOR_UNCHECKED: '1', OUT_DIR: undefined })).rejects.toThrow(/set OUT_DIR explicitly/);
    expect(fs.readdirSync(draftDir).sort()).toEqual([...REAL_FILES.map((f) => `DRAFT-${f}`), 'DRAFT-manifest.json'].sort());
    expect(readJson(path.join(draftDir, 'DRAFT-manifest.json'))).toMatchObject({ dryRun: true, governorChecked: false });
    expect(draftLog).toContain('NEW GOVERNOR WAS NOT CHECKED (NEW_GOVERNOR_UNCHECKED=1): these DRAFT files are for a dry run only');
  });

  it('the decoder passes a real file and its signature file, and refuses the same from a dry-run manifest', async () => {
    const real = await decode([path.join(realDir, 'IM.boc'), '--manifest', path.join(realDir, 'manifest.json'), '--expect', path.join(realDir, 'IM.boc')]);
    expect([real.code, real.text]).toEqual([0, expect.stringMatching(/no problems found by the decoder$/)]);
    const draft = await decode([path.join(draftDir, 'DRAFT-GOV.boc'), '--manifest', path.join(draftDir, 'DRAFT-manifest.json')]);
    expect([draft.code, draft.text]).toEqual([1, expect.stringMatching(/PROBLEMS, DO NOT SIGN:\n {2}- DRY RUN manifest .* nothing built from it may be signed or sent/)]);

    const signature = (order: string) => {
      const file = path.join(dir, `${path.basename(order)}.signature.json`);
      const cell = Cell.fromBoc(fs.readFileSync(order))[0];
      fs.writeFileSync(file, JSON.stringify(signOrderToFile({ multisig: OLD_MULTISIG, walletId: 0, order: cell, ownerId: 1, secretKey: keyPairFromSeed(Buffer.alloc(32, 2)).secretKey })));
      return file;
    };
    expect((await decode([signature(path.join(realDir, 'IM.boc')), '--manifest', path.join(realDir, 'manifest.json')])).code).toBe(0);
    const draftSignature = await decode([signature(path.join(draftDir, 'DRAFT-IM.boc')), '--manifest', path.join(draftDir, 'DRAFT-manifest.json')]);
    expect([draftSignature.code, draftSignature.text]).toEqual([1, expect.stringMatching(/PROBLEMS, DO NOT USE:\n {2}- DRY RUN manifest/)]);
  });

  it('the decoder fails closed: a manifest without dryRun or governorChecked, and a file named DRAFT- with or without a manifest, are refused', async () => {
    const realManifest = readJson(path.join(realDir, 'manifest.json'));
    for (const field of ['dryRun', 'governorChecked']) {
      const old = path.join(dir, `manifest-without-${field}.json`);
      const stripped = { ...realManifest };
      delete stripped[field];
      fs.writeFileSync(old, JSON.stringify(stripped));
      const file = await decode([path.join(realDir, 'GOV.boc'), '--manifest', old, '--expect', path.join(realDir, 'GOV.boc')]);
      expect([file.code, file.text]).toEqual([1, expect.stringMatching(new RegExp(`PROBLEMS, DO NOT SIGN:\n {2}- DRY RUN manifest \\S+: .*${field} is missing`))]);
      const pool = await decode(['--pool', 'before-gov', '--manifest', old], fromFixture(T + 1));
      expect([pool.code, pool.text]).toEqual([1, expect.stringContaining(`${field} is missing`)]);
    }
    const renamed = path.join(fs.mkdtempSync(path.join(dir, 'renamed-')), 'DRAFT-GOV.boc');
    fs.copyFileSync(path.join(realDir, 'GOV.boc'), renamed);
    const manifest = path.join(realDir, 'manifest.json');
    for (const args of [[renamed], [renamed, '--manifest', manifest], [path.join(realDir, 'GOV.boc'), '--manifest', manifest, '--expect', renamed]]) {
      const res = await decode(args);
      expect([args, res.code, res.text]).toEqual([args, 1, expect.stringContaining(`- ${renamed} is a DRAFT file of a dry run`)]);
    }
  });

  it('--pool decides by the chain time of the read, whatever the clock of this machine says', async () => {
    const manifest = path.join(realDir, 'manifest.json');
    const atT = await decode(['--pool', 'before-gov', '--manifest', manifest], fromFixture(T), T + 3600);
    expect(atT.code).toBe(1);
    expect(atT.text).toContain('chain time 2026-12-07T08:00:00Z, this machine\'s clock 2026-12-07T09:00:00Z');
    expect(atT.text).toMatch(/now 2026-12-07T08:00:00Z is not after T 2026-12-07T08:00:00Z/);
    const pastT = await decode(['--pool', 'before-gov', '--manifest', manifest], fromFixture(T + 1), T - 3600);
    expect([pastT.code, pastT.text]).toEqual([1, expect.not.stringMatching(/is not after T/)]);
    await expect(decode(['--pool', 'before-gov', '--manifest', manifest], fromFixture(undefined))).rejects.toThrow(/no sync_utime/);
  });

  it('the decoder refuses what the content itself shows, a foreign order against the manifest and a file that is not the one --expect names', async () => {
    const write = (name: string, order: Cell) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, order.toBoc());
      return file;
    };
    const manifest = path.join(realDir, 'manifest.json');
    const drain = write('mode-128.boc', buildOrder([{ to: POOL, value: POOL_MESSAGE_VALUE, body: setSudoerBody(null), mode: 128 }], T + 86400, 99));
    const drained = await decode([drain]);
    expect([drained.code, drained.text]).toEqual([1, expect.stringContaining('PROBLEMS, DO NOT SIGN:\n  - message 1: send mode 128, expected 3')]);
    const foreign = write('foreign.boc', buildOrder([{ to: POOL, value: POOL_MESSAGE_VALUE, body: setRolesBody({ governor: stranger }) }], T + 86400, 99));
    const alien = await decode([foreign, '--manifest', manifest]);
    expect([alien.code, alien.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT SIGN:\n  - content ${Cell.fromBoc(fs.readFileSync(foreign))[0].hash().toString('hex')} is not one of the files of ${manifest}`)]);
    const hashOf = (file: string) => Cell.fromBoc(fs.readFileSync(file))[0].hash().toString('hex');
    const [gov, im] = [path.join(realDir, 'GOV.boc'), path.join(realDir, 'IM.boc')];
    const swapped = await decode([gov, '--expect', im]);
    expect([swapped.code, swapped.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT SIGN:\n  - content ${hashOf(gov)} is not ${im} (${hashOf(im)})`)]);
  });

  it('the decoder refuses a signature file for another order, for another multisig and for an order outside the manifest', async () => {
    const manifest = path.join(realDir, 'manifest.json');
    const im = Cell.fromBoc(fs.readFileSync(path.join(realDir, 'IM.boc')))[0];
    const signatureOf = (name: string, order: Cell, multisig = OLD_MULTISIG) => {
      const file = path.join(dir, `${name}.signature.json`);
      fs.writeFileSync(file, JSON.stringify(signOrderToFile({ multisig, walletId: 0, order, ownerId: 1, secretKey: keyPairFromSeed(Buffer.alloc(32, 2)).secretKey })));
      return file;
    };
    const gov = path.join(realDir, 'GOV.boc');
    const wrongOrder = await decode([signatureOf('im', im), '--order', gov]);
    expect([wrongOrder.code, wrongOrder.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT USE:\n  - the signature is not for ${gov}`)]);
    const otherMultisig = await decode([signatureOf('im-stranger', im, stranger), '--manifest', manifest]);
    expect([otherMultisig.code, otherMultisig.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT USE:\n  - the signature is for multisig ${stranger}, the manifest names ${OLD_MULTISIG}`)]);
    const foreign = buildOrder([{ to: POOL, value: POOL_MESSAGE_VALUE, body: setRolesBody({ governor: stranger }) }], T + 86400, 99);
    const outside = await decode([signatureOf('foreign', foreign), '--manifest', manifest]);
    expect([outside.code, outside.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT USE:\n  - the signed order ${foreign.hash().toString('hex')} is not one of the files of the manifest`)]);
  });

  it('a live order is refused when its code is not the v2 order, its data belongs to another address or its multisig is not the one of the manifest', async () => {
    const manifest = path.join(realDir, 'manifest.json');
    const expireAt = T + 86400;
    const chain = (accounts: [Address, Cell, Cell][]) => async (a: Address): Promise<LiveAccount> => {
      const found = accounts.find(([at]) => at.equals(a));
      if (!found) throw new Error(`unexpected read of ${a}`);
      return { state: 'active', balance: toNano('1.1'), code: found[1], data: found[2], syncUtime: expireAt - 60 };
    };
    const order = multisigV2OrderAddress(V2, 1n);
    const wrongCode = await decode([order.toString(), '--manifest', manifest], chain([[order, v2Code, liveSudoOrderData(V2, expireAt)], [V2, v2Code, v2Data]]));
    expect([wrongCode.code, wrongCode.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT SIGN:\n  - code of ${order} is ${v2Code.hash().toString('hex')}, not the multisig v2 order`)]);
    const elsewhere = multisigV2OrderAddress(V2, 2n);
    const moved = await decode([elsewhere.toString(), '--manifest', manifest], chain([[elsewhere, orderLibrary, liveSudoOrderData(V2, expireAt)], [V2, v2Code, v2Data]]));
    expect([moved.code, moved.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT SIGN:\n  - order data belongs to ${order}, read from ${elsewhere}`)]);
    const otherData = v2DataWith(4);
    const other = contractAddress(0, { code: v2Code, data: otherData });
    const otherOrder = multisigV2OrderAddress(other, 1n);
    const foreign = await decode([otherOrder.toString(), '--manifest', manifest], chain([[otherOrder, orderLibrary, liveSudoOrderData(other, expireAt)], [other, v2Code, otherData]]));
    expect([foreign.code, foreign.text]).toEqual([1, expect.stringContaining(`PROBLEMS, DO NOT SIGN:\n  - this order belongs to multisig ${other}, the manifest names ${V2}`)]);
  });

  it('a live order of the new multisig read by its address is judged by chain time, not by the clock of this machine', async () => {
    const order = multisigV2OrderAddress(V2, 1n);
    const expireAt = T + 86400;
    const data = liveSudoOrderData(V2, expireAt);
    const chainAt = (syncUtime: number) => async (a: Address): Promise<LiveAccount> => {
      if (a.equals(order)) return { state: 'active', balance: toNano('0.1'), code: orderLibrary, data, syncUtime };
      if (a.equals(V2)) return { state: 'active', balance: toNano('1.1'), code: v2Code, data: v2Data, syncUtime };
      throw new Error(`unexpected read of ${a}`);
    };
    const args = [order.toString(), '--manifest', path.join(realDir, 'manifest.json')];
    const live = await decode(args, chainAt(expireAt - 60), expireAt + 3600);
    expect([live.code, live.text]).toEqual([0, expect.stringContaining('in the manifest as SUDO.boc')]);
    expect(live.text).toContain('WARNING: 4 of 5 approvals: the NEXT approval executes the order at once');
    const expired = await decode(args, chainAt(expireAt), expireAt - 3600);
    expect([expired.code, expired.text]).toEqual([1, expect.stringMatching(/the order expired at 2026-12-08T08:00:00Z, now is 2026-12-08T08:00:00Z/)]);
  });

  it('--pool after-gov and after-sudo refuse the pool as the fixture holds it, before GOV, with exit 1', async () => {
    const manifest = path.join(realDir, 'manifest.json');
    const afterGov = await decode(['--pool', 'after-gov', '--manifest', manifest], fromFixture(T + 600));
    expect([afterGov.code, afterGov.text]).toEqual([1, expect.stringMatching(/NOT AFTER-GOV, DO NOT SEND OR APPROVE:\n {2}- governor is /)]);
    expect((await decode(['--pool', 'after-sudo', '--manifest', manifest], fromFixture(T + 600))).code).toBe(1);
  });
});

function fromFixture(syncUtime: number | undefined) {
  return async (a: Address): Promise<LiveAccount> => {
    const acc = fixture.accounts[a.toRawString()];
    if (!acc) throw new Error(`${a} is not in the fixture`);
    return { state: 'active', balance: BigInt(acc.balance), code: Cell.fromBase64(acc.code), data: Cell.fromBase64(acc.data), syncUtime };
  };
}

function fixtureCode(name: string): Cell {
  const json = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')) as { hex: string };
  return Cell.fromBoc(Buffer.from(json.hex, 'hex'))[0];
}
