import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Blockchain } from '@ton/sandbox';
import { Address, Cell, beginCell, internal, storeMessageRelaxed, toNano } from '@ton/core';
import { keyPairFromSeed, sign, signVerify } from '@ton/crypto';
import { expectTx } from './expectTx';
import { Op } from '../PoolConstants';
import {
  HashSigner,
  WALLET_V4R2_CODE,
  approveTransfer,
  decodeWalletV4External,
  haltTransfer,
  plainTransfer,
  signWalletV4,
  walletV4,
} from '../wrappers/KmsWallet';
import { AwsCli, awsCli, kmsSigner } from '../wrappers/KmsSigner';
import { WalletAccount, runKmsWallet } from '../scripts/kmsWallet';
import { fetchLiveAccount } from '../wrappers/MainnetSnapshot';

const V4R2_CODE_HASH = 'feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0';
const NOW = 1_795_000_000;

function localSigner(seed: number) {
  const pair = keyPairFromSeed(Buffer.alloc(32, seed));
  const asked: Buffer[] = [];
  const signer: HashSigner = {
    publicKey: async () => pair.publicKey,
    sign: async (hash) => {
      asked.push(hash);
      return sign(hash, pair.secretKey);
    },
  };
  return { signer, asked, pair };
}

// Answers the way the KMS documentation describes the Ed25519 key: DER public key, EdDSA over the bytes given as RAW.
function fakeKms(override: { key?: object; signature?: object } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const calls: string[][] = [];
  const aws: AwsCli = async (args) => {
    calls.push(args);
    const value = (name: string) => args[args.indexOf(name) + 1];
    // Without --output json the CLI answers in whatever format the local config names.
    if (args[0] !== 'kms' || value('--key-id') !== 'alias/test' || value('--output') !== 'json') throw new Error(`unexpected call ${args.join(' ')}`);
    if (args[1] === 'get-public-key') {
      return JSON.stringify({
        KeySpec: 'ECC_NIST_EDWARDS25519',
        KeyUsage: 'SIGN_VERIFY',
        SigningAlgorithms: ['ED25519_PH_SHA_512', 'ED25519_SHA_512'],
        PublicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
        ...override.key,
      });
    }
    if (args[1] === 'sign') {
      if (value('--signing-algorithm') !== 'ED25519_SHA_512' || value('--message-type') !== 'RAW' || value('--cli-binary-format') !== 'base64') {
        throw new Error('ValidationException');
      }
      const signature = crypto.sign(null, Buffer.from(value('--message'), 'base64'), privateKey);
      return JSON.stringify({ SigningAlgorithm: 'ED25519_SHA_512', Signature: signature.toString('base64'), ...override.signature });
    }
    throw new Error(`unexpected call ${args.join(' ')}`);
  };
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { aws, calls, publicKey: Buffer.from(raw) };
}

describe('TON wallet v4R2 whose key sits behind a signing service', () => {
  let bc: Blockchain;
  let receiver: Address;

  const fund = async (wallet: Address, value = toNano('10')) => {
    await (await bc.treasury('funder')).send({ to: wallet, value, bounce: false });
  };
  const seqnoOf = async (wallet: Address) => Number((await bc.runGetMethod(wallet, 'seqno')).stackReader.readBigNumber());
  const readAccount = async (a: Address): Promise<WalletAccount> => {
    const c = await bc.getContract(a);
    const state = c.accountState;
    return state?.type === 'active'
      ? { balance: c.balance, code: state.state.code ?? undefined, data: state.state.data ?? undefined }
      : { balance: c.balance };
  };

  beforeEach(async () => {
    bc = await Blockchain.create();
    bc.now = NOW;
    receiver = (await bc.treasury('receiver')).address;
  });

  it('uses the v4R2 code that lives on mainnet and derives the address the ton library derives', () => {
    expect(WALLET_V4R2_CODE.hash().toString('hex')).toBe(V4R2_CODE_HASH);
    const { pair } = localSigner(7);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const reference = require('ton').WalletContractV4.create({ workchain: 0, publicKey: pair.publicKey });
    expect(walletV4(pair.publicKey).address.toString()).toBe(reference.address.toString());
  });

  it('asks the signer once, for the 32-byte hash of the body, and the real wallet code takes that signature', async () => {
    const { signer, asked, pair } = localSigner(7);
    const wallet = walletV4(pair.publicKey);
    await fund(wallet.address);
    const body = beginCell().storeUint(0xabcdef01, 32).storeUint(5, 64).endCell();
    const signed = await signWalletV4(signer, { seqno: 0, validUntil: NOW + 600, transfers: [{ to: receiver, value: toNano('1.5'), body }] });

    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(32);
    expect(asked[0].toString('hex')).toBe(signed.hash.toString('hex'));
    expect(signed.wallet.equals(wallet.address)).toBe(true);

    const res = await bc.sendMessage(signed.external);
    expectTx(res.transactions).toHaveTransaction({ on: wallet.address, deploy: true, success: true, outMessagesCount: 1 });
    expectTx(res.transactions).toHaveTransaction({ from: wallet.address, to: receiver, value: toNano('1.5'), body, success: true });
    expect(await seqnoOf(wallet.address)).toBe(1);
  });

  it('sends the next message without a state init, and the wallet refuses a replay and an expired message', async () => {
    const { signer, pair } = localSigner(7);
    const wallet = walletV4(pair.publicKey);
    await fund(wallet.address);
    const first = await signWalletV4(signer, { seqno: 0, validUntil: NOW + 600, transfers: [plainTransfer(receiver, toNano('1'))] });
    await bc.sendMessage(first.external);

    const second = await signWalletV4(signer, { seqno: 1, validUntil: NOW + 600, transfers: [plainTransfer(receiver, toNano('2'))] });
    expect(decodeWalletV4External(first.external).hasInit).toBe(true);
    expect(decodeWalletV4External(second.external).hasInit).toBe(false);
    const res = await bc.sendMessage(second.external);
    expectTx(res.transactions).toHaveTransaction({ from: wallet.address, to: receiver, value: toNano('2') });
    expect(await seqnoOf(wallet.address)).toBe(2);

    await expect(bc.sendMessage(second.external)).rejects.toThrow(/exit code: 33/i);
    const third = await signWalletV4(signer, { seqno: 2, validUntil: NOW + 600, transfers: [plainTransfer(receiver, toNano('1'))] });
    bc.now = NOW + 601;
    await expect(bc.sendMessage(third.external)).rejects.toThrow(/exit code: 36/i);
    expect(await seqnoOf(wallet.address)).toBe(2);
  });

  it('the wallet refuses a body whose signature was made over other bytes', async () => {
    const { signer, pair } = localSigner(7);
    const wallet = walletV4(pair.publicKey);
    await fund(wallet.address);
    const good = await signWalletV4(signer, { seqno: 0, validUntil: NOW + 600, transfers: [plainTransfer(receiver, toNano('1'))] });
    const other = await signWalletV4(signer, { seqno: 0, validUntil: NOW + 600, transfers: [plainTransfer(receiver, toNano('9'))] });
    const forged = spliceSignature(other.external, decodeWalletV4External(good.external).signature);
    await expect(bc.sendMessage(forged)).rejects.toThrow(/exit code: 35/i);
    expect((await readAccount(wallet.address)).code).toBeUndefined();
  });

  it('refuses to build a message when the signature does not verify, has the wrong length or the key is not 32 bytes', async () => {
    const { signer, pair } = localSigner(7);
    const stranger = localSigner(8);
    const args = { seqno: 0, validUntil: NOW + 600, transfers: [plainTransfer(receiver, toNano('1'))] };
    await expect(signWalletV4({ publicKey: signer.publicKey, sign: stranger.signer.sign }, args))
      .rejects.toThrow('does not verify against the public key');
    await expect(signWalletV4({ publicKey: signer.publicKey, sign: async (h) => Buffer.concat([sign(h, pair.secretKey), Buffer.alloc(6)]) }, args))
      .rejects.toThrow('70 bytes');
    await expect(signWalletV4({ publicKey: async () => Buffer.alloc(33), sign: signer.sign }, args)).rejects.toThrow('33 bytes');
    await expect(signWalletV4(signer, { ...args, transfers: [] })).rejects.toThrow('1 to 4');
    await expect(signWalletV4(signer, { ...args, transfers: Array(5).fill(args.transfers[0]) })).rejects.toThrow('1 to 4');
  });

  describe('through the KMS adapter', () => {
    it('asks KMS for ED25519_SHA_512 over the RAW hash, and the wallet takes the signature', async () => {
      const kms = fakeKms();
      const signer = kmsSigner('alias/test', kms.aws);
      expect((await signer.publicKey()).toString('hex')).toBe(kms.publicKey.toString('hex'));
      const wallet = walletV4(kms.publicKey);
      await fund(wallet.address);

      const signed = await signWalletV4(signer, { seqno: 0, validUntil: NOW + 600, transfers: [plainTransfer(receiver, toNano('1'))] });
      const signCalls = kms.calls.filter((c) => c[1] === 'sign');
      expect(signCalls).toHaveLength(1);
      expect(signCalls[0][signCalls[0].indexOf('--message') + 1]).toBe(signed.hash.toString('base64'));
      const res = await bc.sendMessage(signed.external);
      expectTx(res.transactions).toHaveTransaction({ from: wallet.address, to: receiver, value: toNano('1'), success: true });
    });

    it('refuses a key of another spec, a key that cannot sign with ED25519_SHA_512 and a key that is not an Ed25519 DER', async () => {
      await expect(kmsSigner('alias/test', fakeKms({ key: { KeySpec: 'ECC_NIST_P256' } }).aws).publicKey()).rejects.toThrow('ECC_NIST_P256');
      await expect(kmsSigner('alias/test', fakeKms({ key: { SigningAlgorithms: ['ED25519_PH_SHA_512'] } }).aws).publicKey())
        .rejects.toThrow('ED25519_SHA_512');
      const p256 = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' });
      await expect(kmsSigner('alias/test', fakeKms({ key: { PublicKey: p256.toString('base64') } }).aws).publicKey())
        .rejects.toThrow('not an Ed25519 public key');
    });

    it('refuses an answer signed with another algorithm and a signature that is not 64 raw bytes', async () => {
      const hash = Buffer.alloc(32, 1);
      await expect(kmsSigner('alias/test', fakeKms({ signature: { SigningAlgorithm: 'ED25519_PH_SHA_512' } }).aws).sign(hash))
        .rejects.toThrow('ED25519_PH_SHA_512');
      await expect(kmsSigner('alias/test', fakeKms({ signature: { Signature: Buffer.alloc(70).toString('base64') } }).aws).sign(hash))
        .rejects.toThrow('70 bytes');
      await expect(kmsSigner('alias/test', fakeKms().aws).sign(Buffer.alloc(31))).rejects.toThrow('32-byte');
    });
  });

  describe('through a command run as the aws CLI', () => {
    // Named by its full path: a test must not be able to reach the real aws through PATH.
    const standIn = path.join(__dirname, 'fixtures', 'fake-aws', 'aws');

    it('appends the profile and the region to what it runs and returns what the command printed', async () => {
      const printed = await awsCli('custody-approver', 'eu-central-1', standIn)(['echo-args', '--key-id', 'alias/test']);
      expect(JSON.parse(printed)).toEqual(['echo-args', '--key-id', 'alias/test', '--profile', 'custody-approver', '--region', 'eu-central-1']);
      expect(JSON.parse(await awsCli(undefined, undefined, standIn)(['echo-args']))).toEqual(['echo-args']);
    });

    it('the signature the command returns verifies against the key it returns, and its refusal is passed on', async () => {
      const signer = kmsSigner('alias/test', awsCli('custody-approver', 'eu-central-1', standIn));
      const publicKey = await signer.publicKey();
      const hash = Buffer.alloc(32, 5);
      expect(signVerify(hash, await signer.sign(hash), publicKey)).toBe(true);
      await expect(kmsSigner('alias/denied', awsCli(undefined, undefined, standIn)).publicKey()).rejects.toThrow('AccessDeniedException');
    });
  });

  describe('decoder of the signed file', () => {
    const controller = Address.parse('Ef8zMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM0vF');

    it('names an approve, a halt and a plain transfer with its comment', async () => {
      const { signer } = localSigner(7);
      const signed = await signWalletV4(signer, {
        seqno: 4, validUntil: NOW + 600,
        transfers: [approveTransfer(controller), haltTransfer(controller), plainTransfer(receiver, toNano('3'), 'rent')],
      });
      const d = decodeWalletV4External(signed.external);
      expect(d.problems).toEqual([]);
      expect(d).toMatchObject({ seqno: 4, validUntil: NOW + 600, hasInit: false });
      expect(d.hashSigned.toString('hex')).toBe(signed.hash.toString('hex'));
      expect(d.transfers.map((t) => t.what)).toEqual(['approve controller', 'halt', 'transfer, comment "rent"']);
      expect(d.transfers.map((t) => t.to.toString())).toEqual([controller.toString(), controller.toString(), receiver.toString()]);
      expect(d.transfers[0].body.beginParse().loadUint(32)).toBe(Op.controller.approve);
      expect(d.transfers[1].body.beginParse().loadUint(32)).toBe(Op.halter.halt);
      expect(d.transfers[2].value).toBe(toNano('3'));
    });

    it('names an unknown operation, a send mode other than 3, a plugin operation and a foreign state init', async () => {
      const { signer, pair } = localSigner(7);
      const unknown = await signWalletV4(signer, {
        seqno: 1, validUntil: NOW + 600,
        transfers: [{ to: receiver, value: 1n, body: beginCell().storeUint(0xdeadbeef, 32).endCell() }, { ...plainTransfer(receiver, 1n), mode: 128 }],
      });
      expect(decodeWalletV4External(unknown.external).problems).toEqual([
        'transfer 1: unknown operation 0xdeadbeef',
        'transfer 2: send mode 128, expected 3',
      ]);

      const first = await signWalletV4(signer, { seqno: 0, validUntil: NOW + 600, transfers: [plainTransfer(receiver, 1n)] });
      const d = decodeWalletV4External(first.external);
      expect(d.problems).toEqual([]);
      const plugin = rebuildBody(first.external, (unsigned) => {
        const s = unsigned.beginParse();
        return beginCell().storeBits(s.loadBits(96)).storeUint(2, 8).endCell();
      });
      expect(decodeWalletV4External(plugin).problems).toContain('wallet operation 2 is a plugin operation, not a plain send');

      const foreign = walletV4(Buffer.alloc(32, 9));
      const swapped = swapInit(first.external, { code: foreign.init.code, data: foreign.init.data });
      expect(decodeWalletV4External(swapped).problems).toContain(`the state init does not make the address ${walletV4(pair.publicKey).address}`);
    });

    it('names foreign code in the state init, another wallet id, a body with no transfers and data after the last one', async () => {
      const { signer, pair } = localSigner(7);
      const first = await signWalletV4(signer, { seqno: 0, validUntil: NOW + 600, transfers: [plainTransfer(receiver, 1n)] });
      const otherCode = beginCell().storeUint(1, 8).endCell();
      expect(decodeWalletV4External(swapInit(first.external, { code: otherCode, data: walletV4(pair.publicKey).init.data })).problems)
        .toContain(`the state init carries code ${otherCode.hash().toString('hex')}, not the wallet v4R2`);

      const otherId = rebuildBody(first.external, (unsigned) => {
        const s = unsigned.beginParse();
        s.skip(32);
        return beginCell().storeUint(7, 32).storeSlice(s).endCell();
      });
      expect(decodeWalletV4External(otherId).problems).toEqual(['wallet id 7, expected 698983191']);

      const empty = rebuildBody(first.external, (unsigned) => beginCell().storeBits(unsigned.beginParse().loadBits(104)).endCell());
      expect(decodeWalletV4External(empty).problems).toEqual(['no transfers']);

      const trailing = rebuildBody(first.external, (unsigned) => beginCell().storeSlice(unsigned.beginParse()).storeUint(1, 8).endCell());
      expect(decodeWalletV4External(trailing).problems).toEqual(['data after the last transfer']);
    });

    it('names a transfer that carries a state init and a role message with data after its query id', async () => {
      const { signer } = localSigner(7);
      const longApprove = beginCell().storeUint(Op.controller.approve, 32).storeUint(1, 64).storeBit(true).endCell();
      const signed = await signWalletV4(signer, { seqno: 1, validUntil: NOW + 600, transfers: [{ to: controller, value: 1n, body: longApprove }] });
      expect(decodeWalletV4External(signed.external).problems).toEqual(['transfer 1: approve controller carries data after its query id']);

      const deploying = beginCell().store(storeMessageRelaxed(internal({
        to: receiver, value: 1n, init: { code: beginCell().endCell(), data: beginCell().endCell() }, body: beginCell().endCell(),
      }))).endCell();
      const withInit = rebuildBody(signed.external, (unsigned) => beginCell().storeBits(unsigned.beginParse().loadBits(112)).storeRef(deploying).endCell());
      expect(decodeWalletV4External(withInit).problems).toEqual(['transfer 1: carries a state init']);
    });
  });

  describe('live account reader', () => {
    const toncenterAnswers = (body: object) => jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify(body)));
    afterEach(() => jest.restoreAllMocks());

    it('reads an address nothing was ever sent to as not deployed with a zero balance', async () => {
      const wallet = walletV4(localSigner(7).pair.publicKey);
      const asked = toncenterAnswers({ ok: true, result: { state: 'uninitialized', balance: '0', code: '', data: '' } });
      expect(await fetchLiveAccount(wallet.address)).toEqual({ state: 'uninitialized', balance: 0n, code: undefined, data: undefined });
      expect(String(asked.mock.calls[0][0])).toContain(`/v2/getAddressInformation?address=${encodeURIComponent(wallet.address.toRawString())}`);
    });

    it('reads an active wallet with its balance, code and data, and refuses a frozen account and a failed answer', async () => {
      const wallet = walletV4(localSigner(7).pair.publicKey);
      toncenterAnswers({
        ok: true,
        result: { state: 'active', balance: '29472824155', code: wallet.init.code.toBoc().toString('base64'), data: wallet.init.data.toBoc().toString('base64') },
      });
      const account = await fetchLiveAccount(wallet.address);
      expect(account.balance).toBe(29472824155n);
      expect(account.code!.hash().toString('hex')).toBe(V4R2_CODE_HASH);
      expect(account.data!.equals(wallet.init.data)).toBe(true);

      jest.restoreAllMocks();
      toncenterAnswers({ ok: true, result: { state: 'frozen', balance: '5', code: '', data: '' } });
      await expect(fetchLiveAccount(wallet.address)).rejects.toThrow('is frozen');
      jest.restoreAllMocks();
      toncenterAnswers({ ok: false, error: 'lite server timeout' });
      await expect(fetchLiveAccount(wallet.address)).rejects.toThrow('toncenter did not answer');
      jest.restoreAllMocks();
      toncenterAnswers({ ok: false, result: { state: 'uninitialized', balance: '0', code: '', data: '' } });
      await expect(fetchLiveAccount(wallet.address)).rejects.toThrow('toncenter did not answer');
    });
  });

  describe('script', () => {
    let outDir: string;
    beforeEach(() => {
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kms-wallet-'));
    });
    afterEach(() => fs.rmSync(outDir, { recursive: true, force: true }));

    const run = async (signer: HashSigner, argv: string[]) => {
      const lines: string[] = [];
      const result = await runKmsWallet(argv, { signer, readAccount, now: () => bc.now!, log: (l) => lines.push(l) });
      return { ...result, text: lines.join('\n') };
    };

    it('prints the wallet address without asking for a signature', async () => {
      const { signer, asked, pair } = localSigner(7);
      const { text } = await run(signer, ['address']);
      expect(text).toContain(walletV4(pair.publicKey).address.toString());
      expect(text).toContain('not deployed');
      expect(asked).toHaveLength(0);
    });

    it('writes a transfer the wallet executes, reads the seqno from the chain and sends nothing by itself', async () => {
      const { signer, pair } = localSigner(7);
      const wallet = walletV4(pair.publicKey).address;
      await fund(wallet);
      const out = path.join(outDir, 'transfer.boc');
      const first = await run(signer, ['transfer', receiver.toString(), '1.25', '--comment', 'hello', '--out', out]);
      expect(first.text).toContain('seqno 0');
      expect(first.text).toContain('Nothing was sent');
      expect((await readAccount(wallet)).code).toBeUndefined();

      const res = await bc.sendMessage(Cell.fromBoc(fs.readFileSync(out))[0]);
      expectTx(res.transactions).toHaveTransaction({
        from: wallet, to: receiver, value: toNano('1.25'), inMessageBounceable: true, success: true,
        body: beginCell().storeUint(0, 32).storeStringTail('hello').endCell(),
      });

      const next = path.join(outDir, 'transfer-2.boc');
      const second = await run(signer, ['transfer', receiver.toString({ bounceable: false }), '0.5', '--out', next, '--valid-for', '90']);
      expect(second.text).toContain('seqno 1');
      expect(decodeWalletV4External(Cell.fromBoc(fs.readFileSync(next))[0])).toMatchObject({ seqno: 1, hasInit: false, validUntil: NOW + 90 });
      const unbounced = await bc.sendMessage(Cell.fromBoc(fs.readFileSync(next))[0]);
      expectTx(unbounced.transactions).toHaveTransaction({ from: wallet, to: receiver, value: toNano('0.5'), inMessageBounceable: false });
    });

    it('uses 600 seconds of validity when none is given and never writes over an existing file', async () => {
      const { signer, asked, pair } = localSigner(7);
      await fund(walletV4(pair.publicKey).address);
      const out = path.join(outDir, 'transfer.boc');
      await run(signer, ['transfer', receiver.toString(), '1', '--out', out]);
      expect(decodeWalletV4External(Cell.fromBoc(fs.readFileSync(out))[0]).validUntil).toBe(NOW + 600);
      const written = fs.readFileSync(out);
      await expect(run(signer, ['transfer', receiver.toString(), '2', '--out', out])).rejects.toThrow('already exists');
      expect(fs.readFileSync(out).equals(written)).toBe(true);
      expect(asked).toHaveLength(1);
    });

    it('refuses a misspelt or repeated option, an amount or a validity it cannot read as written, and a testnet address', async () => {
      const { signer, asked, pair } = localSigner(7);
      await fund(walletV4(pair.publicKey).address);
      const to = receiver.toString();
      const out = () => ['--out', path.join(outDir, `${asked.length}-${Math.random()}.boc`)];
      await expect(run(signer, ['transfer', to, '1', '--coment', 'memo', ...out()])).rejects.toThrow('Unknown option --coment');
      await expect(run(signer, ['transfer', to, '1', '--value', '1', ...out()])).rejects.toThrow('Unknown option --value for transfer');
      await expect(run(signer, ['transfer', to, '1', '--comment', 'a', '--comment', 'b', ...out()])).rejects.toThrow('given twice');
      for (const amount of ['0x10', '0', '', '1e3', '-1', '1.0000000001']) {
        await expect(run(signer, ['transfer', to, amount, ...out()])).rejects.toThrow(/The amount must be/);
      }
      for (const seconds of ['30', '0', '-100', '0x10', '600.5', '315360000', 'abc']) {
        await expect(run(signer, ['transfer', to, '1', '--valid-for', seconds, ...out()])).rejects.toThrow('--valid-for takes 60 to 3600');
      }
      await expect(run(signer, ['transfer', receiver.toString({ testOnly: true }), '1', ...out()])).rejects.toThrow('testnet address');
      await expect(run(signer, ['address', 'extra'])).rejects.toThrow('Usage');
      expect(asked).toHaveLength(0);
      expect(fs.readdirSync(outDir)).toEqual([]);
    });

    it('refuses a signer that names one key for the checks and signs with another', async () => {
      const a = localSigner(7);
      const b = localSigner(8);
      await fund(walletV4(a.pair.publicKey).address);
      let calls = 0;
      const flipping: HashSigner = { publicKey: async () => (calls++ === 0 ? a.pair.publicKey : b.pair.publicKey), sign: b.signer.sign };
      const out = path.join(outDir, 'transfer.boc');
      await expect(run(flipping, ['transfer', receiver.toString(), '1', '--out', out])).rejects.toThrow('named another public key');
      expect(fs.existsSync(out)).toBe(false);
    });

    it('refuses to sign when the wallet cannot pay for the transfer: the wallet would skip it and still spend the seqno', async () => {
      const { signer, asked, pair } = localSigner(7);
      await fund(walletV4(pair.publicKey).address, toNano('1'));
      const out = path.join(outDir, 'transfer.boc');
      await expect(run(signer, ['transfer', receiver.toString(), '1', '--out', out])).rejects.toThrow('holds 1 TON');
      expect(asked).toHaveLength(0);
      expect(fs.existsSync(out)).toBe(false);
    });

    it('refuses an address that holds other code or the wallet of another key', async () => {
      const { signer, asked, pair } = localSigner(7);
      const wallet = walletV4(pair.publicKey);
      const out = path.join(outDir, 'transfer.boc');
      const foreignCode: typeof readAccount = async () => ({ balance: toNano('10'), code: beginCell().storeUint(1, 8).endCell(), data: wallet.init.data });
      await expect(runKmsWallet(['transfer', receiver.toString(), '1', '--out', out], { signer, readAccount: foreignCode, now: () => NOW, log: () => undefined }))
        .rejects.toThrow('is not the wallet v4R2 code');
      const foreignKey: typeof readAccount = async () => ({ balance: toNano('10'), code: wallet.init.code, data: walletV4(Buffer.alloc(32, 9)).init.data });
      await expect(runKmsWallet(['transfer', receiver.toString(), '1', '--out', out], { signer, readAccount: foreignKey, now: () => NOW, log: () => undefined }))
        .rejects.toThrow('another public key');

      const data = (walletId: number, plugins: boolean) => {
        const b = beginCell().storeUint(3, 32).storeUint(walletId, 32).storeBuffer(pair.publicKey);
        return plugins ? b.storeBit(true).storeRef(beginCell().storeUint(0, 2).endCell()).endCell() : b.storeBit(false).endCell();
      };
      const refuses = async (account: WalletAccount, message: string) => {
        await expect(runKmsWallet(['transfer', receiver.toString(), '1', '--out', out], { signer, readAccount: async () => account, now: () => NOW, log: () => undefined }))
          .rejects.toThrow(message);
      };
      await refuses({ balance: toNano('10'), code: wallet.init.code, data: data(wallet.walletId + 1, false) }, 'has wallet id 698983192');
      await refuses({ balance: toNano('10'), code: wallet.init.code, data: data(wallet.walletId, true) }, 'has plugins installed');
      expect(asked).toHaveLength(0);
    });
  });
});

function parts(external: Cell) {
  const s = external.beginParse();
  const header = s.loadBits(2 + 2 + 267 + 4);
  const hasInit = s.loadBit();
  const init = hasInit ? (s.loadBit() ? s.loadRef() : null) : null;
  const bodyInRef = s.loadBit();
  const body = bodyInRef ? s.loadRef() : s.asCell();
  return { header, hasInit, init, body };
}

function assemble(header: ReturnType<typeof parts>['header'], init: Cell | null, body: Cell): Cell {
  let b = beginCell().storeBits(header);
  b = init ? b.storeBit(true).storeBit(true).storeRef(init) : b.storeBit(false);
  return b.storeBit(true).storeRef(body).endCell();
}

function rebuildBody(external: Cell, change: (unsigned: Cell) => Cell): Cell {
  const p = parts(external);
  const s = p.body.beginParse();
  const signature = s.loadBits(512);
  return assemble(p.header, p.init, beginCell().storeBits(signature).storeSlice(change(s.asCell()).beginParse()).endCell());
}

function spliceSignature(external: Cell, signature: Buffer): Cell {
  const p = parts(external);
  const s = p.body.beginParse();
  s.skip(512);
  return assemble(p.header, p.init, beginCell().storeBuffer(signature).storeSlice(s).endCell());
}

function swapInit(external: Cell, init: { code: Cell; data: Cell }): Cell {
  const p = parts(external);
  const cell = beginCell().storeUint(0, 2).storeBit(true).storeRef(init.code).storeBit(true).storeRef(init.data).storeBit(false).endCell();
  return assemble(p.header, cell, p.body);
}
