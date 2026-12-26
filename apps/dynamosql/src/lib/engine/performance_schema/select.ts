import { SQLError } from '@/error';
import { snapshotLocks } from '@/lib/engine/memory/ddl_lock';
import { g_tableMap, ROW_ID_NAME, viewSize } from '@/lib/engine/memory/storage';
import type { TableData, TxMap } from '@/lib/engine/memory/storage';
import { sessionRegistry, globalCounters, processStartTime } from '@/lib/perf';
import type { Counters } from '@/lib/perf';
import type { Transaction } from '@/lib/transaction_manager';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import type { Session } from '@/session';

import { TABLE_COLUMNS, isPerformanceSchemaTable } from './schema';
import { counterRows } from './select_counters';
import {
  mvccReaderLeaseRows,
  mvccStateRows,
  mvccTableRows,
  mvccTransactionRows,
} from './select_mvcc';

import type { RowListParams, Row, RowListResult } from '../index';

export async function getRowList(
  params: RowListParams
): Promise<RowListResult> {
  const { list, session, dynamodb, signal } = params;
  const sourceMap: RowListResult['sourceMap'] = new Map();
  const tableInfoMap: RowListResult['tableInfoMap'] = new Map();
  for (const from of list) {
    const table = from.table.toLowerCase();
    if (!isPerformanceSchemaTable(table)) {
      throw new SQLError({ err: 'table_not_found', args: [from.table] });
    }
    let rows: Row[];
    const ctx = dynamodb ? { session, dynamodb, signal } : null;
    switch (table) {
      case 'mvcc_state':
        rows = ctx ? await mvccStateRows(ctx) : [];
        break;
      case 'mvcc_transactions':
        rows = ctx ? await mvccTransactionRows(ctx) : [];
        break;
      case 'mvcc_reader_leases':
        rows = ctx ? await mvccReaderLeaseRows(ctx) : [];
        break;
      case 'mvcc_tables':
        rows = ctx ? await mvccTableRows(ctx) : [];
        break;
      case 'sessions':
        rows = _sessionRows();
        break;
      case 'global_status':
        rows = _statusRows(globalCounters, [
          ['Sessions_connected', String(sessionRegistry.size)],
          [
            'Uptime',
            String(Math.floor((Date.now() - processStartTime) / 1000)),
          ],
          [
            'Open_temporary_tables',
            String(
              [...sessionRegistry].reduce(
                (sum, item) => sum + item.getTempTableCount(),
                0
              )
            ),
          ],
          ['Memory_tables', String(g_tableMap.size)],
        ]);
        break;
      case 'session_status':
        rows = _statusRows(session.counters, [
          ['Open_temporary_tables', String(session.getTempTableCount())],
        ]);
        break;
      case 'metadata_locks':
        rows = _metadataLockRows();
        break;
      case 'memory_tables':
        rows = _memoryTableRows();
        break;
      case 'memory_indexes':
        rows = _memoryIndexRows();
        break;
      default:
        rows = counterRows(table);
    }
    sourceMap.set(from, _listToIterator(rows));
    tableInfoMap.set(from, {
      isCaseSensitive: false,
      is_open: false,
      columns: TABLE_COLUMNS[table].map((column) => ({
        ...column,
        name_lc: column.name.toLowerCase(),
      })),
    });
  }
  return { sourceMap, tableInfoMap, orderMap: new Map() };
}
function _statusRows(counters: Counters, prefix: [string, string][]): Row[] {
  const entries: [string, string | number][] = [
    ...prefix,
    ['Questions', counters.questions],
    ['Com_select', counters.com.get('select') ?? 0],
    ['Com_insert', counters.com.get('insert') ?? 0],
    ['Com_update', counters.com.get('update') ?? 0],
    ['Com_delete', counters.com.get('delete') ?? 0],
    ['Com_replace', counters.com.get('replace') ?? 0],
    ['Com_create_table', counters.com.get('create_table') ?? 0],
    ['Com_alter_table', counters.com.get('alter_table') ?? 0],
    ['Com_drop_table', counters.com.get('drop_table') ?? 0],
    ['Dynamodb_requests', counters.dynamo.requests],
    ['Dynamodb_errors', counters.dynamo.errors],
    ['Dynamodb_throttles', counters.dynamo.throttles],
    ['Dynamodb_consumed_read_units', counters.dynamo.readUnits],
    ['Dynamodb_consumed_write_units', counters.dynamo.writeUnits],
  ];
  return entries.map(([name, value]) => ({
    variable_name: name,
    variable_value: String(value),
  }));
}
function _sessionRows(): Row[] {
  const now = Date.now();
  return [...sessionRegistry].map((session) => ({
    session_id: BigInt(session.threadId),
    db: session.getCurrentDatabase(),
    command: session.isRunning ? 'Query' : 'Sleep',
    time: BigInt(
      Math.floor(
        (now - (session.isRunning ? session.commandStart : session.idleStart)) /
          1000
      )
    ),
    start_time: new SQLDateTime({ time: session.startTime / 1000 }),
    in_transaction: session.getTransaction() ? 'YES' : 'NO',
    lock_owner: session.lockOwner,
    temp_tables: BigInt(session.getTempTableCount()),
  }));
}
function _metadataLockRows(): Row[] {
  const ownerByTransaction = new Map<Transaction, string>();
  const rows: Row[] = [];
  for (const session of sessionRegistry) {
    const transaction = session.getTransaction();
    if (transaction) {
      ownerByTransaction.set(transaction, session.lockOwner);
    }
    for (const key of session.heldLocks.keys()) {
      rows.push({
        object_type: 'USER LEVEL LOCK',
        object_schema: null,
        object_name: key.slice(session.transactionDomain.length + 1),
        lock_type: 'EXCLUSIVE',
        lock_status: 'GRANTED',
        lock_owner: session.lockOwner,
        wait_start: null,
      });
    }
  }
  for (const entry of snapshotLocks()) {
    const dot = entry.key.indexOf('.');
    const base = {
      object_type: 'TABLE',
      object_schema: entry.key.slice(0, dot),
      object_name: entry.key.slice(dot + 1),
    };
    for (const transaction of entry.readers) {
      rows.push({
        ...base,
        lock_type: 'SHARED',
        lock_status: 'GRANTED',
        lock_owner: ownerByTransaction.get(transaction) ?? null,
        wait_start: null,
      });
    }
    if (entry.writer) {
      rows.push({
        ...base,
        lock_type: 'EXCLUSIVE',
        lock_status: 'GRANTED',
        lock_owner: entry.writer,
        wait_start: null,
      });
    }
    for (const waiter of entry.queue) {
      rows.push({
        ...base,
        lock_type: waiter.mode === 'read' ? 'SHARED' : 'EXCLUSIVE',
        lock_status: 'PENDING',
        lock_owner: waiter.transaction
          ? (ownerByTransaction.get(waiter.transaction) ?? null)
          : (waiter.owner ?? null),
        wait_start:
          waiter.waitStart === undefined
            ? null
            : new SQLDateTime({ time: waiter.waitStart / 1000 }),
      });
    }
  }
  return rows;
}
function _memoryTableList(): { data: TableData; owner: Session | null }[] {
  const list: { data: TableData; owner: Session | null }[] = [
    ...g_tableMap.values(),
  ].map((data) => ({ data, owner: null }));
  for (const session of sessionRegistry) {
    for (const { contents } of session.getTempTableEntries()) {
      list.push({ data: contents as TableData, owner: session });
    }
  }
  return list;
}
function _hasVisiblePrimary(data: TableData): boolean {
  const first = data.primary_key.columns[0];
  return (
    first !== undefined && first.toLowerCase() !== ROW_ID_NAME.toLowerCase()
  );
}
function _memoryTableRows(): Row[] {
  const openTxMaps = [...sessionRegistry].flatMap((session) => {
    const txMap = session.getTransaction()?.getData<TxMap>('memory');
    return txMap ? [{ session, txMap }] : [];
  });
  return _memoryTableList().map(({ data, owner }) => {
    const key = `${data.database}.${data.table}`;
    let pendingRowsDelta = 0;
    let openTransactions = 0;
    for (const { session, txMap } of openTxMaps) {
      const delta = txMap[key]?.delta;
      if (
        delta &&
        (owner === null || owner === session) &&
        (delta.rows.size > 0 || delta.removed.size > 0)
      ) {
        openTransactions++;
        pendingRowsDelta += viewSize({ data, delta }) - data.row_map.size;
      }
    }
    let dataBytes = 0;
    for (const row of data.row_map.values()) {
      for (const value of Object.values(row)) {
        dataBytes +=
          typeof value === 'string' || Buffer.isBuffer(value)
            ? value.length
            : 8;
      }
    }
    return {
      table_schema: data.database,
      table_name: data.table,
      is_temporary: owner ? 'YES' : 'NO',
      owner_session_id: owner ? BigInt(owner.threadId) : null,
      table_rows: BigInt(data.row_map.size),
      pending_rows_delta: BigInt(pendingRowsDelta),
      open_transactions: BigInt(openTransactions),
      data_bytes_estimate: BigInt(dataBytes),
      index_count: BigInt(
        data.indexList.length + (_hasVisiblePrimary(data) ? 1 : 0)
      ),
      auto_increment: data.column_list.some((col) => col.autoIncrement)
        ? BigInt(data.nextAutoIncrement)
        : null,
    };
  });
}
function _memoryIndexRows(): Row[] {
  return _memoryTableList().flatMap(({ data }) => {
    const base = { table_schema: data.database, table_name: data.table };
    const rows: Row[] = _hasVisiblePrimary(data)
      ? [
          {
            ...base,
            index_name: 'PRIMARY',
            is_unique: 'YES',
            index_type: (data.primary_key.type ?? 'hash').toUpperCase(),
            column_names: data.primary_key.columns.join(','),
            entry_count: BigInt(data.row_map.size),
          },
        ]
      : [];
    for (const index of data.indexList) {
      rows.push({
        ...base,
        index_name: index.name,
        is_unique: index.unique ? 'YES' : 'NO',
        index_type: (index.type ?? 'hash').toUpperCase(),
        column_names: index.column_list.join(','),
        entry_count: BigInt(index.map.size),
      });
    }
    return rows;
  });
}
async function* _listToIterator<T>(list: T[]) {
  yield list;
}
