import type { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';
import { createColumnDefaultFiller } from '@/lib/helpers/column_default';
import type { HashUniqueMakeKeyResult } from '@/lib/helpers/hash_unique_index';

import {
  buildIndex,
  getDefault,
  keyColumns,
  makePrimaryKey,
  MEMORY_ENGINE_COLLATIONS,
  toMemoryColumnDef,
} from './ddl';
import * as DdlLock from './ddl_lock';
import * as Storage from './storage';

import type { CellConvertFlags } from '../helpers/cell_convert';
import type {
  CellRow,
  CellValue,
  ModifyTableParams,
  ModifyTableResult,
} from '../index';
import type { MemoryColumnDef, MemoryIndex, TableData } from './storage';

interface ColumnEntry {
  source: MemoryColumnDef | undefined;
  column: MemoryColumnDef;
}

function _sameStorage(
  source: MemoryColumnDef,
  column: MemoryColumnDef
): boolean {
  return (
    source.mysqlType === column.mysqlType &&
    source.length === column.length &&
    source.precision === column.precision &&
    source.scale === column.scale &&
    source.fsp === column.fsp &&
    Boolean(source.unsigned) === Boolean(column.unsigned) &&
    source.collation === column.collation &&
    JSON.stringify(source.members) === JSON.stringify(column.members)
  );
}

function indexIdentity(
  unique: boolean,
  type: string | null,
  columnNames: string[]
): string {
  return JSON.stringify([unique, type, columnNames]);
}

const CHAR_TYPES = new Set([
  'CHAR',
  'VARCHAR',
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'BINARY',
  'VARBINARY',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
]);

export async function modifyTable(
  params: ModifyTableParams
): Promise<ModifyTableResult> {
  const { session, database, table, signal } = params;
  if (session.getTempTable(database, table)) {
    return modifyTableLocked(params);
  }
  const newDatabase = params.newDatabase ?? database;
  const newName = params.newTable ?? table;
  const keys = [
    ...new Set([`${database}.${table}`, `${newDatabase}.${newName}`]),
  ];
  return DdlLock.withWrite(keys, session, signal, () =>
    modifyTableLocked(params)
  );
}

async function modifyTableLocked(
  params: ModifyTableParams
): Promise<ModifyTableResult> {
  const { session, database, table, signal } = params;
  const temp = session.getTempTable<TableData>(database, table);
  const data = temp ?? Storage.g_tableMap.get(`${database}.${table}`);
  if (!data) {
    throw new SQLError({ err: 'table_not_found', args: [table] });
  }
  const newDatabase = params.newDatabase ?? database;
  const flags = {
    strict: session.strictMode,
    singleRow: false,
    ignore: false,
    timeZone: session.timeZone,
  };
  const newName = params.newTable ?? table;
  const moves = newName !== table || newDatabase !== database;
  if (moves) {
    const exists =
      session.getTempTable(newDatabase, newName) !== undefined ||
      Storage.g_tableMap.has(`${newDatabase}.${newName}`);
    if (exists) {
      throw new SQLError({ err: 'table_exists', args: [newName] });
    }
  }

  const existingByName = new Map(
    data.column_list.map((col) => [col.name_lc, col] as const)
  );
  const entries: ColumnEntry[] = params.column_list.map((def) => {
    const source = existingByName.get((def.oldName ?? def.name).toLowerCase());
    return {
      source,
      column: toMemoryColumnDef(
        { ...def, nullable: !def.autoIncrement && def.nullable },
        session.timeZone
      ),
    };
  });
  for (const { column } of entries) {
    if (column.name_lc === Storage.ROW_ID_NAME.toLowerCase()) {
      throw new SQLError({ err: 'ER_WRONG_COLUMN_NAME', args: [column.name] });
    }
    checkCollation(column.collation);
  }
  checkCollation(params.collation);

  const column_list = entries.map(({ column }) => column);
  const primary = params.primary_key.map((name) => name.toLowerCase());
  const oldKeys = [...data.row_map.keys()];
  let rows: CellRow[] = [...data.row_map.values()].map((row) => {
    const next: CellRow = {};
    for (const { source, column } of entries) {
      if (source) {
        next[column.name_lc] = row[source.name_lc] ?? null;
      }
    }
    return next;
  });
  let nextAutoIncrement = BigInt(data.nextAutoIncrement);

  for (const { source, column } of entries) {
    signal.throwIfAborted();
    if (source) {
      const sameStorage = _sameStorage(source, column);
      const textToText =
        CHAR_TYPES.has(source.mysqlType) && CHAR_TYPES.has(column.mysqlType);
      rows = rows.map((row) => {
        const value = row[column.name_lc] ?? null;
        if (value === null) {
          return column.nullable === false
            ? { ...row, [column.name_lc]: notNullValue(column, flags) }
            : row;
        }
        if (sameStorage) {
          return row;
        }
        try {
          return {
            ...row,
            [column.name_lc]: Storage.storeCell(value, column, flags),
          };
        } catch (err) {
          if (
            textToText &&
            err instanceof SQLError &&
            err.code === 'ER_DATA_TOO_LONG'
          ) {
            throw new SQLError({
              err: 'WARN_DATA_TRUNCATED',
              args: [column.name],
            });
          }
          throw err;
        }
      });
    } else if (!column.autoIncrement) {
      const fillFlags = { ...flags, strict: false };
      const fillValue =
        column.defaultValue ?? Storage.storeCell(null, column, fillFlags);
      const filler = createColumnDefaultFiller({
        columns: column_list,
        session,
        signal,
        convertFlags: fillFlags,
      });
      const targets = new Set([column.name_lc]);
      const filled: CellRow[] = [];
      for (const row of rows) {
        const fillResult = filler ? filler.fill(row, targets) : undefined;
        const next =
          (fillResult instanceof Promise ? await fillResult : fillResult) ??
          row;
        filled.push({
          ...next,
          [column.name_lc]: next[column.name_lc] ?? fillValue,
        });
      }
      rows = filled;
    }
    if (column.autoIncrement && !source?.autoIncrement) {
      let counter = 1n;
      rows = rows.map((row) => {
        const value = row[column.name_lc] ?? null;
        if (value === null || (value === 0 && !session.modeNoAutoValueOnZero)) {
          const filled = {
            ...row,
            [column.name_lc]: Storage.storeCell(counter, column, flags),
          };
          counter++;
          return filled;
        }
        const explicit = BigInt(value as number | bigint);
        if (explicit >= counter) {
          counter = explicit + 1n;
        }
        return row;
      });
      nextAutoIncrement = counter;
    }
  }
  for (const column of column_list) {
    if (!primary.includes(column.name_lc) || column.nullable === false) {
      continue;
    }
    column.nullable = false;
    if (column.default === null) {
      column.default = undefined;
    }
    column.defaultValue = getDefault(column, session.timeZone);
    rows = rows.map((row) =>
      (row[column.name_lc] ?? null) === null
        ? { ...row, [column.name_lc]: notNullValue(column, flags) }
        : row
    );
  }
  if (params.autoIncrementStart !== undefined) {
    nextAutoIncrement = params.autoIncrementStart;
  }

  if (params.primaryType === 'btree') {
    throw new SQLError({
      err: 'ER_PK_INDEX_TYPE_UNSUPPORTED',
      args: ['BTREE'],
    });
  }
  const { primary_key, primaryKeyType } = makePrimaryKey(
    column_list,
    primary,
    params.primaryType
  );
  const autoColumn = column_list.find((col) => col.autoIncrement);
  const oldRenames = new Map<string, string>();
  const unchangedStorage = new Set<string>();
  for (const { source, column } of entries) {
    if (source === undefined) {
      continue;
    }
    oldRenames.set(source.name_lc, column.name_lc);
    if (_sameStorage(source, column)) {
      unchangedStorage.add(source.name_lc);
    }
  }
  const keepRowKeys =
    primary.length === 0 && data.primary_key.columns.length === 0;
  const rowKeysKept =
    keepRowKeys ||
    (primary_key.type === data.primary_key.type &&
      primary.length === data.primary_key.columns.length &&
      primary.every(
        (name, index) =>
          data.primary_key.columns[index] === name &&
          oldRenames.get(name) === name &&
          unchangedStorage.has(name)
      ));
  const row_map = new Map<HashUniqueMakeKeyResult, CellRow>();
  for (const [index, row] of rows.entries()) {
    const key = keepRowKeys
      ? (oldKeys[index] ?? Storage.nextRowId())
      : primary.length === 0
        ? Storage.nextRowId()
        : Storage.primaryKeyOf(primary_key, row);
    if (row_map.has(key)) {
      throw new SQLError({
        err: 'dup_primary_key_entry',
        args: ['PRIMARY', primary.map((name) => row[name]).join('-')],
      });
    }
    row_map.set(key, row);
    if (autoColumn) {
      const value = row[autoColumn.name_lc] ?? null;
      if (
        value !== null &&
        BigInt(value as number | bigint) >= nextAutoIncrement
      ) {
        nextAutoIncrement = BigInt(value as number | bigint) + 1n;
      }
    }
  }
  const remaining = rowKeysKept ? [...data.indexList] : [];
  const indexDefs = [
    ...params.unique_list.map((def) => ({ def, unique: true })),
    ...params.index_list.map((def) => ({ def, unique: false })),
  ];
  const indexList: MemoryIndex[] = indexDefs.map(({ def, unique }) => {
    if (def.name.toLowerCase() === 'primary') {
      throw new SQLError({ err: 'ER_WRONG_NAME_FOR_INDEX', args: [def.name] });
    }
    const keyColumnList = keyColumns(
      column_list,
      def.key_list.map((key) => key.name)
    );
    const identity = indexIdentity(
      unique,
      def.type,
      keyColumnList.map((col) => col.name_lc)
    );
    const reusable = remaining.findIndex(
      (old) =>
        indexIdentity(
          old.unique,
          old.type,
          old.column_list.map((name) => oldRenames.get(name) ?? name)
        ) === identity &&
        old.column_list.every(
          (name) => oldRenames.get(name) === name && unchangedStorage.has(name)
        )
    );
    if (reusable >= 0) {
      const [old] = remaining.splice(reusable, 1);
      if (old) {
        return { ...old, name: def.name };
      }
    }
    const { keyOf, map } = buildIndex(
      keyColumnList,
      primaryKeyType,
      unique,
      def.type
    );
    for (const [pk, row] of row_map) {
      const key = keyOf(row, pk);
      if (unique && Storage.indexFind(map, key) !== undefined) {
        throw new SQLError({
          err: 'dup_primary_key_entry',
          args: [
            def.name,
            keyColumnList.map((col) => row[col.name_lc]).join('-'),
          ],
        });
      }
      Storage.indexAdd(map, key, pk);
    }
    return {
      name: def.name,
      unique,
      type: def.type,
      column_list: keyColumnList.map((col) => col.name_lc),
      keyOf,
      map,
    };
  });

  Object.assign(data, {
    database: newDatabase,
    table: newName,
    collation: params.collation,
    comment: params.comment ?? '',
    column_list,
    primary_key,
    row_map,
    indexList,
    nextAutoIncrement:
      autoColumn?.mysqlType === 'BIGINT'
        ? nextAutoIncrement
        : Number(nextAutoIncrement),
  });
  if (moves) {
    if (temp) {
      session.deleteTempTable(database, table);
      session.saveTempTable(newDatabase, newName, data);
    } else {
      Storage.deleteTable(database, table);
      Storage.saveTable(newDatabase, newName, data);
    }
  }
  return { affectedRows: row_map.size };
}

function notNullValue(
  column: MemoryColumnDef,
  flags: CellConvertFlags
): CellValue {
  if (flags.strict) {
    throw new SQLError({ err: 'WARN_DATA_TRUNCATED', args: [column.name] });
  }
  return Storage.storeCell(null, column, { ...flags, strict: false });
}

function checkCollation(value: COLLATIONS | null | undefined): void {
  if (
    value !== null &&
    value !== undefined &&
    !MEMORY_ENGINE_COLLATIONS.has(value)
  ) {
    throw new SQLError({
      err: 'ER_UNSUPPORTED_ENGINE_COLLATION',
      args: [String(value)],
    });
  }
}
