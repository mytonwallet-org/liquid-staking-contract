import { Address, Cell, Dictionary, DictionaryValue, beginCell } from '@ton/core';
import { sign, signVerify } from '@ton/crypto';

export const MULTISIG_V1_CODE_HASH = '8ead57cd93ab9eefefdd38074969cceb5d5bee8d4971b9cb3ec5b57d0ecaf663';
export const SIGNATURE_FILE_FORMAT = 'multisig-v1-signature/1';
// multisig-code.fc throws 41 on a query it has not seen yet once its expiry is less than this away.
export const V1_NEW_QUERY_CUTOFF = 3600;

export type SignatureFile = {
  format: string;
  multisig: string;
  walletId: number;
  queryId: string;
  orderHash: string;
  signedHash: string;
  ownerId: number;
  signature: string;
};

export type MultisigV1State = {
  walletId: number;
  n: number;
  k: number;
  lastCleaned: bigint;
  owners: Map<number, Buffer>;
  pendingQueries: Cell | null;
};

const OwnerInfoValue: DictionaryValue<{ pubkey: Buffer; flood: number }> = {
  parse: (src) => ({ pubkey: src.loadBuffer(32), flood: src.loadUint(8) }),
  serialize: (v, b) => { b.storeBuffer(v.pubkey, 32).storeUint(v.flood, 8); },
};

export function parseMultisigV1Data(data: Cell): MultisigV1State {
  const s = data.beginParse();
  const walletId = s.loadUint(32);
  const n = s.loadUint(8);
  const k = s.loadUint(8);
  const lastCleaned = s.loadUintBig(64);
  const owners = new Map<number, Buffer>();
  for (const [i, o] of s.loadDict(Dictionary.Keys.Uint(8), OwnerInfoValue)) owners.set(i, o.pubkey);
  const pendingQueries = s.loadMaybeRef();
  s.endParse();
  return { walletId, n, k, lastCleaned, owners, pendingQueries };
}

export function packMultisigV1Data(state: Omit<MultisigV1State, 'pendingQueries'>, pendingQueries: Cell | null = null): Cell {
  const owners = Dictionary.empty(Dictionary.Keys.Uint(8), OwnerInfoValue);
  for (const [i, pubkey] of state.owners) owners.set(i, { pubkey, flood: 0 });
  return beginCell()
    .storeUint(state.walletId, 32)
    .storeUint(state.n, 8)
    .storeUint(state.k, 8)
    .storeUint(state.lastCleaned, 64)
    .storeDict(owners)
    .storeMaybeRef(pendingQueries)
    .endCell();
}

export function orderQueryId(order: Cell): bigint {
  return order.beginParse().loadUintBig(64);
}

const AnyValue: DictionaryValue<true> = {
  parse: () => true,
  serialize: () => { throw new Error('pending queries are read, never written'); },
};

export function pendingQueryIds(pendingQueries: Cell | null): bigint[] {
  if (!pendingQueries) return [];
  return Dictionary.loadDirect(Dictionary.Keys.BigUint(64), AnyValue, pendingQueries).keys();
}

// What every owner but the sender signs: recv_external hashes the body from wallet_id onwards.
export function querySigningHash(walletId: number, order: Cell): Buffer {
  return beginCell().storeUint(walletId, 32).storeSlice(order.beginParse()).endCell().hash();
}

export function signOrderToFile(args: {
  multisig: Address; walletId: number; order: Cell; ownerId: number; secretKey: Buffer;
}): SignatureFile {
  const signedHash = querySigningHash(args.walletId, args.order);
  return {
    format: SIGNATURE_FILE_FORMAT,
    multisig: args.multisig.toString(),
    walletId: args.walletId,
    queryId: orderQueryId(args.order).toString(),
    orderHash: args.order.hash().toString('hex'),
    signedHash: signedHash.toString('hex'),
    ownerId: args.ownerId,
    signature: sign(signedHash, args.secretKey).toString('hex'),
  };
}

export function checkSignatureFile(file: SignatureFile, multisig: Address, state: MultisigV1State, order: Cell): Buffer {
  if (file.format !== SIGNATURE_FILE_FORMAT) throw new Error(`Unknown signature file format: ${file.format}`);
  if (!Number.isInteger(file.ownerId)) throw new Error(`Bad owner id in a signature file: ${JSON.stringify(file.ownerId)}`);
  if (!Address.parse(file.multisig).equals(multisig)) throw new Error(`Signature is for multisig ${file.multisig}`);
  if (file.walletId !== state.walletId) throw new Error(`Signature is for wallet_id ${file.walletId}`);
  const signedHash = querySigningHash(state.walletId, order);
  if (file.signedHash !== signedHash.toString('hex') || file.orderHash !== order.hash().toString('hex')) {
    throw new Error(`Signature of owner ${file.ownerId} is for another order`);
  }
  const pubkey = state.owners.get(file.ownerId);
  if (!pubkey) throw new Error(`Owner ${file.ownerId} is not in the multisig`);
  const signature = Buffer.from(file.signature, 'hex');
  if (signature.length !== 64 || !signVerify(signedHash, signature, pubkey)) {
    throw new Error(`Signature of owner ${file.ownerId} does not verify`);
  }
  return signature;
}

// One external body carrying the sender's root signature and everyone else's from files:
// [512:root sig] [8:root owner] [Maybe ^(512:sig, 8:owner, Maybe ^next)] [32:wallet_id] order
export function assembleExternalBody(args: {
  multisig: Address; state: MultisigV1State; order: Cell; files: SignatureFile[];
  rootOwnerId: number; signRoot: (hash: Buffer) => Buffer;
}): Cell {
  const rootKey = args.state.owners.get(args.rootOwnerId);
  if (!rootKey) throw new Error(`Owner ${args.rootOwnerId} is not in the multisig`);
  const seen = new Set<number>([args.rootOwnerId]);
  let list: Cell | null = null;
  for (const file of [...args.files].reverse()) {
    const signature = checkSignatureFile(file, args.multisig, args.state, args.order);
    if (seen.has(file.ownerId)) throw new Error(`Owner ${file.ownerId} appears twice`);
    seen.add(file.ownerId);
    list = beginCell().storeBuffer(signature, 64).storeUint(file.ownerId, 8).storeMaybeRef(list).endCell();
  }
  if (seen.size < args.state.k) {
    throw new Error(`${seen.size} of ${args.state.k} signatures: sending now would leave the order half-signed on chain`);
  }
  const signed = beginCell()
    .storeUint(args.rootOwnerId, 8)
    .storeMaybeRef(list)
    .storeUint(args.state.walletId, 32)
    .storeSlice(args.order.beginParse())
    .endCell();
  const rootSignature = args.signRoot(signed.hash());
  if (rootSignature.length !== 64 || !signVerify(signed.hash(), rootSignature, rootKey)) {
    throw new Error(`Root signature does not verify against the key of owner ${args.rootOwnerId}`);
  }
  return beginCell().storeBuffer(rootSignature, 64).storeSlice(signed.beginParse()).endCell();
}

export type ParsedExternalBody = {
  rootOwnerId: number;
  rootSignature: Buffer;
  rootHash: Buffer;
  signatures: { ownerId: number; signature: Buffer }[];
  walletId: number;
  order: Cell;
};

export function parseExternalBody(body: Cell): ParsedExternalBody {
  const s = body.beginParse();
  const rootSignature = s.loadBuffer(64);
  const rootHash = beginCell().storeSlice(s).endCell().hash();
  const rootOwnerId = s.loadUint(8);
  const signatures: { ownerId: number; signature: Buffer }[] = [];
  let list = s.loadMaybeRef();
  while (list) {
    const ls = list.beginParse();
    signatures.push({ signature: ls.loadBuffer(64), ownerId: ls.loadUint(8) });
    list = ls.loadMaybeRef();
    ls.endParse();
  }
  const walletId = s.loadUint(32);
  return { rootOwnerId, rootSignature, rootHash, signatures, walletId, order: beginCell().storeSlice(s).endCell() };
}

// Which owners the multisig would count for this body; throws where the contract would.
export function verifyExternalBody(body: Cell, state: MultisigV1State): number[] {
  const parsed = parseExternalBody(body);
  if (parsed.walletId !== state.walletId) throw new Error(`Body is for wallet_id ${parsed.walletId}`);
  const rootKey = state.owners.get(parsed.rootOwnerId);
  if (!rootKey || !signVerify(parsed.rootHash, parsed.rootSignature, rootKey)) {
    throw new Error(`Root signature of owner ${parsed.rootOwnerId} does not verify`);
  }
  const signedHash = querySigningHash(parsed.walletId, parsed.order);
  const owners = new Set<number>([parsed.rootOwnerId]);
  for (const { ownerId, signature } of parsed.signatures) {
    const key = state.owners.get(ownerId);
    if (!key || !signVerify(signedHash, signature, key)) throw new Error(`Signature of owner ${ownerId} does not verify`);
    owners.add(ownerId);
  }
  return [...owners].sort((a, b) => a - b);
}
