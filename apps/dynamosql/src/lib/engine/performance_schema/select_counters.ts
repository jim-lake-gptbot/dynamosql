import {
  ddlCommitsByDomain,
  requestsByOperation,
  requestsByTable,
  tableIo,
  vacuumByDomain,
} from '@/lib/perf';
import type { RequestStats } from '@/lib/perf';
import { SQLDateTime } from '@/lib/types/sql_datetime';

import type { Row } from '../index';
import type { PerformanceSchemaTable } from './schema';

const PICOSECONDS_PER_NANOSECOND = 1000n;

function requestColumns(stats: RequestStats): Row {
  return {
    count_star: BigInt(stats.count),
    count_errors: BigInt(stats.errors),
    count_throttled: BigInt(stats.throttled),
    sum_timer_wait: stats.timerNs * PICOSECONDS_PER_NANOSECOND,
    sum_consumed_units: stats.consumedUnits,
    sum_items: BigInt(stats.items),
  };
}

export function counterRows(table: PerformanceSchemaTable): Row[] {
  switch (table) {
    case 'table_io_waits_summary_by_table':
      return [...tableIo].map(([key, stats]) => {
        const dot = key.indexOf('.');
        const read = BigInt(stats.read);
        const insert = BigInt(stats.insert);
        const update = BigInt(stats.update);
        const remove = BigInt(stats.delete);
        return {
          object_type: 'TABLE',
          object_schema: key.slice(0, dot),
          object_name: key.slice(dot + 1),
          engine: stats.engine,
          count_read: read,
          count_insert: insert,
          count_update: update,
          count_delete: remove,
          count_star: read + insert + update + remove,
        };
      });
    case 'dynamodb_requests_summary_by_operation':
      return [...requestsByOperation].map(([operation, stats]) => ({
        operation,
        ...requestColumns(stats),
      }));
    case 'dynamodb_requests_summary_by_table':
      return [...requestsByTable].flatMap(([tableName, operations]) =>
        [...operations].map(([operation, stats]) => ({
          table_name: tableName,
          operation,
          ...requestColumns(stats),
        }))
      );
    case 'mvcc_process_vacuum':
      return [...vacuumByDomain].map(([domain, stats]) => ({
        tx_domain: domain,
        running: stats.running ? 'YES' : 'NO',
        run_count: BigInt(stats.runCount),
        last_start:
          stats.lastStart === null
            ? null
            : new SQLDateTime({ time: stats.lastStart / 1000, fraction: 0 }),
        last_end:
          stats.lastEnd === null
            ? null
            : new SQLDateTime({ time: stats.lastEnd / 1000, fraction: 0 }),
        last_duration: stats.lastDurationNs * PICOSECONDS_PER_NANOSECOND,
        last_versions_removed: BigInt(stats.lastVersionsRemoved),
        total_versions_removed: BigInt(stats.totalVersionsRemoved),
        last_tx_invalidated: BigInt(stats.lastTxInvalidated),
        last_floor: stats.lastFloor,
      }));
    case 'mvcc_process_ddl_commits':
      return [...ddlCommitsByDomain].map(([domain, stats]) => ({
        tx_domain: domain,
        count_commits: BigInt(stats.commits),
        count_retries: BigInt(stats.retries),
        count_failed: BigInt(stats.failed),
        max_retries_one_commit: BigInt(stats.maxRetriesOneCommit),
      }));
  }
  return [];
}
