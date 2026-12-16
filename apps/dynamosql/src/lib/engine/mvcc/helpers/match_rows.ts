import type { CellRow, TableInfoMap } from '@/lib/engine';
import type { EvaluationState } from '@/lib/expression/evaluate';
import type { SourceRow } from '@/lib/handler_types';
import type { ColumnRefInfo } from '@/lib/helpers/column_ref_helper';
import { lowerKeys } from '@/lib/helpers/duplicate_update';
import { evaluateCell } from '@/lib/helpers/run_value';
import { convertTruthValue } from '@/lib/helpers/sql_conversion';
import { escapeIdentifier } from '@/tools/dynamodb_helper';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { parallelLimit } from '@/tools/parallel_limit';

import { toTableInfo } from '../catalog';
import { decodeRow } from '../select';
import { firstVisibleVersion } from '../storage';
import { declaredDataKey, isEmptyKey } from '../write';

import type { MvccContext, Snapshot, TableEncoders } from '../storage';
import type { TableDef } from '@dynamodb/mvcc-types';
import type { ColumnRef, From } from 'node-sql-parser/build/mysql';

const ROW_READ_CONCURRENCY = 16;

export interface MatchedRow {
  row: CellRow;
  version: ItemRecord;
}

export async function matchingRows(params: {
  ctx: MvccContext;
  signal: AbortSignal;
  snapshot: Snapshot;
  encoders: TableEncoders;
  table: TableDef;
  from: From;
  keys: ItemRecord[];
  where: unknown;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
}): Promise<MatchedRow[]> {
  const {
    ctx,
    signal,
    snapshot,
    encoders,
    table,
    from,
    keys,
    where,
    columnRefMap,
  } = params;
  const dataTable = escapeIdentifier(`_${table.dynamodb_table}`);
  const versions = await parallelLimit(
    keys,
    ROW_READ_CONCURRENCY,
    async (key): Promise<ItemRecord | undefined> => {
      const lookup = declaredDataKey(encoders, key);
      if (isEmptyKey(lookup.attr)) {
        return undefined;
      }
      return firstVisibleVersion(ctx, snapshot, {
        sql: `SELECT * FROM ${dataTable} WHERE ${escapeIdentifier(lookup.name)} = ? AND TX_ID <= ${snapshot.highest} ORDER BY TX_ID DESC`,
        bound: [lookup.attr],
      });
    },
    signal
  );
  const columns = toTableInfo(table).column_list.map((column) => ({
    ...column,
    name_lc: column.name.toLowerCase(),
  }));
  const tableInfoMap: TableInfoMap = new Map([
    [from, { isCaseSensitive: false, is_open: false, columns }],
  ]);
  const state: EvaluationState = {
    session: ctx.session,
    signal,
    columnRefMap,
    tableInfoMap,
    isWrite: true,
  };
  const matched: MatchedRow[] = [];
  for (const version of versions) {
    if (version === undefined || version.DELETED?.BOOL === true) {
      continue;
    }
    const row: CellRow = decodeRow(table, version);
    const sourceRow: SourceRow = {
      source: new Map([[from, lowerKeys(row)]]),
      group: null,
      result: null,
    };
    const truth = convertTruthValue(
      await evaluateCell(where, state, sourceRow)
    );
    if (truth === 1) {
      matched.push({ row, version });
    }
  }
  return matched;
}
