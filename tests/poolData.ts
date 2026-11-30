import { Cell, beginCell } from '@ton/core';

// The pool data with only governor_update_after replaced, parsed the way load_roles does.
export function withGovernorUpdateAfter(data: Cell, value: number): Cell {
  const s = data.beginParse();
  const minters = s.loadRef();
  const roundData = s.loadRef();
  const r = s.loadRef().beginParse();
  const sudoer = r.loadMaybeAddress();
  const sudoerSetAt = r.loadUint(48);
  const governor = r.loadAddress();
  r.loadUint(48);
  const roles = beginCell()
    .storeAddress(sudoer)
    .storeUint(sudoerSetAt, 48)
    .storeAddress(governor)
    .storeUint(value, 48)
    .storeSlice(r)
    .endCell();
  return beginCell().storeRef(minters).storeRef(roundData).storeRef(roles).storeSlice(s).endCell();
}
