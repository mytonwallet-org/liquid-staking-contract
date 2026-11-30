import { FlatTransactionComparable } from '@ton/test-utils';

type TransactionMatchers = { toHaveTransaction(cmp: FlatTransactionComparable): void };

// The older test-utils of this repo declares the same matcher against ton-core types,
// and its declaration wins; this pins the one that speaks @ton/core.
export function expectTx(transactions: unknown) {
  return expect(transactions) as unknown as TransactionMatchers & { not: TransactionMatchers };
}
