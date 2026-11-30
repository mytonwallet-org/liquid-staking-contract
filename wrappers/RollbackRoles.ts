import * as fs from 'fs';
import * as path from 'path';
import { compileFunc } from '@ton-community/func-js';
import { Cell, Dictionary, DictionaryValue, beginCell } from '@ton/core';

const RESTORE_ROLES_METHOD_ID = 7777;

const CodeSegment: DictionaryValue<Cell> = {
  parse: (src) => beginCell().storeSlice(src).endCell(),
  serialize: (src, b) => { b.storeSlice(src.beginParse()); },
};

// The pool executes this cell as a bare continuation, so only the method body is shipped, not the program around it.
export async function compileRestoreRoles(): Promise<Cell> {
  const contracts = path.join(__dirname, '..', 'contracts');
  const result = await compileFunc({
    targets: ['rollback_roles.func'],
    sources: (file) => fs.readFileSync(path.join(contracts, file), 'utf8'),
  });
  if (result.status !== 'ok') throw new Error(`rollback_roles.func does not compile: ${result.message}`);
  const program = Cell.fromBase64(result.codeBoc);
  const methods = Dictionary.loadDirect(Dictionary.Keys.Uint(19), CodeSegment, program.refs[0]);
  const method = methods.get(RESTORE_ROLES_METHOD_ID);
  if (!method) throw new Error(`restore_roles (${RESTORE_ROLES_METHOD_ID}) is missing from the compiled program`);
  return method;
}
