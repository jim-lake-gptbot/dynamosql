import { zstdDecompressSync } from 'node:zlib';

import { SQLError } from '../../../error';
import { escapeIdentifier, escapeValue } from '../../../tools/dynamodb_helper';
import { SQLDate } from '../../types/sql_date';
import { SQLDateTime } from '../../types/sql_datetime';
import { SQLTime } from '../../types/sql_time';

import { findTable, toTableInfo } from './catalog';
import {
  MVCC_TABLES,
  isVisible,
  readAttr,
  readSnapshot,
  tableEncoders,
} from './storage';
import {
  decimalText,
  decodeDecimalCoefficient,
  doubleFromOrderedBytes,
} from './values';

import type { ItemRecord } from '../../../tools/dynamodb_helper';
import type {
  CellRow,
  CellValue,
  RowListParams,
  RowListResult,
} from '../index';
import type { MvccContext, Snapshot } from './storage';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';

const MAX_ATTEMPTS = 20;
const BATCH_SIZE = 100;
const SECONDS_PER_DAY = 86400;
const MICROS_PER_SECOND = 1000000n;
const MAX_TIME_MICROS = 3020399000000n;
const MIN_YEAR = 1901;
const MAX_YEAR = 2155;

interface ChangePayload {
  overflow?: boolean;
  changes: { dynamodb_table?: string }[];
}

export async function getRowList(
  params: RowListParams
): Promise<RowListResult> {
  const ctx: MvccContext = {
    dynamodb: params.dynamodb,
    session: params.session,
    signal: params.signal,
  };
  const snapshot = await readSnapshot(ctx);
  if (snapshot === undefined) {
    throw new SQLError({
      err: 'table_not_found',
      args: [params.list[0]?.table ?? ''],
    });
  }
  const sourceMap: RowListResult['sourceMap'] = new Map();
  const tableInfoMap: RowListResult['tableInfoMap'] = new Map();
  for (const from of params.list) {
    const def = findTable(snapshot.catalog, from.db ?? '', from.table);
    if (def === undefined) {
      throw new SQLError({ err: 'table_not_found', args: [from.table] });
    }
    const columns = toTableInfo(def).column_list.map((column) => ({
      ...column,
      name_lc: column.name.toLowerCase(),
    }));
    tableInfoMap.set(from, { isCaseSensitive: false, is_open: false, columns });
    sourceMap.set(from, rowBatches(ctx, def, snapshot));
  }
  return { sourceMap, tableInfoMap, orderMap: new Map() };
}

async function* rowBatches(
  ctx: MvccContext,
  def: TableDef,
  first: Snapshot
): AsyncIterable<CellRow[]> {
  const encoders = tableEncoders.get(def);
  if (encoders === undefined) {
    throw new Error(`mvcc table ${def.name} has no loaded index encoders`);
  }
  const dataTable = `_${def.dynamodb_table}`;
  const keyName = encoders.primary.key.name;
  let snapshot = first;
  for (let attempt = 1; ; attempt++) {
    ctx.signal?.throwIfAborted();
    let emitted = false;
    let batch: CellRow[] = [];
    let group: ItemRecord[] = [];
    let groupKey: string | undefined;

    async function closeGroup(): Promise<void> {
      const versions = group.sort(
        (a, b) =>
          readAttr(b, dataTable, 'TX_ID', 'N') -
          readAttr(a, dataTable, 'TX_ID', 'N')
      );
      group = [];
      for (const version of versions) {
        const txId = readAttr(version, dataTable, 'TX_ID', 'N');
        if (!(await isVisible(ctx, snapshot, txId))) {
          continue;
        }
        if (version.DELETED?.BOOL === true) {
          return;
        }
        const row: CellRow = {};
        for (const column of def.columns) {
          const attr = version[column.dynamodb_name];
          let value: CellValue;
          if (attr === undefined || attr.NULL === true) {
            value = null;
          } else if (attr.S !== undefined) {
            value = attr.S;
          } else if (attr.B !== undefined) {
            const bytes = attr.B;
            switch (column.mysql_type) {
              case 'DOUBLE':
              case 'FLOAT':
                value = doubleFromOrderedBytes(bytes);
                break;
              case 'DECIMAL':
                value = decimalText(column, decodeDecimalCoefficient(bytes));
                break;
              case 'JSON':
                value = zstdDecompressSync(bytes).toString('utf8');
                break;
              default:
                value = Buffer.from(bytes);
            }
          } else if (attr.N !== undefined) {
            const text = attr.N;
            switch (column.mysql_type) {
              case 'TINYINT':
              case 'SMALLINT':
              case 'MEDIUMINT':
              case 'INT':
              case 'BIGINT':
              case 'BIT': {
                if (!/^-?\d+$/.test(text)) {
                  throw storageError(column);
                }
                const big = BigInt(text);
                const safe = Number(big);
                if (Number.isSafeInteger(safe)) {
                  value = safe;
                } else if (
                  column.mysql_type === 'BIGINT' ||
                  column.mysql_type === 'BIT'
                ) {
                  value = big;
                } else {
                  throw storageError(column);
                }
                break;
              }
              case 'DECIMAL':
              case 'FLOAT':
              case 'DOUBLE': {
                value = Number(text);
                if (!Number.isFinite(value)) {
                  throw storageError(column);
                }
                break;
              }
              case 'YEAR': {
                const year = Number(text);
                if (
                  !Number.isInteger(year) ||
                  year < MIN_YEAR ||
                  year > MAX_YEAR
                ) {
                  throw storageError(column);
                }
                value = year;
                break;
              }
              case 'DATE': {
                const days = Number(text);
                if (!Number.isInteger(days)) {
                  throw storageError(column);
                }
                value = new SQLDate({
                  time: days * SECONDS_PER_DAY,
                  timeZone: '+00:00',
                });
                break;
              }
              case 'DATETIME':
              case 'TIMESTAMP': {
                const micros = BigInt(text);
                const seconds =
                  micros >= 0n
                    ? micros / MICROS_PER_SECOND
                    : (micros - MICROS_PER_SECOND + 1n) / MICROS_PER_SECOND;
                value = new SQLDateTime({
                  time: Number(seconds),
                  fraction: Number(micros - seconds * MICROS_PER_SECOND) / 1e6,
                  decimals: declaredFsp(column),
                });
                break;
              }
              case 'TIME': {
                const micros = BigInt(text);
                if (micros > MAX_TIME_MICROS || micros < -MAX_TIME_MICROS) {
                  throw storageError(column);
                }
                value = new SQLTime({
                  time: Number(micros) / 1e6,
                  decimals: declaredFsp(column),
                });
                break;
              }
              default:
                throw storageError(column);
            }
          } else {
            throw storageError(column);
          }
          row[column.column_name] = value;
        }
        batch.push(row);
        return;
      }
    }

    const scan = ctx.dynamodb.queryQLIter({
      sql: `SELECT * FROM ${escapeIdentifier(dataTable)} WHERE TX_ID <= ${snapshot.highest}`,
      consistent: true,
      signal: ctx.signal,
    });
    for await (const page of scan) {
      ctx.signal?.throwIfAborted();
      for (const item of page) {
        const attr = item[keyName];
        if (attr === undefined) {
          throw new Error(`mvcc ${dataTable} row is missing ${keyName}`);
        }
        const key =
          attr.B !== undefined
            ? `B${Buffer.from(attr.B).toString('hex')}`
            : attr.S !== undefined
              ? `S${attr.S}`
              : `N${attr.N}`;
        if (key !== groupKey) {
          await closeGroup();
          groupKey = key;
        }
        group.push(item);
      }
      if (batch.length >= BATCH_SIZE) {
        emitted = true;
        yield batch;
        batch = [];
      }
    }
    await closeGroup();

    const current = await readSnapshot(ctx);
    if (current === undefined) {
      throw new Error(
        `mvcc ${MVCC_TABLES.state} has no row for ${ctx.session.transactionDomain}`
      );
    }
    let consistent = current.floor <= snapshot.floor;
    let cursor = current.head;
    while (consistent && cursor !== snapshot.head) {
      ctx.signal?.throwIfAborted();
      if (cursor === 0) {
        consistent = false;
        break;
      }
      const [tx] = await ctx.dynamodb.queryQL({
        sql: `SELECT parent_tx_id, payload_zstd FROM ${escapeIdentifier(MVCC_TABLES.transaction)} WHERE tx_domain = ${escapeValue(ctx.session.transactionDomain)} AND tx_id = ${cursor}`,
        consistent: true,
        limit: 1,
        signal: ctx.signal,
      });
      if (tx === undefined) {
        throw new Error(
          `mvcc ${MVCC_TABLES.transaction} has no row for tx ${cursor}`
        );
      }
      const payload = JSON.parse(
        zstdDecompressSync(
          readAttr(tx, MVCC_TABLES.transaction, 'payload_zstd', 'B')
        ).toString('utf8')
      ) as ChangePayload;
      const changes = [...payload.changes];
      if (payload.overflow === true) {
        const spills = ctx.dynamodb.queryQLIter({
          sql: `SELECT * FROM ${escapeIdentifier(MVCC_TABLES.spill)} WHERE tx_id = ${cursor}`,
          consistent: true,
          signal: ctx.signal,
        });
        for await (const page of spills) {
          for (const spill of page) {
            const spilled = JSON.parse(
              zstdDecompressSync(
                readAttr(spill, MVCC_TABLES.spill, 'payload_zstd', 'B')
              ).toString('utf8')
            ) as ChangePayload;
            changes.push(...spilled.changes);
          }
        }
      }
      if (
        changes.some((change) => change.dynamodb_table === def.dynamodb_table)
      ) {
        consistent = false;
      }
      cursor = readAttr(tx, MVCC_TABLES.transaction, 'parent_tx_id', 'N');
    }

    if (!consistent) {
      if (
        emitted ||
        attempt >= MAX_ATTEMPTS ||
        current.schemaId !== snapshot.schemaId
      ) {
        throw new Error(
          'mvcc read overlapped a concurrent commit or vacuum; retry the statement'
        );
      }
      snapshot = current;
      continue;
    }
    if (batch.length > 0) {
      yield batch;
    }
    return;
  }
}

function declaredFsp(column: ColumnDef): number {
  if (column.fsp === null || column.fsp < 0 || column.fsp > 6) {
    throw storageError(column);
  }
  return column.fsp;
}

function storageError(column: ColumnDef): SQLError {
  return new SQLError({
    err: 'ER_DATA_OUT_OF_RANGE',
    args: [column.column_name],
  });
}
