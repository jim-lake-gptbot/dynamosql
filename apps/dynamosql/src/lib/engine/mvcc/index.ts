import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { tableIoFor } from '@/lib/perf';

import * as ddl from './ddl';
import * as delete_ from './delete';
import * as insert from './insert';
import * as multi_update from './multi_update';
import * as select from './select';
import { bootstrap } from './storage';
import {
  commitTransaction,
  rollbackTransaction,
  txStateFor,
} from './transaction';
import * as update from './update';
import { vacuum } from './vacuum';

import type {
  AffectedResult,
  BeginWriteParams,
  ChangedResult,
  CommitParams,
  CreateTableParams,
  DatabaseList,
  DeleteParams,
  DropTablesParams,
  InsertParams,
  MultiDeleteParams,
  ModifyTableParams,
  MultiUpdateParams,
  OptimizeTableParams,
  RowListParams,
  RowListResult,
  RowTrackParams,
  RowTrackResult,
  TableInfoParams,
  TableList,
  TableListParams,
  UpdateParams,
} from '../index';

export { lockRows, unlockRows } from './transaction';

export async function commit(params: CommitParams): Promise<void> {
  ensureDynamodb(params);
  await commitTransaction(
    {
      dynamodb: params.dynamodb,
      session: params.session,
      signal: params.signal,
    },
    params.transaction
  );
}

export async function rollback(params: CommitParams): Promise<void> {
  ensureDynamodb(params);
  await rollbackTransaction(
    {
      dynamodb: params.dynamodb,
      session: params.session,
      signal: params.signal,
    },
    params.transaction
  );
}

export async function beginWrite(params: BeginWriteParams): Promise<void> {
  ensureDynamodb(params);
  if (params.transaction.autoCommit) {
    return;
  }
  txStateFor(
    {
      dynamodb: params.dynamodb,
      session: params.session,
      signal: params.signal,
    },
    params.transaction
  );
}

export function startRowTrack(_params: RowTrackParams): () => RowTrackResult[] {
  return () => [];
}

export async function getTableList(
  params: TableListParams
): Promise<TableList> {
  return ddl.getTableList(params);
}

export async function getDatabaseList(
  params: TableListParams
): Promise<DatabaseList> {
  return ddl.getDatabaseList(params);
}

export async function createTable(params: CreateTableParams): Promise<void> {
  ensureDynamodb(params);
  await bootstrap(params);
  await ddl.createTable(params);
}

export async function dropTables(params: DropTablesParams): Promise<void> {
  await ddl.dropTables(params);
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
  params: MultiDeleteParams
): Promise<AffectedResult> {
  return delete_.multipleDelete(params);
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
  params: MultiUpdateParams
): Promise<ChangedResult> {
  return multi_update.multipleUpdate(params);
}

export async function insertRowList(
  params: InsertParams
): Promise<AffectedResult> {
  const result = await insert.insertRowList(params);
  tableIoFor(params.database, params.table, 'MVCC').insert +=
    result.affectedRows;
  return result;
}

export async function optimizeTable(
  params: OptimizeTableParams
): Promise<{ msgType: string; msgText: string }[]> {
  ensureDynamodb(params);
  await vacuum(params);
  return [{ msgType: 'status', msgText: 'OK' }];
}
