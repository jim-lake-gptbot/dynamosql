import { SQLError } from '../../../error';

import { findTable } from './catalog';
import * as ddl from './ddl';
import * as delete_ from './delete';
import * as insert from './insert';
import * as select from './select';
import { bootstrap, readSnapshot } from './storage';
import { vacuum } from './vacuum';

import type { Session } from '../../../session';
import type { DynamoDBClient } from '../../handler_types';
import type {
  AddColumnParams,
  AffectedResult,
  CommitParams,
  CreateTableParams,
  DeleteIndexParams,
  DeleteParams,
  DropTableParams,
  IndexParams,
  InsertParams,
  MultiDeleteParams,
  MultiUpdateParams,
  RowListParams,
  RowListResult,
  TableInfoParams,
  TableListEntry,
  TableListParams,
  UpdateParams,
} from '../index';

export async function commit(_params: CommitParams): Promise<void> {}

export async function rollback(_params: CommitParams): Promise<void> {}

export async function getTableList(
  params: TableListParams
): Promise<TableListEntry[]> {
  return ddl.getTableList(params);
}

export async function createTable(params: CreateTableParams): Promise<void> {
  await bootstrap(params);
  await ddl.createTable(params);
}

export async function dropTable(params: DropTableParams): Promise<void> {
  await ddl.dropTable(params);
}

export async function getTableInfo(params: TableInfoParams) {
  return ddl.getTableInfo(params);
}

export async function createIndex(_params: IndexParams): Promise<never> {
  throw new Error('unsupported');
}

export async function deleteIndex(_params: DeleteIndexParams): Promise<never> {
  throw new Error('unsupported');
}

export async function addColumn(_params: AddColumnParams): Promise<never> {
  throw new Error('unsupported');
}

export async function getRowList(
  params: RowListParams
): Promise<RowListResult> {
  return select.getRowList(params);
}

export async function singleDelete(
  params: DeleteParams
): Promise<AffectedResult> {
  return delete_.singleDelete(params);
}

export async function multipleDelete(
  _params: MultiDeleteParams
): Promise<never> {
  throw new Error('unsupported');
}

export async function singleUpdate(_params: UpdateParams): Promise<never> {
  throw new Error('unsupported');
}

export async function multipleUpdate(
  _params: MultiUpdateParams
): Promise<never> {
  throw new Error('unsupported');
}

export async function insertRowList(
  params: InsertParams
): Promise<AffectedResult> {
  return insert.insertRowList(params);
}

export async function optimizeTable(params: {
  dynamodb: DynamoDBClient;
  session: Session;
  database: string;
  table: string;
  signal?: AbortSignal;
}): Promise<{ msgType: string; msgText: string }[]> {
  const snapshot = await readSnapshot(params);
  if (
    snapshot === undefined ||
    findTable(snapshot.catalog, params.database, params.table) === undefined
  ) {
    throw new SQLError({ err: 'table_not_found', args: [params.table] });
  }
  await vacuum(params);
  return [{ msgType: 'status', msgText: 'OK' }];
}
