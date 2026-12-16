import { AsyncLocalStorage } from 'node:async_hooks';

import type { Session } from '@/session';

export interface RequestStats {
  count: number;
  errors: number;
  throttled: number;
  timerNs: bigint;
  consumedUnits: number;
  items: number;
}
export interface DynamoCounters {
  requests: number;
  errors: number;
  throttles: number;
  readUnits: number;
  writeUnits: number;
}
export interface Counters {
  questions: number;
  com: Map<string, number>;
  dynamo: DynamoCounters;
}
export interface VacuumStats {
  running: boolean;
  runCount: number;
  lastStart: number | null;
  lastEnd: number | null;
  lastDurationNs: bigint;
  lastVersionsRemoved: number;
  totalVersionsRemoved: number;
  lastTxInvalidated: number;
  lastFloor: bigint | null;
}
export interface DdlCommitStats {
  commits: number;
  retries: number;
  failed: number;
  maxRetriesOneCommit: number;
}
export interface TableIoStats {
  engine: 'RAW' | 'MEMORY' | 'MVCC';
  read: number;
  insert: number;
  update: number;
  delete: number;
}

export const processStartTime = Date.now();
export const globalCounters = createCounters();
export const requestsByOperation = new Map<string, RequestStats>();
export const requestsByTable = new Map<string, Map<string, RequestStats>>();
export const vacuumByDomain = new Map<string, VacuumStats>();
export const ddlCommitsByDomain = new Map<string, DdlCommitStats>();
export const tableIo = new Map<string, TableIoStats>();

export const sessionRegistry = new Set<Session>();

export function createCounters(): Counters {
  return {
    questions: 0,
    com: new Map(),
    dynamo: {
      requests: 0,
      errors: 0,
      throttles: 0,
      readUnits: 0,
      writeUnits: 0,
    },
  };
}

export const sessionContext = new AsyncLocalStorage<Session>();

export function tableBucket(table: string): Map<string, RequestStats> {
  let bucket = requestsByTable.get(table);
  if (bucket === undefined) {
    bucket = new Map();
    requestsByTable.set(table, bucket);
  }
  return bucket;
}
export function tableIoFor(
  database: string | null,
  table: string,
  engine: TableIoStats['engine']
): TableIoStats {
  const key = `${database ?? ''}.${table}`.toLowerCase();
  let stats = tableIo.get(key);
  if (stats === undefined) {
    stats = { engine, read: 0, insert: 0, update: 0, delete: 0 };
    tableIo.set(key, stats);
  }
  return stats;
}

export function dropTableIo(database: string, table: string): void {
  tableIo.delete(`${database}.${table}`.toLowerCase());
}
export async function* countReads<T extends unknown[]>(
  source: AsyncIterable<T>,
  stats: TableIoStats
): AsyncGenerator<T> {
  for await (const batch of source) {
    stats.read += batch.length;
    yield batch;
  }
}
export function bumpRequest(
  map: Map<string, RequestStats>,
  key: string
): RequestStats {
  let stats = map.get(key);
  if (stats === undefined) {
    stats = {
      count: 0,
      errors: 0,
      throttled: 0,
      timerNs: 0n,
      consumedUnits: 0,
      items: 0,
    };
    map.set(key, stats);
  }
  return stats;
}
