import { MVCC_TABLES, isConditionFailed } from '../src/lib/engine/mvcc/storage';
import { escapeIdentifier, escapeValue } from '../src/tools/dynamodb_helper';

import type { DynamoDBWithCache } from '../src/lib/dynamodb';

export async function invalidateStrayTransactions(
  dynamo: DynamoDBWithCache,
  domain: string
): Promise<void> {
  const signal = new AbortController().signal;
  const dom = escapeValue(domain);
  const txTable = escapeIdentifier(MVCC_TABLES.transaction);
  const [state] = await dynamo.queryQL({
    sql: `SELECT head_tx_id, highest_committed_tx_id, none_uncommitted_below_tx_id FROM ${escapeIdentifier(MVCC_TABLES.state)} WHERE tx_domain = ${dom}`,
    consistent: true,
    limit: 1,
    signal,
  });
  if (state === undefined) {
    return;
  }
  const floor = Number(state.none_uncommitted_below_tx_id?.N);
  const highest = Number(state.highest_committed_tx_id?.N);
  const rows = await dynamo.queryQL({
    sql: `SELECT tx_id, parent_tx_id, invalidated FROM ${txTable} WHERE tx_domain = ${dom} AND tx_id >= ${floor}`,
    consistent: true,
    signal,
  });
  const parents = new Map<number, number>();
  for (const row of rows) {
    parents.set(Number(row.tx_id?.N), Number(row.parent_tx_id?.N));
  }
  const chain = new Set<number>();
  let cursor = Number(state.head_tx_id?.N);
  while (cursor >= floor && parents.has(cursor) && !chain.has(cursor)) {
    chain.add(cursor);
    cursor = parents.get(cursor) ?? 0;
  }
  const strays = rows
    .map((row) => ({ tx: Number(row.tx_id?.N), row }))
    .filter(
      ({ tx, row }) =>
        tx !== highest && !chain.has(tx) && row.invalidated?.BOOL !== true
    );
  await Promise.all(
    strays.map(async ({ tx }) => {
      try {
        await dynamo.transactionQL(
          [
            `UPDATE ${txTable} SET invalidated = true WHERE tx_domain = ${dom} AND tx_id = ${tx} AND invalidated IS MISSING`,
          ],
          signal
        );
      } catch (err) {
        if (!isConditionFailed(err)) {
          throw err;
        }
      }
    })
  );
}
