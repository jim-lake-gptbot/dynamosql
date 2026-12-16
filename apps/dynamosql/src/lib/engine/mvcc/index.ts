import type { DynamoDBClient } from '@/lib/handler_types';
import { tableIoFor } from '@/lib/perf';
import type { Session } from '@/session';

import * as ddl from './ddl';
import * as delete_ from './delete';
import * as insert from './insert';
import * as select from './select';
import { bootstrap } from './storage';
import * as update from './update';
import { vacuum } from './vacuum';

import type {
  AffectedResult,
  BeginWriteParams,
  ChangedResult,
  CommitParams,
  CreateTableParams,
  DeleteParams,
  DropTableParams,
  InsertParams,
  MultiDeleteParams,
  ModifyTableParams,
  MultiUpdateParams,
  RowListParams,
  RowListResult,
  TableInfoParams,
  TableList,
  TableListParams,
  UpdateParams,
} from '../index';

export async function commit(_params: CommitParams): Promise<void> {}

export async function rollback(_params: CommitParams): Promise<void> {}

export async function beginWrite(_params: BeginWriteParams): Promise<void> {}

export async function getTableList(
  params: TableListParams
): Promise<TableList> {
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

export async function modifyTable(_params: ModifyTableParams): Promise<never> {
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
  const result = await delete_.singleDelete(params);
  const { db, table } = params.from;
  tableIoFor(db ?? params.session.getCurrentDatabase(), table, 'MVCC').delete +=
    result.affectedRows;
  return result;
}

export async function multipleDelete(
  _params: MultiDeleteParams
): Promise<never> {
  throw new Error('unsupported');
}

export async function singleUpdate(
  params: UpdateParams
): Promise<ChangedResult> {
  const result = await update.singleUpdate(params);
  const { db, table } = params.from;
  tableIoFor(db ?? params.session.getCurrentDatabase(), table, 'MVCC').update +=
    result.changedRows;
  return result;
}

export async function multipleUpdate(
  _params: MultiUpdateParams
): Promise<never> {
  throw new Error('unsupported');
}

export async function insertRowList(
  params: InsertParams
): Promise<AffectedResult> {
  const result = await insert.insertRowList(params);
  tableIoFor(params.database, params.table, 'MVCC').insert +=
    result.affectedRows;
  return result;
}

export async function optimizeTable(params: {
  dynamodb: DynamoDBClient;
  session: Session;
  signal?: AbortSignal;
}): Promise<{ msgType: string; msgText: string }[]> {
  await vacuum(params);
  return [{ msgType: 'status', msgText: 'OK' }];
}
