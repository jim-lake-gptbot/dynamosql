import { zstdDecompressSync } from 'node:zlib';

import { MVCC_TABLES, readAttr } from '../../src/lib/engine/mvcc/storage';

import type { createDynamoDB } from '../../src/lib/dynamodb';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';

const DOMAIN = '__dynamosql_default';

export interface PhysicalChange {
  kind: string;
  table_uuid: string;
  dynamodb_table: string;
  pk?: Record<string, unknown>;
  values?: Record<string, unknown>;
  previous_row_tx_id?: number;
}

export interface TransactionPayload {
  overflow: boolean;
  changes: PhysicalChange[];
}

function requireItem(row: ItemRecord | undefined, what: string): ItemRecord {
  if (row === undefined) {
    throw new Error(`no row for ${what}`);
  }
  return row;
}

export function txReader(
  dynamo: ReturnType<typeof createDynamoDB>,
  signal: AbortSignal
) {
  async function stateRow(): Promise<ItemRecord> {
    return requireItem(
      await dynamo.getItem(
        {
          table: MVCC_TABLES.state,
          key: { tx_domain: { S: DOMAIN } },
          consistent: true,
        },
        signal
      ),
      'state'
    );
  }

  async function headTxId(): Promise<number> {
    return readAttr(await stateRow(), MVCC_TABLES.state, 'head_tx_id', 'N');
  }

  async function txRecord(tx: number): Promise<ItemRecord> {
    return requireItem(
      await dynamo.getItem(
        {
          table: MVCC_TABLES.transaction,
          key: { tx_domain: { S: DOMAIN }, tx_id: { N: String(tx) } },
          consistent: true,
        },
        signal
      ),
      `transaction ${tx}`
    );
  }

  async function txPayload(tx: number): Promise<TransactionPayload> {
    const bytes = readAttr(
      await txRecord(tx),
      MVCC_TABLES.transaction,
      'payload_zstd',
      'B'
    );
    return JSON.parse(
      zstdDecompressSync(bytes).toString('utf8')
    ) as TransactionPayload;
  }

  return { stateRow, headTxId, txRecord, txPayload };
}
