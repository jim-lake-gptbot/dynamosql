import { DynamoDB } from '@/tools/dynamodb';
import type {
  DynamoDBConstructorParams,
  DescribeTableCommandOutput,
  CreateTableParams,
  CreateIndexParams,
  DeleteIndexParams,
} from '@/tools/dynamodb';

const TABLE_CACHE_TTL_MS = 5 * 60 * 1000;
const TABLE_LIST_CACHE_TTL_MS = 30 * 1000;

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

  override async getTable(
    table: string,
    signal: AbortSignal
  ): Promise<DescribeTableCommandOutput> {
    try {
      const result = await super.getTable(table, signal);
      if (result.Table?.TableStatus === 'DELETING') {
        this._tableCache.delete(table);
      } else {
        this._tableCache.set(table, { last_updated: Date.now(), result });
      }
      return result;
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'resource_not_found') {
        this._tableCache.delete(table);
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
    const result = await super.getTableList(signal);
    this._tableListCache = { last_updated: Date.now(), result };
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
    this._tableCache.delete(params.table);
    this._tableListCache = undefined;
    try {
      await super.createTable(params, signal);
    } finally {
      this._tableCache.delete(params.table);
      this._tableListCache = undefined;
    }
  }
  override async createIndex(
    params: CreateIndexParams,
    signal: AbortSignal
  ): Promise<void> {
    this._tableCache.delete(params.table);
    try {
      await super.createIndex(params, signal);
    } finally {
      this._tableCache.delete(params.table);
    }
  }
  override async deleteIndex(
    params: DeleteIndexParams,
    signal: AbortSignal
  ): Promise<void> {
    this._tableCache.delete(params.table);
    try {
      await super.deleteIndex(params, signal);
    } finally {
      this._tableCache.delete(params.table);
    }
  }
  override async deleteTable(
    table: string,
    signal: AbortSignal
  ): Promise<void> {
    this._tableCache.delete(table);
    this._tableListCache = undefined;
    try {
      await super.deleteTable(table, signal);
    } finally {
      this._tableCache.delete(table);
      this._tableListCache = undefined;
    }
  }
}
export function createDynamoDB(params?: DynamoDBConstructorParams) {
  return new DynamoDBWithCache(params);
}
