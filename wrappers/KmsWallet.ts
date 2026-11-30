import { Address, Cell, beginCell, contractAddress, loadMessage, loadMessageRelaxed, toNano } from '@ton/core';
import { signVerify } from '@ton/crypto';
import { Op } from '../PoolConstants';

// The private key never leaves its keeper: all a wallet needs from it is a signature over the 32-byte hash of a body.
export interface HashSigner {
  publicKey(): Promise<Buffer>;
  sign(hash: Buffer): Promise<Buffer>;
}

export const WALLET_V4R2_CODE_HASH = 'feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0';
export const WALLET_V4R2_CODE = Cell.fromBase64(
  'te6ccgECFAEAAtQAART/APSkE/S88sgLAQIBIAIDAgFIBAUE+PKDCNcYINMf0x/THwL4I7vyZO1E0NMf0x/T//QE0VFDuvKhUVG68qIF+QFUEGT5EPKj+AAkpMjLH1JAyx9SMMv/UhD0AMntVPgPAdMHIcAAn2xRkyDXSpbTB9QC+wDoMOAhwAHjACHAAuMAAcADkTDjDQOkyMsfEssfy/8QERITAubQAdDTAyFxsJJfBOAi10nBIJJfBOAC0x8hghBwbHVnvSKCEGRzdHK9sJJfBeAD+kAwIPpEAcjKB8v/ydDtRNCBAUDXIfQEMFyBAQj0Cm+hMbOSXwfgBdM/yCWCEHBsdWe6kjgw4w0DghBkc3RyupJfBuMNBgcCASAICQB4AfoA9AQw+CdvIjBQCqEhvvLgUIIQcGx1Z4MesXCAGFAEywUmzxZY+gIZ9ADLaRfLH1Jgyz8gyYBA+wAGAIpQBIEBCPRZMO1E0IEBQNcgyAHPFvQAye1UAXKwjiOCEGRzdHKDHrFwgBhQBcsFUAPPFiP6AhPLassfyz/JgED7AJJfA+ICASAKCwBZvSQrb2omhAgKBrkPoCGEcNQICEekk30pkQzmkD6f+YN4EoAbeBAUiYcVnzGEAgFYDA0AEbjJftRNDXCx+AA9sp37UTQgQFA1yH0BDACyMoHy//J0AGBAQj0Cm+hMYAIBIA4PABmtznaiaEAga5Drhf/AABmvHfaiaEAQa5DrhY/AAG7SB/oA1NQi+QAFyMoHFcv/ydB3dIAYyMsFywIizxZQBfoCFMtrEszMyXP7AMhAFIEBCPRR8qcCAHCBAQjXGPoA0z/IVCBHgQEI9FHyp4IQbm90ZXB0gBjIywXLAlAGzxZQBPoCFMtqEssfyz/Jc/sAAgBsgQEI1xj6ANM/MFIkgQEI9Fnyp4IQZHN0cnB0gBjIywXLAlAFzxZQA/oCE8tqyx8Syz/Jc/sAAAr0AMntVA==',
);
const WALLET_ID_BASE = 698983191;
export const WALLET_SEND_MODE = 3;
export const WALLET_MAX_TRANSFERS = 4;
// A controller lives in the masterchain and burns about 0.09 TON on approve or halt; below that the message dies without a bounce.
export const ROLE_MESSAGE_VALUE = toNano('0.4');
export const ROLE_MESSAGE_VALUE_MIN = toNano('0.2');
export const ROLE_MESSAGE_VALUE_MAX = toNano('1');

export type WalletTransfer = { to: Address; value: bigint; body?: Cell; bounce?: boolean; mode?: number };

export function walletV4(publicKey: Buffer, workchain = 0) {
  if (publicKey.length !== 32) throw new Error(`The public key is ${publicKey.length} bytes, an Ed25519 key is 32`);
  const walletId = WALLET_ID_BASE + workchain;
  const data = beginCell().storeUint(0, 32).storeUint(walletId, 32).storeBuffer(publicKey).storeBit(false).endCell();
  const init = { code: WALLET_V4R2_CODE, data };
  return { address: contractAddress(workchain, init), init, walletId };
}

export function parseWalletV4Data(data: Cell) {
  const s = data.beginParse();
  return { seqno: s.loadUint(32), walletId: s.loadUint(32), publicKey: s.loadBuffer(32), hasPlugins: s.loadBit() };
}

const roleBody = (op: number) => beginCell().storeUint(op, 32).storeUint(1, 64).endCell();

export function approveTransfer(controller: Address, value: bigint = ROLE_MESSAGE_VALUE): WalletTransfer {
  return { to: controller, value, body: roleBody(Op.controller.approve), bounce: true };
}

export function haltTransfer(target: Address, value: bigint = ROLE_MESSAGE_VALUE): WalletTransfer {
  return { to: target, value, body: roleBody(Op.halter.halt), bounce: true };
}

export function plainTransfer(to: Address, value: bigint, comment?: string, bounce = true): WalletTransfer {
  const body = comment ? beginCell().storeUint(0, 32).storeStringTail(comment).endCell() : undefined;
  return { to, value, body, bounce };
}

function transferMessage(t: WalletTransfer): Cell {
  return beginCell()
    .storeUint(0, 1)
    .storeBit(true)
    .storeBit(t.bounce ?? true)
    .storeBit(false)
    .storeUint(0, 2)
    .storeAddress(t.to)
    .storeCoins(t.value)
    .storeUint(0, 1 + 4 + 4 + 64 + 32 + 1)
    .storeBit(true)
    .storeRef(t.body ?? beginCell().endCell())
    .endCell();
}

export type SignedWalletMessage = { wallet: Address; external: Cell; hash: Buffer };

// recv_external of wallet-v4-code.fc: check_signature(slice_hash(in_msg), signature, public_key), the hash taken after the signature.
export async function signWalletV4(
  signer: HashSigner,
  args: { seqno: number; validUntil: number; transfers: WalletTransfer[]; workchain?: number },
): Promise<SignedWalletMessage> {
  if (args.transfers.length < 1 || args.transfers.length > WALLET_MAX_TRANSFERS) {
    throw new Error(`A wallet message holds 1 to ${WALLET_MAX_TRANSFERS} transfers, got ${args.transfers.length}`);
  }
  const publicKey = await signer.publicKey();
  const wallet = walletV4(publicKey, args.workchain ?? 0);
  let unsigned = beginCell().storeUint(wallet.walletId, 32).storeUint(args.validUntil, 32).storeUint(args.seqno, 32).storeUint(0, 8);
  for (const t of args.transfers) unsigned = unsigned.storeUint(t.mode ?? WALLET_SEND_MODE, 8).storeRef(transferMessage(t));
  const body = unsigned.endCell();
  const hash = body.hash();

  const signature = await signer.sign(hash);
  if (signature.length !== 64) throw new Error(`The signature is ${signature.length} bytes, an Ed25519 signature is 64`);
  if (!signVerify(hash, signature, publicKey)) {
    throw new Error('The signature does not verify against the public key: nothing is written');
  }

  let external = beginCell().storeUint(0b10, 2).storeUint(0, 2).storeAddress(wallet.address).storeCoins(0);
  if (args.seqno === 0) {
    const init = beginCell().storeUint(0, 2).storeMaybeRef(wallet.init.code).storeMaybeRef(wallet.init.data).storeBit(false).endCell();
    external = external.storeBit(true).storeBit(true).storeRef(init);
  } else {
    external = external.storeBit(false);
  }
  const signedBody = beginCell().storeBuffer(signature).storeSlice(body.beginParse()).endCell();
  return { wallet: wallet.address, external: external.storeBit(true).storeRef(signedBody).endCell(), hash };
}

export type DecodedTransfer = { mode: number; to: Address; value: bigint; bounce: boolean; body: Cell; what: string };
export type DecodedWalletMessage = {
  wallet: Address;
  hasInit: boolean;
  signature: Buffer;
  hashSigned: Buffer;
  walletId: number;
  validUntil: number;
  seqno: number;
  transfers: DecodedTransfer[];
  problems: string[];
};

function describeBody(body: Cell): { what: string; problem?: string } {
  const s = body.beginParse();
  if (s.remainingBits === 0 && s.remainingRefs === 0) return { what: 'transfer' };
  if (s.remainingBits < 32) return { what: 'unreadable body', problem: 'a body shorter than an operation code' };
  const op = s.loadUint(32);
  if (op === 0) return { what: `transfer, comment ${JSON.stringify(s.loadStringTail())}` };
  const roles: Record<number, string> = {
    [Op.controller.approve]: 'approve controller',
    [Op.controller.disapprove]: 'disapprove controller',
    [Op.halter.halt]: 'halt',
  };
  const hex = `0x${op.toString(16).padStart(8, '0')}`;
  if (!roles[op]) return { what: `unknown operation ${hex}`, problem: `unknown operation ${hex}` };
  if (s.remainingBits !== 64 || s.remainingRefs !== 0) return { what: roles[op], problem: `${roles[op]} carries data after its query id` };
  return { what: roles[op] };
}

export function decodeWalletV4External(external: Cell): DecodedWalletMessage {
  const message = loadMessage(external.beginParse());
  if (message.info.type !== 'external-in') throw new Error('Not an external message for a wallet');
  const wallet = message.info.dest;
  const problems: string[] = [];
  if (message.init) {
    const code = message.init.code?.hash().toString('hex');
    if (code !== WALLET_V4R2_CODE_HASH) problems.push(`the state init carries code ${code}, not the wallet v4R2`);
    if (!contractAddress(wallet.workChain, message.init).equals(wallet)) problems.push(`the state init does not make the address ${wallet}`);
  }

  const s = message.body.beginParse();
  const signature = s.loadBuffer(64);
  const hashSigned = s.asCell().hash();
  const walletId = s.loadUint(32);
  const validUntil = s.loadUint(32);
  const seqno = s.loadUint(32);
  const op = s.loadUint(8);
  if (walletId !== WALLET_ID_BASE + wallet.workChain) problems.push(`wallet id ${walletId}, expected ${WALLET_ID_BASE + wallet.workChain}`);

  const transfers: DecodedTransfer[] = [];
  if (op !== 0) {
    problems.push(`wallet operation ${op} is a plugin operation, not a plain send`);
  } else {
    while (s.remainingRefs > 0) {
      const n = transfers.length + 1;
      const mode = s.loadUint(8);
      const inner = loadMessageRelaxed(s.loadRef().beginParse());
      if (inner.info.type !== 'internal') throw new Error(`Transfer ${n} is not an internal message`);
      const described = describeBody(inner.body);
      if (mode !== WALLET_SEND_MODE) problems.push(`transfer ${n}: send mode ${mode}, expected ${WALLET_SEND_MODE}`);
      if (inner.init) problems.push(`transfer ${n}: carries a state init`);
      if (described.problem) problems.push(`transfer ${n}: ${described.problem}`);
      transfers.push({ mode, to: inner.info.dest as Address, value: inner.info.value.coins, bounce: inner.info.bounce, body: inner.body, what: described.what });
    }
    if (s.remainingBits !== 0) problems.push('data after the last transfer');
    if (transfers.length === 0) problems.push('no transfers');
  }
  return { wallet, hasInit: !!message.init, signature, hashSigned, walletId, validUntil, seqno, transfers, problems };
}
