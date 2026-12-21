import { MVCC_TABLES, isConditionFailed } from '../src/lib/engine/mvcc/storage';

import type { DynamoDBWithCache } from '../src/lib/dynamodb';
import type { ItemRecord } from '../src/tools/dynamodb_helper';

export async function invalidateStrayTransactions(
  dynamo: DynamoDBWithCache,
  domain: string
): Promise<void> {
  const signal = new AbortController().signal;
  const state = await dynamo.getItem(
    {
      table: MVCC_TABLES.state,
      key: { tx_domain: { S: domain } },
      consistent: true,
    },
    signal
  );
  if (state === undefined) {
    return;
  }
  const floor = Number(state.compacted_below_tx_id?.N);
  const highest = Number(state.highest_committed_tx_id?.N);
  const rows: ItemRecord[] = [];
  for await (const page of dynamo.queryIter({
    table: MVCC_TABLES.transaction,
    keyCondition: 'tx_domain = :domain AND tx_id >= :floor',
    values: { ':domain': { S: domain }, ':floor': { N: String(floor) } },
    consistent: true,
    signal,
  })) {
    rows.push(...page);
  }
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
        await dynamo.updateItem(
          {
            table: MVCC_TABLES.transaction,
            key: { tx_domain: { S: domain }, tx_id: { N: String(tx) } },
            expression: 'SET invalidated = :invalidated',
            condition: 'attribute_not_exists(invalidated)',
            values: { ':invalidated': { BOOL: true } },
          },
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
