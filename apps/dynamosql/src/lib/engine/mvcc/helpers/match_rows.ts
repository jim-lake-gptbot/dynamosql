import type { CellRow, TableInfoMap } from '@/lib/engine';
import type {
  EvaluationState,
  GetValueResult,
} from '@/lib/expression/evaluate';
import { compileAsync } from '@/lib/expression/value';
import type { SourceRow } from '@/lib/handler_types';
import type { ColumnRefInfo } from '@/lib/helpers/column_ref_helper';
import { lowerKeys } from '@/lib/helpers/duplicate_update';
import { evaluateCompiled } from '@/lib/helpers/run_value';
import { convertTruthValue } from '@/lib/helpers/sql_conversion';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { parallelLimit } from '@/tools/parallel_limit';

import { toTableInfo } from '../catalog';
import { decodeRow } from '../select';
import { firstVisibleVersion } from '../storage';
import { declaredDataKey, isEmptyKey } from '../write';

import { ExpressionNames } from './expression';

import type { MvccContext, Snapshot, TableEncoders } from '../storage';
import type { PlanRead } from '../write';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { TableDef } from '@dynamodb/mvcc-types';
import type { ColumnRef, From } from 'node-sql-parser/build/mysql';

const ROW_READ_CONCURRENCY = 16;

export interface MatchedRow {
  row: CellRow;
  version: ItemRecord;
}

export interface KeyLookup {
  name: string;
  attr: AttributeValue;
}

export async function readVersions(params: {
  ctx: MvccContext;
  signal: AbortSignal;
  snapshot: Snapshot;
  table: TableDef;
  lookups: KeyLookup[];
}): Promise<(ItemRecord | undefined)[]> {
  const { ctx, signal, snapshot, table, lookups } = params;
  const dataTable = `_${table.dynamodb_table}`;
  return parallelLimit(
    lookups,
    ROW_READ_CONCURRENCY,
    async (lookup): Promise<ItemRecord | undefined> => {
      const names = new ExpressionNames();
      return firstVisibleVersion(ctx, snapshot, {
        table: dataTable,
        keyCondition: `${names.name(lookup.name)} = ${names.value(lookup.attr)} AND ${names.name('TX_ID')} <= ${names.num(snapshot.ownTx ?? snapshot.highest)}`,
        names: names.names,
        values: names.values,
      });
    },
    signal
  );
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
}): Promise<{ matched: MatchedRow[]; reads: PlanRead[] }> {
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
  const lookups = keys
    .map((key) => declaredDataKey(encoders, key))
    .filter((lookup) => !isEmptyKey(lookup.attr));
  const reads: PlanRead[] = lookups.map((lookup) => ({
    dynamodbTable: table.dynamodb_table,
    pk: { [lookup.name]: lookup.attr },
  }));
  const versions = await readVersions({
    ctx,
    signal,
    snapshot,
    table,
    lookups,
  });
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
  let compiled: GetValueResult | undefined;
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
    compiled ??= compileAsync(where, state);
    const value = evaluateCompiled(compiled, state, sourceRow);
    const truth = convertTruthValue(
      value instanceof Promise ? await value : value
    );
    if (truth === 1) {
      matched.push({ row, version });
    }
  }
  return { matched, reads };
}
