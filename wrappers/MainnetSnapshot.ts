import * as fs from 'fs';
import { Address, Cell, Dictionary, DictionaryValue, beginCell } from '@ton/core';
import { ControllerRoles, controllerInit } from './GovernanceMigration';

export type AccountSnapshot = { balance: string; code: string; data: string };
export type Snapshot = { takenAt: number; config: string; accounts: Record<string, AccountSnapshot> };

const TONCENTER = 'https://toncenter.com/api';
// Keyless toncenter allows about one request a second.
const REQUEST_GAP_MS = 1100;
let lastRequestAt = 0;

async function toncenter<T>(pathAndQuery: string): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (process.env.TON_API_KEY) headers['X-API-Key'] = process.env.TON_API_KEY;
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    const res = await fetch(`${TONCENTER}${pathAndQuery}`, { headers });
    if (res.status === 429) continue;
    if (!res.ok) throw new Error(`toncenter ${res.status}: ${await res.text()}`);
    return await res.json() as T;
  }
  throw new Error(`toncenter kept rate-limiting ${pathAndQuery}`);
}

export async function fetchAccount(address: Address): Promise<AccountSnapshot> {
  const query = `?address=${encodeURIComponent(address.toRawString())}&include_boc=true`;
  const body = await toncenter<{ accounts: { address: string; status: string; balance: string; code_boc: string; data_boc: string }[] }>(
    `/v3/accountStates${query}`,
  );
  const acc = body.accounts.find((a) => Address.parse(a.address).equals(address));
  if (!acc || acc.status !== 'active') throw new Error(`Account ${address} is not active`);
  return { balance: acc.balance, code: acc.code_boc, data: acc.data_boc };
}

export type LiveAccount = { state: string; balance: bigint; code?: Cell; data?: Cell; syncUtime?: number };

// Asked from a liteserver, not from the indexer: the indexer has no entry at all for an address nothing was ever sent to.
export async function fetchLiveAccount(address: Address): Promise<LiveAccount> {
  const body = await toncenter<{ ok: boolean; result?: { state: string; balance: string; code: string; data: string; sync_utime?: number } }>(
    `/v2/getAddressInformation?address=${encodeURIComponent(address.toRawString())}`,
  );
  if (!body.ok || !body.result) throw new Error(`toncenter did not answer for ${address}`);
  const { state, balance, code, data, sync_utime: syncUtime } = body.result;
  if (state !== 'active' && state !== 'uninitialized') throw new Error(`Account ${address} is ${state}`);
  const active = state === 'active';
  return {
    state, balance: BigInt(balance), code: active ? Cell.fromBase64(code) : undefined, data: active ? Cell.fromBase64(data) : undefined, syncUtime,
  };
}

export async function fetchConfig(): Promise<string> {
  const body = await toncenter<{ result: { config: { bytes: string } } }>('/v2/getConfigAll');
  return body.result.config.bytes;
}

export type PoolRoles = {
  sudoer: Address | null;
  sudoerSetAt: number;
  governor: Address;
  governorUpdateAfter: number;
  interestManager: Address;
  halter: Address;
  approver: Address;
};

export type PoolState = {
  halted: boolean;
  savedValidatorSetHash: bigint;
  currentBorrowers: Address[];
  previousBorrowers: Address[];
  roles: PoolRoles;
  controllerCode: Cell;
};

const LoanValue: DictionaryValue<{ body: bigint; interest: bigint }> = {
  parse: (src) => ({ body: src.loadCoins(), interest: src.loadCoins() }),
  serialize: (v, b) => { b.storeCoins(v.body).storeCoins(v.interest); },
};

// The borrowers dictionary is keyed by the account id of a masterchain controller.
function borrowersOf(round: Cell): Address[] {
  const dict = round.beginParse().loadDict(Dictionary.Keys.Buffer(32), LoanValue);
  return dict.keys().map((hash) => new Address(-1, hash));
}

// Layout of save_data in pool_storage.func.
export function parsePoolData(data: Cell): PoolState {
  const s = data.beginParse();
  s.loadUint(8);
  const halted = s.loadBit();
  s.loadCoins();
  s.loadRef();
  s.loadUint(24);
  s.loadBit();
  s.loadBit();
  const savedValidatorSetHash = s.loadUintBig(256);
  const rounds = s.loadRef().beginParse();
  const currentBorrowers = borrowersOf(rounds.loadRef());
  const previousBorrowers = borrowersOf(rounds.loadRef());
  s.loadCoins();
  s.loadCoins();
  s.loadUint(24);
  const r = s.loadRef().beginParse();
  const sudoer = r.loadMaybeAddress();
  const sudoerSetAt = r.loadUint(48);
  const governor = r.loadAddress();
  const governorUpdateAfter = r.loadUint(48);
  const interestManager = r.loadAddress();
  const tail = r.loadRef().beginParse();
  const halter = tail.loadAddress();
  const approver = tail.loadAddress();
  const controllerCode = s.loadRef().refs[0];
  return {
    halted, savedValidatorSetHash, currentBorrowers, previousBorrowers, controllerCode,
    roles: { sudoer, sudoerSetAt, governor, governorUpdateAfter, interestManager, halter, approver },
  };
}

export type ControllerState = {
  address: Address;
  state: number;
  halted: boolean;
  approved: boolean;
  stakeAt: number;
  vsetChanges: number;
  vsetChangeTime: number;
  stakeHeldFor: number;
  borrowed: bigint;
  sudoer: Address | null;
  sudoerSetAt: number;
  controllerId: number;
  validator: Address;
  pool: Address;
  governor: Address;
  approver: Address;
  halter: Address;
};

// Layout of save_data in controller.func.
export function parseControllerData(address: Address, data: Cell): ControllerState {
  const s = data.beginParse();
  const state = s.loadUint(8);
  const halted = s.loadBit();
  const approved = s.loadBit();
  s.loadCoins();
  const stakeAt = s.loadUint(48);
  s.loadUintBig(256);
  const vsetChanges = s.loadUint(8);
  const vsetChangeTime = s.loadUint(48);
  const stakeHeldFor = s.loadUint(48);
  const borrowed = s.loadCoins();
  s.loadUint(48);
  const sudoer = s.loadMaybeAddress();
  const sudoerSetAt = s.loadUint(48);
  s.loadUint(24);
  const st = s.loadRef().beginParse();
  const controllerId = st.loadUint(32);
  const validator = st.loadAddress();
  const pool = st.loadAddress();
  const governor = st.loadAddress();
  const roles = st.loadRef().beginParse();
  const approver = roles.loadAddress();
  const halter = roles.loadAddress();
  return {
    address, state, halted, approved, stakeAt, vsetChanges, vsetChangeTime, stakeHeldFor, borrowed, sudoer, sudoerSetAt,
    controllerId, validator, pool, governor, approver, halter,
  };
}

export const CONTROLLER_IDS = [0, 1];

// Every controller of every validator the pool has lent to: a borrower names its validator,
// and the pool's own address formula gives that validator's other controller.
export async function discoverControllers(
  pool: Address, poolState: PoolState, load: (a: Address) => Promise<AccountSnapshot | undefined>,
): Promise<ControllerState[]> {
  const roles: ControllerRoles = poolState.roles;
  const validators = new Map<string, Address>();
  for (const borrower of [...poolState.currentBorrowers, ...poolState.previousBorrowers]) {
    const acc = await load(borrower);
    if (!acc) throw new Error(`Borrower ${borrower} is not active`);
    const c = parseControllerData(borrower, Cell.fromBase64(acc.data));
    validators.set(c.validator.toRawString(), c.validator);
  }
  const found: ControllerState[] = [];
  for (const validator of [...validators.values()].sort((a, b) => a.toRawString().localeCompare(b.toRawString()))) {
    for (const controllerId of CONTROLLER_IDS) {
      const { address } = controllerInit(poolState.controllerCode, controllerId, validator, pool, roles);
      const acc = await load(address);
      if (!acc) continue;
      const c = parseControllerData(address, Cell.fromBase64(acc.data));
      if (!c.pool.equals(pool) || !c.validator.equals(validator) || c.controllerId !== controllerId) {
        throw new Error(`Controller ${address} does not carry the data its address was computed from`);
      }
      found.push(c);
    }
  }
  return found;
}

export async function takeSnapshot(pool: Address, extra: Address[]): Promise<Snapshot> {
  const snapshot: Snapshot = { takenAt: Math.floor(Date.now() / 1000), config: await fetchConfig(), accounts: {} };
  const load = async (a: Address) => {
    const key = a.toRawString();
    if (!snapshot.accounts[key]) {
      try {
        snapshot.accounts[key] = await fetchAccount(a);
      } catch (e) {
        if (/is not active/.test((e as Error).message)) return undefined;
        throw e;
      }
    }
    return snapshot.accounts[key];
  };
  const poolAccount = await load(pool);
  if (!poolAccount) throw new Error(`Pool ${pool} is not active`);
  const poolState = parsePoolData(Cell.fromBase64(poolAccount.data));
  for (const c of await discoverControllers(pool, poolState, load)) await load(c.validator);
  for (const a of extra) await load(a);
  return snapshot;
}

// A snapshot file lets a run be repeated on the very same state; without one every run reads mainnet anew.
export async function loadOrTakeSnapshot(file: string | undefined, pool: Address, extra: Address[]): Promise<Snapshot> {
  if (file && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as Snapshot;
  const snapshot = await takeSnapshot(pool, extra);
  if (file) fs.writeFileSync(file, JSON.stringify(snapshot));
  return snapshot;
}

export function snapshotLoader(snapshot: Snapshot) {
  return async (a: Address) => snapshot.accounts[a.toRawString()];
}

export function addressCell(a: Address): Cell {
  return beginCell().storeAddress(a).endCell();
}
