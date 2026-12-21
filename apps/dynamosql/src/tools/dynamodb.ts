import { setTimeout } from 'node:timers/promises';

import {
  DynamoDBClient,
  BatchExecuteStatementCommand,
  BatchWriteItemCommand,
  ExecuteStatementCommand,
  ExecuteTransactionCommand,
  TransactWriteItemsCommand,
  CreateTableCommand,
  DeleteItemCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  GetItemCommand,
  ListTablesCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  UpdateTableCommand,
  ProjectionType,
  KeyType,
  BillingMode,
  ReturnConsumedCapacity,
  ReturnValuesOnConditionCheckFailure,
  UpdateItemCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';

import {
  bumpRequest,
  sessionContext,
  globalCounters,
  requestsByOperation,
  tableBucket,
} from '../lib/perf';

import {
  escapeIdentifier,
  escapeValue,
  nativeToValue,
  convertValueToPQL,
  convertSuccess,
  safeConvertSuccess,
  safeConvertError,
  namespacePartiQL,
} from './dynamodb_helper';
import { parallelBatch } from './parallel_batch';
import { parallelLimit } from './parallel_limit';

import type { KeyValue, ItemRecord, NativeType } from './dynamodb_helper';
import type {
  AttributeValue,
  DynamoDBClientConfig,
  DescribeTableCommandOutput,
  KeySchemaElement,
  WriteRequest,
} from '@aws-sdk/client-dynamodb';
import type { AwsCredentialIdentity } from '@aws-sdk/types';

export type {
  AttributeValue,
  DescribeTableCommandOutput,
} from '@aws-sdk/client-dynamodb';
export type { KeyValue, ItemRecord, NativeType } from './dynamodb_helper';

// Clients without explicit credentials share one SDK client (connection pool) per region.
const g_sharedClients = new Map<string, DynamoDBClient>();
const TABLE_NAME_REGEX = /^[a-zA-Z0-9_.-]{3,255}$/;
export const QUERY_LIMIT = 5;
export const BATCH_LIMIT = 100;
const TABLE_POLL_MS = 250;
const BATCH_WRITE_MAX_KEYS = 25;
const RETRY_BASE_MS = 50;
const RETRY_CAP_MS = 2000;
const RETRY_MAX_ATTEMPTS = 10;
const READ_OPERATIONS: ReadonlySet<string> = new Set([
  'GetItem',
  'Query',
  'Scan',
  'BatchGetItem',
  'TransactGetItems',
]);
export const THROTTLE_ERRORS: ReadonlySet<string> = new Set([
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
]);

interface ErrorEntry {
  err: unknown;
  parent: unknown;
}

export interface KeyDefinition {
  name: string;
  type: 'B' | 'N' | 'S';
}
export interface DynamoDBConstructorParams {
  namespace?: string;
  region?: string;
  credentials?: AwsCredentialIdentity;
}
export interface QueryQLParams {
  sql: string;
  return?: ReturnValuesOnConditionCheckFailure;
  signal: AbortSignal;
  consistent?: boolean;
  limit?: number;
  pageSize?: number;
  bound?: AttributeValue[];
}
export interface WaitForTableParams {
  index_name?: string;
  index_deleted?: boolean;
  max_ms?: number;
  signal: AbortSignal;
}
export interface BatchQLParams {
  list: string[];
  return?: ReturnValuesOnConditionCheckFailure;
}
interface BoundStatement {
  sql: string;
  bound?: AttributeValue[];
}
export interface TransactionQLParams {
  list: (string | BoundStatement)[];
  return?: ReturnValuesOnConditionCheckFailure;
}
export interface DeleteItemsParams {
  table: string;
  key_list: string[];
  list: KeyValue[][];
}
export interface SetColumnValue {
  column: string;
  value: KeyValue;
}
export interface SetRowByKeys {
  key: string[];
  set_list: SetColumnValue[];
}
export interface UpdateItemsParams {
  table: string;
  key_list: string[];
  list: SetRowByKeys[];
}
export interface PutItemsParams {
  table: string;
  list: NativeType[];
}
export interface CreateTableParams {
  table: string;
  billing_mode?: BillingMode;
  primary_key: KeyDefinition[];
}
export interface CreateIndexParams {
  table: string;
  index_name: string;
  key_list: KeyDefinition[];
  projection_type?: ProjectionType;
}
export interface DeleteIndexParams {
  table: string;
  index_name: string;
}
export interface UpdateItemParams {
  table: string;
  key: ItemRecord;
  expression: string;
  names?: Record<string, string>;
  values: ItemRecord;
  condition?: string;
  returnValues?: 'ALL_OLD' | 'ALL_NEW';
  returnOnConditionFail?: 'ALL_OLD';
}
export interface DeleteItemParams {
  table: string;
  key: ItemRecord;
  names?: Record<string, string>;
  values?: ItemRecord;
  condition?: string;
}
export type TransactWriteEntry =
  | {
      put: {
        table: string;
        item: ItemRecord;
        condition?: string;
        names?: Record<string, string>;
        values?: ItemRecord;
      };
    }
  | {
      update: {
        table: string;
        key: ItemRecord;
        expression: string;
        names?: Record<string, string>;
        values?: ItemRecord;
        condition?: string;
      };
    }
  | {
      delete: {
        table: string;
        key: ItemRecord;
        condition?: string;
        names?: Record<string, string>;
        values?: ItemRecord;
      };
    }
  | {
      check: {
        table: string;
        key: ItemRecord;
        condition: string;
        names?: Record<string, string>;
        values?: ItemRecord;
      };
    };
export function resolveRegion(params?: DynamoDBConstructorParams) {
  return (
    params?.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION
  );
}
export class DynamoDB {
  protected readonly client: DynamoDBClient;
  public readonly namespace: string;

  constructor(params?: DynamoDBConstructorParams) {
    const region = resolveRegion(params);
    if (params?.credentials) {
      const opts: DynamoDBClientConfig = {
        region,
        credentials: params.credentials,
      };
      this.client = new DynamoDBClient(opts);
    } else {
      const key = region ?? '';
      let client = g_sharedClients.get(key);
      if (client === undefined) {
        client = new DynamoDBClient({ region });
        g_sharedClients.set(key, client);
      }
      this.client = client;
    }
    this.namespace = params?.namespace ?? '';
  }
  public queryQLIter(
    params: QueryQLParams
  ): AsyncIterableIterator<ItemRecord[]> {
    const command = new ExecuteStatementCommand({
      Statement: namespacePartiQL(params.sql, this.namespace),
      Parameters: params.bound,
      ConsistentRead: params.consistent,
      Limit: params.pageSize,
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
      ReturnValuesOnConditionCheckFailure:
        params.return ?? ReturnValuesOnConditionCheckFailure.NONE,
    });
    return this._iterSend({ command, signal: params.signal });
  }

  public queryIter(
    params: NativeReadOptions & { keyCondition: string }
  ): AsyncIterableIterator<ItemRecord[]> {
    const command = new QueryCommand({
      TableName: `${this.namespace}${params.table}`,
      KeyConditionExpression: params.keyCondition,
      FilterExpression: params.filter,
      ProjectionExpression: params.projection,
      ExpressionAttributeNames: params.names,
      ExpressionAttributeValues: params.values,
      ConsistentRead: params.consistent,
      Limit: params.limit,
      ScanIndexForward: params.forward,
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
    });
    return this._itemPages(command, params.signal);
  }
  public async queryFirst(
    params: NativeReadOptions & { keyCondition: string; limit: number }
  ): Promise<ItemRecord[]> {
    const results: ItemRecord[] = [];
    for await (const page of this.queryIter(params)) {
      results.push(...page);
      if (results.length >= params.limit) {
        break;
      }
    }
    return results.slice(0, params.limit);
  }
  public scanIter(
    params: NativeReadOptions
  ): AsyncIterableIterator<ItemRecord[]> {
    const command = new ScanCommand({
      TableName: `${this.namespace}${params.table}`,
      FilterExpression: params.filter,
      ProjectionExpression: params.projection,
      ExpressionAttributeNames: params.names,
      ExpressionAttributeValues: params.values,
      ConsistentRead: params.consistent,
      Limit: params.limit,
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
    });
    return this._itemPages(command, params.signal);
  }
  public async getItem(
    params: {
      table: string;
      key: Record<string, AttributeValue>;
      projection?: string;
      names?: Record<string, string>;
      consistent?: boolean;
    },
    signal: AbortSignal
  ): Promise<ItemRecord | undefined> {
    signal.throwIfAborted();
    const command = new GetItemCommand({
      TableName: `${this.namespace}${params.table}`,
      Key: params.key,
      ProjectionExpression: params.projection,
      ExpressionAttributeNames: params.names,
      ConsistentRead: params.consistent,
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
    });
    try {
      const result = await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
      return result.Item;
    } catch (err: unknown) {
      throw safeConvertError(err);
    }
  }

  async queryQL(params: QueryQLParams): Promise<ItemRecord[]>;
  async queryQL(list: QueryQLParams[]): Promise<ItemRecord[][]>;
  async queryQL(
    list: QueryQLParams | QueryQLParams[]
  ): Promise<ItemRecord[] | ItemRecord[][]> {
    if (!Array.isArray(list)) {
      return this._queryQL(list);
    } else {
      const signal = AbortSignal.any(list.map((item) => item.signal));
      return parallelLimit(
        list,
        QUERY_LIMIT,
        async (item) => {
          return this._queryQL(item);
        },
        signal
      );
    }
  }
  private async _queryQL(params: QueryQLParams): Promise<ItemRecord[]> {
    const command = new ExecuteStatementCommand({
      Statement: namespacePartiQL(params.sql, this.namespace),
      Parameters: params.bound,
      ReturnValuesOnConditionCheckFailure:
        params.return ?? ReturnValuesOnConditionCheckFailure.NONE,
      ConsistentRead: params.consistent,
      Limit: params.limit,
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
    });
    return this._pagedSend(command, params.signal, params.limit);
  }
  async batchQL(
    params: string[] | BatchQLParams,
    signal: AbortSignal
  ): Promise<ItemRecord[]> {
    const list = Array.isArray(params) ? params : params.list;
    const returnVal = Array.isArray(params)
      ? ReturnValuesOnConditionCheckFailure.NONE
      : (params.return ?? ReturnValuesOnConditionCheckFailure.NONE);
    const input = {
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
      Statements: list.map((sql: string) => ({
        Statement: namespacePartiQL(sql, this.namespace),
        ReturnValuesOnConditionCheckFailure: returnVal,
      })),
    };
    const command = new BatchExecuteStatementCommand(input);
    try {
      const result = await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
      const [err, ret] = convertSuccess(result);
      if (err) {
        throw err;
      }
      return ret ?? [];
    } catch (err) {
      const converted = safeConvertSuccess(err);
      if (converted[0]) {
        throw converted[0];
      }
      if (converted[1]) {
        return converted[1];
      }
      throw safeConvertError(err);
    }
  }

  async transactionQL(
    params: (string | BoundStatement)[] | TransactionQLParams,
    signal: AbortSignal
  ): Promise<ItemRecord[]> {
    const list = Array.isArray(params) ? params : params.list;
    const returnVal = Array.isArray(params)
      ? 'NONE'
      : (params.return ?? 'NONE');
    const input = {
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
      TransactStatements: list.map((statement) => {
        const { sql, bound } =
          typeof statement === 'string'
            ? { sql: statement, bound: undefined }
            : statement;
        return {
          Statement: namespacePartiQL(sql, this.namespace),
          Parameters: bound,
          ReturnValuesOnConditionCheckFailure: returnVal,
        };
      }),
    };
    const command = new ExecuteTransactionCommand(input);
    try {
      const result = await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
      const [err, ret] = convertSuccess(result);
      if (err) {
        throw err;
      }
      return ret ?? [];
    } catch (err) {
      const converted = safeConvertSuccess(err);
      if (converted[0]) {
        throw converted[0];
      }
      if (converted[1]) {
        return converted[1];
      }
      throw safeConvertError(err);
    }
  }
  async deleteItems(
    params: DeleteItemsParams,
    signal: AbortSignal
  ): Promise<ItemRecord[]> {
    const { table, key_list, list } = params;
    const prefix = `DELETE FROM ${escapeIdentifier(table)} WHERE `;
    return parallelBatch(
      list,
      BATCH_LIMIT,
      QUERY_LIMIT,
      async (batch) => {
        const sql_list: string[] = [];
        for (const item of batch) {
          const cond = key_list
            .map((key: string, j: number) => {
              const value = item[j];
              if (value === undefined) {
                throw new TypeError('missing value for key ' + key);
              }
              return `${escapeIdentifier(key)} = ${convertValueToPQL(value)}`;
            })
            .join(' AND ');
          sql_list.push(prefix + cond);
        }
        return this.transactionQL(sql_list, signal);
      },
      signal
    );
  }
  async batchDeleteKeys(params: {
    table: string;
    keys: ItemRecord[];
    signal: AbortSignal;
  }): Promise<void> {
    const { keys, signal } = params;
    if (keys.length > BATCH_WRITE_MAX_KEYS) {
      throw new RangeError(
        `batchDeleteKeys accepts at most ${BATCH_WRITE_MAX_KEYS} keys`
      );
    }
    if (keys.length === 0) {
      return;
    }
    const table = `${this.namespace}${params.table}`;
    let requests: WriteRequest[] = keys.map((key) => ({
      DeleteRequest: { Key: key },
    }));
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      let pending: WriteRequest[];
      try {
        const command = new BatchWriteItemCommand({
          RequestItems: { [table]: requests },
          ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
        });
        const result = await this._measure(command, () =>
          this.client.send(command, { abortSignal: signal })
        );
        pending = result.UnprocessedItems?.[table] ?? [];
        if (pending.length > 0) {
          for (const dynamo of [
            globalCounters.dynamo,
            sessionContext.getStore()?.counters.dynamo,
          ]) {
            if (dynamo) {
              dynamo.throttles++;
            }
          }
        }
      } catch (err) {
        const throttled = err instanceof Error && THROTTLE_ERRORS.has(err.name);
        if (!throttled || attempt >= RETRY_MAX_ATTEMPTS) {
          throw safeConvertError(err);
        }
        pending = requests;
      }
      if (pending.length === 0) {
        return;
      }
      if (attempt >= RETRY_MAX_ATTEMPTS) {
        throw new Error(
          `batchDeleteKeys: ${pending.length} keys unprocessed after ${attempt} attempts`
        );
      }
      requests = pending;
      await setTimeout(
        Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS),
        undefined,
        { signal }
      );
    }
  }
  async updateItems(
    params: UpdateItemsParams,
    signal: AbortSignal
  ): Promise<ItemRecord[]> {
    const { table, key_list, list } = params;
    const prefix = `UPDATE ${escapeIdentifier(table)} SET `;
    return parallelBatch(
      list,
      BATCH_LIMIT,
      QUERY_LIMIT,
      async (batch) => {
        const sql_list: string[] = [];
        for (const item of batch) {
          const sets = item.set_list
            .map((object) => {
              const { column, value } = object;
              return `${escapeIdentifier(column)} = ${escapeValue(value)}`;
            })
            .join(', ');
          const cond =
            ' WHERE ' +
            key_list
              .map((key: string, j: number) => {
                const value = item.key[j];
                if (value === undefined) {
                  throw new TypeError('missing value for key ' + key);
                }
                return `${escapeIdentifier(key)} = ${convertValueToPQL(value)}`;
              })
              .join(' AND ');
          sql_list.push(prefix + sets + cond);
        }
        return this.transactionQL(sql_list, signal);
      },
      signal
    );
  }
  async putItems(params: PutItemsParams, signal: AbortSignal): Promise<void> {
    const { list } = params;
    const table = `${this.namespace}${params.table}`;
    const err_list: ErrorEntry[] = [];
    try {
      await parallelBatch(
        list,
        BATCH_LIMIT,
        QUERY_LIMIT,
        async (batch, i) => {
          const input = {
            TransactItems: batch.map((item) => {
              const value = nativeToValue(item);
              return {
                Put: { TableName: table, Item: 'M' in value ? value.M : {} },
              };
            }),
          };
          const command = new TransactWriteItemsCommand(input);
          try {
            await this._measure(command, () =>
              this.client.send(command, { abortSignal: signal })
            );
          } catch (err: unknown) {
            const start = i * BATCH_LIMIT;
            if (
              err &&
              typeof err === 'object' &&
              'name' in err &&
              err.name === 'TransactionCanceledException' &&
              'CancellationReasons' in err &&
              Array.isArray(err.CancellationReasons)
            ) {
              err.CancellationReasons.forEach(
                (cancel_err: unknown, j: number) => {
                  err_list[start + j] = {
                    err: safeConvertError(cancel_err),
                    parent: cancel_err,
                  };
                }
              );
            } else {
              err_list[start] = { err: safeConvertError(err), parent: err };
            }
            throw err;
          }
        },
        signal
      );
    } catch {
      throw err_list;
    }
  }
  async transactWriteItems(
    items: TransactWriteEntry[],
    signal: AbortSignal
  ): Promise<void> {
    const command = new TransactWriteItemsCommand({
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
      TransactItems: items.map((entry) => {
        if ('put' in entry) {
          return {
            Put: {
              TableName: `${this.namespace}${entry.put.table}`,
              Item: entry.put.item,
              ConditionExpression: entry.put.condition,
              ExpressionAttributeNames: entry.put.names,
              ExpressionAttributeValues:
                entry.put.values && Object.keys(entry.put.values).length > 0
                  ? entry.put.values
                  : undefined,
              ReturnValuesOnConditionCheckFailure:
                ReturnValuesOnConditionCheckFailure.NONE,
            },
          };
        }
        if ('update' in entry) {
          const { table, key, expression, names, values, condition } =
            entry.update;
          return {
            Update: {
              TableName: `${this.namespace}${table}`,
              Key: key,
              UpdateExpression: expression,
              ConditionExpression: condition,
              ExpressionAttributeNames:
                names && Object.keys(names).length > 0 ? names : undefined,
              ExpressionAttributeValues: values,
              ReturnValuesOnConditionCheckFailure:
                ReturnValuesOnConditionCheckFailure.NONE,
            },
          };
        }
        if ('delete' in entry) {
          const { table, key, condition, names, values } = entry.delete;
          return {
            Delete: {
              TableName: `${this.namespace}${table}`,
              Key: key,
              ConditionExpression: condition,
              ExpressionAttributeNames:
                names && Object.keys(names).length > 0 ? names : undefined,
              ExpressionAttributeValues:
                values && Object.keys(values).length > 0 ? values : undefined,
              ReturnValuesOnConditionCheckFailure:
                ReturnValuesOnConditionCheckFailure.NONE,
            },
          };
        }
        const { table, key, condition, names, values } = entry.check;
        return {
          ConditionCheck: {
            TableName: `${this.namespace}${table}`,
            Key: key,
            ConditionExpression: condition,
            ExpressionAttributeNames:
              names && Object.keys(names).length > 0 ? names : undefined,
            ExpressionAttributeValues: values,
            ReturnValuesOnConditionCheckFailure:
              ReturnValuesOnConditionCheckFailure.NONE,
          },
        };
      }),
    });
    await this._measure(command, () =>
      this.client.send(command, { abortSignal: signal })
    );
  }
  async putItem(
    params: {
      table: string;
      item: ItemRecord;
      condition?: string;
      names?: Record<string, string>;
    },
    signal: AbortSignal
  ): Promise<void> {
    const command = new PutItemCommand({
      TableName: `${this.namespace}${params.table}`,
      Item: params.item,
      ConditionExpression: params.condition,
      ExpressionAttributeNames:
        params.names && Object.keys(params.names).length > 0
          ? params.names
          : undefined,
    });
    await this._measure(command, () =>
      this.client.send(command, { abortSignal: signal })
    );
  }
  async updateItem(
    params: UpdateItemParams,
    signal: AbortSignal
  ): Promise<ItemRecord | undefined> {
    const command = new UpdateItemCommand({
      TableName: `${this.namespace}${params.table}`,
      Key: params.key,
      UpdateExpression: params.expression,
      ConditionExpression: params.condition,
      ExpressionAttributeNames:
        params.names && Object.keys(params.names).length > 0
          ? params.names
          : undefined,
      ExpressionAttributeValues:
        Object.keys(params.values).length > 0 ? params.values : undefined,
      ReturnValues: params.returnValues ?? 'ALL_OLD',
      ReturnValuesOnConditionCheckFailure: params.returnOnConditionFail,
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
    });
    try {
      const result = await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
      return result.Attributes;
    } catch (err) {
      throw safeConvertError(err);
    }
  }
  async deleteItem(
    params: DeleteItemParams,
    signal: AbortSignal
  ): Promise<ItemRecord | undefined> {
    const command = new DeleteItemCommand({
      TableName: `${this.namespace}${params.table}`,
      Key: params.key,
      ConditionExpression: params.condition,
      ExpressionAttributeNames:
        params.names && Object.keys(params.names).length > 0
          ? params.names
          : undefined,
      ExpressionAttributeValues:
        params.values && Object.keys(params.values).length > 0
          ? params.values
          : undefined,
      ReturnValues: 'ALL_OLD',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      ReturnConsumedCapacity: ReturnConsumedCapacity.TOTAL,
    });
    try {
      const result = await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
      return result.Attributes;
    } catch (err) {
      throw safeConvertError(err);
    }
  }
  async getTableList(signal: AbortSignal): Promise<string[]> {
    const namespace_len = this.namespace.length;
    const command = new ListTablesCommand({ Limit: 100 });
    // Names come back sorted, so the namespace's tables are one contiguous run.
    if (TABLE_NAME_REGEX.test(this.namespace)) {
      command.input.ExclusiveStartTableName = this.namespace;
    }
    const results: string[] = [];
    for (;;) {
      signal.throwIfAborted();
      const result = await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
      for (const table of result.TableNames ?? []) {
        if (namespace_len === 0) {
          results.push(table);
        } else if (table.startsWith(this.namespace)) {
          results.push(table.substring(namespace_len));
        } else if (table > this.namespace) {
          return results;
        }
      }
      if (!result.LastEvaluatedTableName) {
        break;
      }
      command.input.ExclusiveStartTableName = result.LastEvaluatedTableName;
    }
    return results;
  }

  async getTable(
    raw_table: string,
    signal: AbortSignal
  ): Promise<DescribeTableCommandOutput> {
    const table = `${this.namespace}${raw_table}`;
    const command = new DescribeTableCommand({ TableName: table });
    try {
      return await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
    } catch (err) {
      throw safeConvertError(err);
    }
  }

  async createTable(
    params: CreateTableParams,
    signal: AbortSignal
  ): Promise<void> {
    const { billing_mode, primary_key } = params;
    const table = `${this.namespace}${params.table}`;
    const defs = primary_key.map((column) => ({
      AttributeName: column.name,
      AttributeType: column.type,
    }));
    const schema: KeySchemaElement[] = [
      { AttributeName: primary_key[0]?.name, KeyType: KeyType.HASH },
    ];
    if (primary_key[1]) {
      schema.push({
        AttributeName: primary_key[1].name,
        KeyType: KeyType.RANGE,
      });
    }
    const input = {
      TableName: table,
      BillingMode: billing_mode ?? BillingMode.PAY_PER_REQUEST,
      AttributeDefinitions: defs,
      KeySchema: schema,
    };
    const command = new CreateTableCommand(input);
    try {
      await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
    } catch (err) {
      throw safeConvertError(err);
    }
  }

  async deleteTable(raw_table: string, signal: AbortSignal): Promise<void> {
    const table = `${this.namespace}${raw_table}`;
    const command = new DeleteTableCommand({ TableName: table });
    try {
      await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
    } catch (err) {
      throw safeConvertError(err);
    }
  }

  async enableTimeToLive(
    raw_table: string,
    attribute_name: string,
    signal: AbortSignal
  ): Promise<void> {
    const command = new UpdateTimeToLiveCommand({
      TableName: `${this.namespace}${raw_table}`,
      TimeToLiveSpecification: { AttributeName: attribute_name, Enabled: true },
    });
    try {
      await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
    } catch (err) {
      throw safeConvertError(err);
    }
  }

  async createIndex(
    params: CreateIndexParams,
    signal: AbortSignal
  ): Promise<void> {
    const { index_name, key_list, projection_type } = params;
    const table = `${this.namespace}${params.table}`;
    const defs = key_list.map((item) => ({
      AttributeName: item.name,
      AttributeType: item.type,
    }));
    const schema: KeySchemaElement[] = [
      { AttributeName: key_list[0]?.name, KeyType: KeyType.HASH },
    ];
    if (key_list[1]) {
      schema.push({ AttributeName: key_list[1].name, KeyType: KeyType.RANGE });
    }
    const input = {
      TableName: table,
      AttributeDefinitions: defs,
      GlobalSecondaryIndexUpdates: [
        {
          Create: {
            IndexName: index_name,
            KeySchema: schema,
            Projection: {
              ProjectionType: projection_type ?? ProjectionType.KEYS_ONLY,
            },
          },
        },
      ],
    };
    const command = new UpdateTableCommand(input);
    try {
      await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
    } catch (err) {
      throw safeConvertError(err);
    }
  }

  async deleteIndex(
    params: DeleteIndexParams,
    signal: AbortSignal
  ): Promise<void> {
    const { index_name } = params;
    const table = `${this.namespace}${params.table}`;
    const input = {
      TableName: table,
      GlobalSecondaryIndexUpdates: [{ Delete: { IndexName: index_name } }],
    };
    const command = new UpdateTableCommand(input);
    try {
      await this._measure(command, () =>
        this.client.send(command, { abortSignal: signal })
      );
    } catch (err) {
      throw safeConvertError(err);
    }
  }

  async waitForTable(table: string, params: WaitForTableParams): Promise<void> {
    const { signal } = params;
    const deadline =
      params.max_ms === undefined ? undefined : Date.now() + params.max_ms;
    for (;;) {
      signal.throwIfAborted();
      const tableData = (await this.getTable(table, signal)).Table;
      const status = tableData?.TableStatus;
      const index_name = params.index_name;
      const transitional =
        status === 'CREATING' || status === 'UPDATING' || status === 'DELETING';
      const index = tableData?.GlobalSecondaryIndexes?.find(
        (item) => item.IndexName === index_name
      );
      const index_ready =
        index_name === undefined ||
        (params.index_deleted
          ? index === undefined
          : index?.IndexStatus === 'ACTIVE');
      if (tableData && !transitional && index_ready) {
        return;
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error(`timed out waiting for table ${table}`);
      }
      await setTimeout(TABLE_POLL_MS, undefined, { signal }).catch(
        (err: unknown) => {
          signal.throwIfAborted();
          throw err;
        }
      );
    }
  }

  private async _measure<O>(
    command: { constructor: { name: string }; input: object },
    call: () => Promise<O>
  ): Promise<O> {
    const operation = command.constructor.name.replace(/Command$/, '');
    const names: string[] = [];
    if (
      'TableName' in command.input &&
      typeof command.input.TableName === 'string'
    ) {
      names.push(command.input.TableName);
    }
    if ('RequestItems' in command.input && command.input.RequestItems) {
      names.push(...Object.keys(command.input.RequestItems));
    }
    if (command instanceof TransactWriteItemsCommand) {
      for (const entry of command.input.TransactItems ?? []) {
        const name = (
          entry.Put ??
          entry.Update ??
          entry.Delete ??
          entry.ConditionCheck
        )?.TableName;
        if (name !== undefined && !names.includes(name)) {
          names.push(name);
        }
      }
    }
    if (
      'Statement' in command.input &&
      typeof command.input.Statement === 'string'
    ) {
      const match = /\b(?:FROM|INTO|UPDATE)\s+"([^"]+)"/i.exec(
        command.input.Statement
      );
      if (match?.[1]) {
        names.push(match[1]);
      }
    }
    const tableNames = names.map((name) => this._bare(name));
    const session = sessionContext.getStore();
    const dynamoScopes = session
      ? [globalCounters.dynamo, session.counters.dynamo]
      : [globalCounters.dynamo];
    const isRead =
      operation === 'ExecuteStatement' && 'Statement' in command.input
        ? !/^\s*(INSERT|UPDATE|DELETE)\b/i.test(String(command.input.Statement))
        : READ_OPERATIONS.has(operation);
    const kind = isRead ? 'readUnits' : 'writeUnits';
    const operationStats = bumpRequest(requestsByOperation, operation);
    const tableStats = tableNames.map((name) =>
      bumpRequest(tableBucket(name), operation)
    );
    for (const stats of [operationStats, ...tableStats]) {
      stats.count++;
    }
    for (const dynamo of dynamoScopes) {
      dynamo.requests++;
    }
    const start = process.hrtime.bigint();
    try {
      const result = await call();
      const elapsed = process.hrtime.bigint() - start;
      operationStats.timerNs += elapsed;
      for (const stats of tableStats) {
        stats.timerNs += elapsed;
      }
      if (typeof result === 'object' && result !== null) {
        if ('Items' in result && Array.isArray(result.Items)) {
          operationStats.items += result.Items.length;
        }
        if ('ConsumedCapacity' in result) {
          for (const entry of [result.ConsumedCapacity].flat()) {
            if (typeof entry !== 'object' || entry === null) {
              continue;
            }
            const units =
              'CapacityUnits' in entry &&
              typeof entry.CapacityUnits === 'number'
                ? entry.CapacityUnits
                : 0;
            operationStats.consumedUnits += units;
            for (const dynamo of dynamoScopes) {
              dynamo[kind] += units;
            }
            if ('TableName' in entry && typeof entry.TableName === 'string') {
              bumpRequest(
                tableBucket(this._bare(entry.TableName)),
                operation
              ).consumedUnits += units;
            }
          }
        }
      }
      return result;
    } catch (err) {
      const throttled = err instanceof Error && THROTTLE_ERRORS.has(err.name);
      for (const stats of [operationStats, ...tableStats]) {
        stats.errors++;
        if (throttled) {
          stats.throttled++;
        }
      }
      for (const dynamo of dynamoScopes) {
        dynamo.errors++;
        if (throttled) {
          dynamo.throttles++;
        }
      }
      throw err;
    }
  }
  private _bare(name: string): string {
    return name.startsWith(this.namespace)
      ? name.substring(this.namespace.length)
      : name;
  }

  private async _pagedSend(
    command: ExecuteStatementCommand,
    signal: AbortSignal,
    limit?: number
  ): Promise<ItemRecord[]> {
    const results: ItemRecord[] = [];
    for (;;) {
      signal.throwIfAborted();
      try {
        const result = await this._measure(command, () =>
          this.client.send(command, { abortSignal: signal })
        );
        const list = convertSuccess(result)[1];
        list?.forEach((item) => {
          results.push(item);
        });
        const full = limit !== undefined && results.length >= limit;
        if (!result.NextToken || full) {
          break;
        }
        command.input.NextToken = result.NextToken;
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'Item' in err && err.Item) {
          results.push(err.Item as ItemRecord);
        }
        throw safeConvertError(err);
      }
    }
    return limit === undefined ? results : results.slice(0, limit);
  }
  private async *_itemPages(
    command: QueryCommand | ScanCommand,
    signal: AbortSignal
  ): AsyncIterableIterator<ItemRecord[]> {
    for (;;) {
      signal.throwIfAborted();
      try {
        const result = await this._measure(command, () =>
          this.client.send(command, { abortSignal: signal })
        );
        if (result.Items && result.Items.length > 0) {
          yield result.Items;
        }
        if (!result.LastEvaluatedKey) {
          break;
        }
        command.input.ExclusiveStartKey = result.LastEvaluatedKey;
      } catch (err: unknown) {
        throw safeConvertError(err);
      }
    }
  }
  private async *_iterSend(
    params: IterSendParams
  ): AsyncIterableIterator<ItemRecord[]> {
    for (;;) {
      params.signal.throwIfAborted();
      try {
        const result = await this._measure(params.command, () =>
          this.client.send(params.command, { abortSignal: params.signal })
        );
        const list = convertSuccess(result)[1];
        if (list) {
          yield list;
        }
        if (!result.NextToken) {
          break;
        }
        params.command.input.NextToken = result.NextToken;
      } catch (err: unknown) {
        throw safeConvertError(err);
      }
    }
  }
}
interface IterSendParams {
  command: ExecuteStatementCommand;
  signal: AbortSignal;
}
export interface NativeReadOptions {
  table: string;
  filter?: string;
  projection?: string;
  names?: Record<string, string>;
  values?: Record<string, AttributeValue>;
  consistent?: boolean;
  limit?: number;
  forward?: boolean;
  signal: AbortSignal;
}
