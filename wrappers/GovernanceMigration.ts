import { Address, Cell, Dictionary, SendMode, beginCell, contractAddress, internal, storeMessageRelaxed, toNano } from '@ton/core';
import { Op } from '../PoolConstants';

const CONTROLLER_WORKCHAIN = -1;
export const POOL_MESSAGE_VALUE = toNano('0.5');
export const CONTROLLER_MESSAGE_VALUE = toNano('0.5');
export const ORDER_SEND_MODE = 3;
// Kept on the old multisig on top of what its orders send: mode 3 skips a transfer it cannot pay for
// and still marks the order executed.
export const MULTISIG_BALANCE_RESERVE = toNano('0.5');
export const GOVERNOR_QUARANTINE = 86400;
export const SUDOER_QUARANTINE = 86400;
// The contract takes 8 cells, but an 8-cell order runs out of the 10000 gas credit before accept_message (exit -14).
export const V1_ORDER_LIMIT = { cells: 7, bits: 2048 };
// Completing a query already pending hashes the stored order and the new one before accept, about 1100 gas more:
// a pending order over this size can never be completed, every completing message dies at -14.
export const V1_COMPLETABLE_CELLS = 5;
// With a signature list in the same cell the external body has three refs left for messages.
export const V1_MAX_MESSAGES_WITH_SIGNATURE_LIST = 3;

export type Roles = {
  governor?: Address;
  interestManager?: Address;
  halter?: Address;
  approver?: Address;
};

// null revokes the sudoer: addr_none never matches assert_sender.
export function setSudoerBody(sudoer: Address | null, queryId: bigint = 1n): Cell {
  return beginCell()
    .storeUint(Op.governor.set_sudoer, 32)
    .storeUint(queryId, 64)
    .storeAddress(sudoer)
    .endCell();
}

export function prepareGovernanceMigrationBody(governorUpdateAfter: number, queryId: bigint = 1n): Cell {
  return beginCell()
    .storeUint(Op.governor.prepare_governance_migration, 32)
    .storeUint(queryId, 64)
    .storeUint(governorUpdateAfter, 48)
    .endCell();
}

export function setRolesBody(roles: Roles, queryId: bigint = 1n): Cell {
  let body = beginCell().storeUint(Op.governor.set_roles, 32).storeUint(queryId, 64);
  for (const role of [roles.governor, roles.interestManager, roles.halter, roles.approver]) {
    body = role ? body.storeBit(true).storeAddress(role) : body.storeBit(false);
  }
  return body.endCell();
}

export function sudoSendMessageBody(mode: number, message: Cell, queryId: bigint = 1n): Cell {
  return beginCell()
    .storeUint(Op.sudo.send_message, 32)
    .storeUint(queryId, 64)
    .storeUint(mode, 8)
    .storeRef(message)
    .endCell();
}

export const ELECTOR = Address.parseRaw('-1:3333333333333333333333333333333333333333333333333333333333333333');
const ELECTOR_OPERATION_VALUE = toNano('1.03');

// Sudo bypasses the controller's own wait for the unfreeze: sent before the stake is unfrozen,
// the elector answers with an error and the controller halts itself.
export function sudoRecoverStakeBody(queryId: bigint = 1n): Cell {
  const toElector = beginCell().store(storeMessageRelaxed(internal({
    to: ELECTOR,
    value: ELECTOR_OPERATION_VALUE,
    bounce: true,
    body: beginCell().storeUint(Op.elector.recover_stake, 32).storeUint(queryId, 64).endCell(),
  }))).endCell();
  return sudoSendMessageBody(SendMode.PAY_GAS_SEPARATELY, toElector, queryId);
}

export function sudoUpgradeBody(afterUpgrade: Cell, queryId: bigint = 1n): Cell {
  return beginCell()
    .storeUint(Op.sudo.upgrade, 32)
    .storeUint(queryId, 64)
    .storeMaybeRef(null)
    .storeMaybeRef(null)
    .storeMaybeRef(afterUpgrade)
    .endCell();
}

export type ControllerRoles = { governor: Address; approver: Address; halter: Address };

// restore_roles from contracts/rollback_roles.func, pinned so a decoder needs no compiler to recognise it.
export const RESTORE_ROLES_CODE_HASH = '1a8f9c451815a8ddb59e9a50aad95aa8de87415b5eba05f03461b3f8a0a7fb67';
// PUSHSLICE <governor halter approver> JMPREF <restore_roles>: the roles ride inline instead of in a cell of their own,
// which keeps Rollback at 5 cells, the most a copy pending on chain can still be completed with.
const PUSHSLICE_LONG = 0x8d;
const JMPREF = 0xdb3d;

export function restoreRolesAfterUpgrade(restoreRolesCode: Cell, roles: ControllerRoles): Cell {
  if (restoreRolesCode.hash().toString('hex') !== RESTORE_ROLES_CODE_HASH) {
    throw new Error(`restore_roles code hash ${restoreRolesCode.hash().toString('hex')} is not the pinned ${RESTORE_ROLES_CODE_HASH}`);
  }
  const params = beginCell()
    .storeAddress(roles.governor)
    .storeAddress(roles.halter)
    .storeAddress(roles.approver)
    .endCell();
  // 8D r:3 xx:7 then 8xx+6 data bits closed by a completion tag, a 1 and zeros, which the TVM strips.
  const xx = Math.ceil((params.bits.length + 1 - 6) / 8);
  const padding = 8 * xx + 6 - params.bits.length;
  return beginCell()
    .storeUint(PUSHSLICE_LONG, 8).storeUint(0, 3).storeUint(xx, 7)
    .storeSlice(params.beginParse()).storeUint(1 << (padding - 1), padding)
    .storeUint(JMPREF, 16).storeRef(restoreRolesCode)
    .endCell();
}

// Anything but the exact cell restoreRolesAfterUpgrade builds from the roles it carries is unknown code.
export function parseRestoreRolesAfterUpgrade(afterUpgrade: Cell): ControllerRoles | null {
  if (afterUpgrade.refs.length !== 1 || afterUpgrade.refs[0].hash().toString('hex') !== RESTORE_ROLES_CODE_HASH) return null;
  try {
    const s = afterUpgrade.beginParse();
    s.skip(8 + 3 + 7);
    const roles = { governor: s.loadAddress(), halter: s.loadAddress(), approver: s.loadAddress() };
    return restoreRolesAfterUpgrade(afterUpgrade.refs[0], roles).hash().equals(afterUpgrade.hash()) ? roles : null;
  } catch {
    return null;
  }
}

// Mirrors controller_init_state in address_calculations.func, so a controller can be
// deployed and approved under the new roles before the pool switches to them.
export function controllerInit(controllerCode: Cell, controllerId: number, validator: Address, pool: Address, roles: ControllerRoles) {
  const staticData = beginCell()
    .storeUint(controllerId, 32)
    .storeAddress(validator)
    .storeAddress(pool)
    .storeAddress(roles.governor)
    .storeRef(beginCell().storeAddress(roles.approver).storeAddress(roles.halter).endCell())
    .endCell();
  const data = beginCell()
    .storeUint(0, 8)
    .storeBit(false)
    .storeBit(false)
    .storeCoins(0)
    .storeUint(0, 48)
    .storeUint(0, 256)
    .storeUint(0, 8)
    .storeUint(0, 48)
    .storeUint(0, 48)
    .storeCoins(0)
    .storeUint(0, 48)
    .storeUint(0, 2)
    .storeUint(0, 48)
    .storeUint(0, 24)
    .storeRef(staticData)
    .endCell();
  const init = { code: controllerCode, data };
  return { init, address: contractAddress(CONTROLLER_WORKCHAIN, init) };
}

export type OrderMessage = { to: Address; value: bigint; body: Cell; mode?: number };

// Same bits as createInternalMessage in multisig-dapp. The body always goes into a ref:
// the dapp shows an order by reading msg.refs[0] and breaks on an inlined body.
export function orderMessage(m: OrderMessage): Cell {
  return beginCell()
    .storeUint(0, 1)
    .storeBit(true)
    .storeBit(true)
    .storeBit(false)
    .storeUint(0, 2)
    .storeAddress(m.to)
    .storeCoins(m.value)
    .storeUint(0, 1 + 4 + 4 + 64 + 32 + 1)
    .storeBit(true)
    .storeRef(m.body)
    .endCell();
}

// multisig v1 order: [64:queryId = expireAt << 32 | nonce] then per message [8:mode] [^message]
export function buildOrder(messages: OrderMessage[], expireAt: number, nonce: number): Cell {
  if (messages.length < 1 || messages.length > V1_MAX_MESSAGES_WITH_SIGNATURE_LIST) {
    throw new Error(`An order holds 1 to ${V1_MAX_MESSAGES_WITH_SIGNATURE_LIST} messages, got ${messages.length}`);
  }
  if (!Number.isInteger(nonce) || nonce < 0 || nonce > 0xffffffff) throw new Error(`Bad nonce ${nonce}`);
  let order = beginCell().storeUint((BigInt(expireAt) << 32n) | BigInt(nonce), 64);
  for (const m of messages) order = order.storeUint(m.mode ?? ORDER_SEND_MODE, 8).storeRef(orderMessage(m));
  const cell = order.endCell();
  assertOrderFits(cell);
  return cell;
}

// calc_boc_size in multisig-code.fc: the tree under the order without its query id, shared cells counted each time.
export function measureOrder(order: Cell): { cells: number; bits: number } {
  const walk = (c: Cell): { cells: number; bits: number } => c.refs.map(walk).reduce(
    (a, b) => ({ cells: a.cells + b.cells, bits: a.bits + b.bits }),
    { cells: 1, bits: c.bits.length },
  );
  const size = walk(order);
  return { cells: size.cells, bits: size.bits - 64 };
}

export function assertOrderFits(order: Cell) {
  const { cells, bits } = measureOrder(order);
  if (cells > V1_ORDER_LIMIT.cells || bits > V1_ORDER_LIMIT.bits) {
    throw new Error(`Order is ${cells} cells / ${bits} bits, the multisig takes at most ${V1_ORDER_LIMIT.cells} / ${V1_ORDER_LIMIT.bits}`);
  }
}

export const MultisigV2Op = {
  new_order: 0xf718510f,
  execute: 0x75097f5d,
  init: 0x9c73fba2,
  approve: 0xa762230f,
  actions: { send_message: 0xf1381e5b, update_multisig_params: 0x1d0cfbd3 },
};

export type V2Transfer = { to: Address; value: bigint; body: Cell };

// Bit for bit what multisig.ton.org packs for "Arbitrary order", so the order created there
// can be compared with the one emulated here by a single hash.
export function v2OrderActions(transfers: V2Transfer[]): Cell {
  const actions = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.Cell());
  transfers.forEach((t, i) => {
    const message = beginCell().store(storeMessageRelaxed({
      info: {
        type: 'internal', ihrDisabled: false, bounce: true, bounced: false, dest: t.to,
        value: { coins: t.value }, ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0,
      },
      body: t.body,
    })).endCell();
    actions.set(i, beginCell()
      .storeUint(MultisigV2Op.actions.send_message, 32)
      .storeUint(SendMode.PAY_GAS_SEPARATELY, 8)
      .storeRef(message)
      .endCell());
  });
  return beginCell().storeDictDirect(actions).endCell();
}

export function v2NewOrderBody(actions: Cell, orderSeqno: bigint, signerIndex: number, expireAt: number): Cell {
  return beginCell()
    .storeUint(MultisigV2Op.new_order, 32)
    .storeUint(0, 64)
    .storeUint(orderSeqno, 256)
    .storeBit(true)
    .storeUint(signerIndex, 8)
    .storeUint(expireAt, 48)
    .storeRef(actions)
    .endCell();
}
