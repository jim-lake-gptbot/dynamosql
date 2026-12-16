import { SQLError, NoSingleOperationError } from '../error';

import { resolveReferences } from './helpers/column_ref_helper';
import { beginWriteTables, makeEngineGroups } from './helpers/engine_groups';
import { runSelect } from './helpers/select_modify';
import * as SchemaManager from './schema_manager';
import * as TransactionManager from './transaction_manager';

import type { RowKey } from './engine';
import type { HandlerParams, AffectedResult } from './handler_types';
import type { RequestInfo } from './helpers/column_ref_helper';
import type { TransactionFunctionParams } from './transaction_manager';
import type { BaseFrom, Delete, From } from 'node-sql-parser/build/mysql';

// The actual runtime structure has a 'from' property, but the types say it's From & { addition?: boolean }
// The types are incomplete/wrong, so we define the actual structure
interface DeleteTableItem {
  from: From;
  addition?: boolean;
}

function isBaseFrom(from: From): from is BaseFrom {
  return 'table' in from && typeof from.table === 'string';
}

export async function query(
  params: HandlerParams<Delete>
): Promise<AffectedResult> {
  const { ast, session } = params;
  const current_database = session.getCurrentDatabase() ?? undefined;
  const requestInfo = resolveReferences(ast, current_database);
  const firstFrom = ast.from[0];
  const database =
    (firstFrom && 'db' in firstFrom ? firstFrom.db : null) ?? undefined;
  if (!database) {
    throw new SQLError('no_current_database');
  }
  return await TransactionManager.run(_runDelete, {
    ...params,
    ...requestInfo,
  });
}

async function _runDelete(
  params: TransactionFunctionParams<Delete, HandlerParams<Delete> & RequestInfo>
): Promise<AffectedResult> {
  const { ast, session, signal, dynamodb, columnRefMap, transaction } = params;
  const firstFrom = ast.from[0];
  if (!firstFrom || !isBaseFrom(firstFrom)) {
    throw new SQLError('Invalid from clause');
  }
  const writeList = ast.from.flatMap((from) =>
    isBaseFrom(from)
      ? [
          {
            database: from.db ?? session.getCurrentDatabase() ?? '',
            table: from.table,
          },
        ]
      : []
  );
  await beginWriteTables({ dynamodb, session, transaction, signal }, writeList);
  const database = firstFrom.db ?? undefined;
  const table = firstFrom.table;
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  TransactionManager.assertWritable(
    session,
    session.getTempTable(
      (database ?? '').toLowerCase(),
      table.toLowerCase()
    ) !== undefined
  );

  if (ast.from.length === 1) {
    try {
      const opts = {
        dynamodb,
        session,
        signal,
        transaction,
        from: firstFrom,
        where: ast.where,
        columnRefMap,
      };
      const result = await engine.singleDelete(opts);
      return { affectedRows: result.affectedRows };
    } catch (err) {
      if (err instanceof NoSingleOperationError) {
        return await _multipleDelete(params);
      }
      throw err;
    }
  } else {
    return await _multipleDelete(params);
  }
}

async function _multipleDelete(
  params: TransactionFunctionParams<Delete, HandlerParams<Delete> & RequestInfo>
): Promise<AffectedResult> {
  const { dynamodb, session, signal, ast, transaction } = params;
  let affectedRows = 0;

  // Get rows to delete
  const { result_list } = await runSelect(params);

  const from_list: {
    database: string;
    table: string;
    delete_list: RowKey[];
  }[] = [];

  for (const object of (ast.table ?? []) as unknown as DeleteTableItem[]) {
    const found = result_list.find((result) => result.from === object.from);
    const list = found?.list;
    if (!isBaseFrom(object.from)) {
      continue;
    }

    if (list && list.length > 0) {
      from_list.push({
        database: object.from.db ?? '',
        table: object.from.table,
        delete_list: list.map((i) => i.key),
      });
    }
  }

  if (from_list.length > 0) {
    const groups = await makeEngineGroups(
      { dynamodb, session, signal },
      from_list
    );
    for (const group of groups) {
      const { engine, list } = group;
      const opts = { dynamodb, session, transaction, list, signal };
      const result = await engine.multipleDelete(opts);
      affectedRows += result.affectedRows;
    }
  }

  return { affectedRows };
}
