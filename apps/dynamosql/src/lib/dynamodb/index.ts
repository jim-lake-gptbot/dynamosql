import { createHash } from 'node:crypto';

import { logger } from '@dynamosql/shared';

import { DynamoDB, resolveRegion } from '@/tools/dynamodb';
import type {
  DynamoDBConstructorParams,
  DescribeTableCommandOutput,
  CreateTableParams,
  CreateIndexParams,
  DeleteIndexParams,
} from '@/tools/dynamodb';

const TABLE_CACHE_TTL_MS = 5 * 60 * 1000;
const TABLE_LIST_CACHE_TTL_MS = 30 * 1000;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

const g_instances = new Map<string, DynamoDBWithCache>();
let g_sweepTimer: NodeJS.Timeout | undefined;

interface TableCacheEntry {
  last_updated: number;
  result: DescribeTableCommandOutput;
}

interface TableListCacheEntry {
  last_updated: number;
  result: string[];
}

export type DynamoDBWithCacheConstructorParams = DynamoDBConstructorParams;
export class DynamoDBWithCache extends DynamoDB {
  private readonly _tableCache = new Map<string, TableCacheEntry>();
  private _tableListCache: TableListCacheEntry | undefined;
  private _generation = 0;

  override async getTable(
    table: string,
    signal: AbortSignal
  ): Promise<DescribeTableCommandOutput> {
    const generation = this._generation;
    try {
      const result = await super.getTable(table, signal);
      if (result.Table?.TableStatus === 'DELETING') {
        this.invalidateTable(table);
      } else {
        if (
          result.Table !== undefined &&
          (!result.Table.KeySchema || !result.Table.AttributeDefinitions)
        ) {
          logger.error(
            'DynamoDBWithCache.getTable: partial describe:',
            table,
            result.Table.TableStatus
          );
        }
        if (generation === this._generation) {
          this._tableCache.set(table, { last_updated: Date.now(), result });
        }
      }
      return result;
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'resource_not_found') {
        this.invalidateTable(table);
      }
      throw err;
    }
  }
  async getTableCached(
    table: string,
    signal: AbortSignal
  ): Promise<DescribeTableCommandOutput> {
    const entry = this._tableCache.get(table);
    if (entry && Date.now() - entry.last_updated < TABLE_CACHE_TTL_MS) {
      return entry.result;
    }
    return this.getTable(table, signal);
  }
  override async getTableList(signal: AbortSignal): Promise<string[]> {
    const generation = this._generation;
    const result = await super.getTableList(signal);
    if (generation === this._generation) {
      this._tableListCache = { last_updated: Date.now(), result };
    }
    return result;
  }
  async getTableListCached(signal: AbortSignal): Promise<string[]> {
    const entry = this._tableListCache;
    if (entry && Date.now() - entry.last_updated < TABLE_LIST_CACHE_TTL_MS) {
      return entry.result;
    }
    return this.getTableList(signal);
  }
  override async createTable(
    params: CreateTableParams,
    signal: AbortSignal
  ): Promise<void> {
    this.invalidateTable(params.table);
    this.invalidateTableList();
    try {
      await super.createTable(params, signal);
    } finally {
      this.invalidateTable(params.table);
      this.invalidateTableList();
    }
  }
  override async createIndex(
    params: CreateIndexParams,
    signal: AbortSignal
  ): Promise<void> {
    this.invalidateTable(params.table);
    try {
      await super.createIndex(params, signal);
    } finally {
      this.invalidateTable(params.table);
    }
  }
  override async deleteIndex(
    params: DeleteIndexParams,
    signal: AbortSignal
  ): Promise<void> {
    this.invalidateTable(params.table);
    try {
      await super.deleteIndex(params, signal);
    } finally {
      this.invalidateTable(params.table);
    }
  }
  override async deleteTable(
    table: string,
    signal: AbortSignal
  ): Promise<void> {
    this.invalidateTable(table);
    this.invalidateTableList();
    try {
      await super.deleteTable(table, signal);
    } finally {
      this.invalidateTable(table);
      this.invalidateTableList();
    }
  }
  evictExpired(): void {
    const now = Date.now();
    for (const [table, entry] of this._tableCache) {
      if (now - entry.last_updated >= TABLE_CACHE_TTL_MS) {
        this._tableCache.delete(table);
      }
    }
    const listEntry = this._tableListCache;
    if (listEntry && now - listEntry.last_updated >= TABLE_LIST_CACHE_TTL_MS) {
      this._tableListCache = undefined;
    }
  }
  private invalidateTable(table: string): void {
    this._generation++;
    this._tableCache.delete(table);
  }
  private invalidateTableList(): void {
    this._generation++;
    this._tableListCache = undefined;
  }
}

export function dynamoDBKey(
  params?: DynamoDBConstructorParams
): string | undefined {
  const credentials = params?.credentials;
  if (typeof credentials === 'function') {
    return undefined;
  }
  const credentialKey = credentials
    ? createHash('sha256')
        .update(
          JSON.stringify([
            credentials.accessKeyId,
            credentials.secretAccessKey,
            credentials.sessionToken ?? '',
            credentials.expiration ? +new Date(credentials.expiration) : '',
          ])
        )
        .digest('hex')
    : 'default';
  return [
    resolveRegion(params) ?? '',
    credentialKey,
    params?.namespace ?? '',
  ].join('\u0000');
}

export function createDynamoDB(params?: DynamoDBConstructorParams) {
  const key = dynamoDBKey(params);
  if (key === undefined) {
    return new DynamoDBWithCache(params);
  }
  let instance = g_instances.get(key);
  if (instance === undefined) {
    instance = new DynamoDBWithCache(params);
    g_instances.set(key, instance);
    if (g_sweepTimer === undefined) {
      g_sweepTimer = setInterval(() => {
        for (const registered of g_instances.values()) {
          registered.evictExpired();
        }
      }, SWEEP_INTERVAL_MS);
      g_sweepTimer.unref();
    }
  }
  return instance;
}
