import { COLLATIONS } from '../../../constants/mysql';
import { SQLError } from '../../../error';
import {
  CHARSET_DEFAULT_COLLATION_MAP,
  getCharset,
} from '../../helpers/charset';
import { createColumnDefaultFiller } from '../../helpers/column_default';
import { ascCompare } from '../../helpers/sort';
import { uniqueIndexName } from '../../helpers/unique_index';

import {
  buildIndex,
  getDefault,
  keyColumns,
  makePrimaryKey,
  MEMORY_ENGINE_COLLATIONS,
  toMemoryColumnDef,
} from './ddl';
import * as Storage from './storage';

import type { HashUniqueMakeKeyResult } from '../../helpers/hash_unique_index';
import type {
  CellRow,
  CellValue,
  ColumnPosition,
  IndexKeyPart,
  IndexType,
  ModifyTableParams,
  ModifyTableResult,
  TableChange,
} from '../index';
import type { MemoryColumnDef, MemoryIndex, TableData } from './storage';

interface IndexDef {
  name: string;
  unique: boolean;
  type: IndexType;
  column_list: string[];
}

const CHANGE_PHASE: Record<TableChange['type'], number> = {
  dropColumn: 0,
  changeColumn: 0,
  renameColumn: 0,
  setColumnDefault: 0,
  dropColumnDefault: 0,
  setColumnVisibility: 0,
  addColumn: 1,
  dropIndex: 2,
  dropPrimaryKey: 2,
  renameIndex: 2,
  setIndexVisibility: 2,
  addIndex: 3,
  addPrimaryKey: 3,
  addForeignKey: 4,
  dropForeignKey: 4,
  addCheck: 4,
  dropCheck: 4,
  dropConstraint: 4,
  setConstraintEnforced: 4,
  renameTable: 4,
  setTableOptions: 4,
  convertCharset: 4,
  orderBy: 4,
  force: 4,
  toggleKeys: 4,
  setTablespaceImport: 4,
  setAlgorithm: 4,
  setLock: 4,
  setValidation: 4,
  partitionBy: 4,
  removePartitioning: 4,
  addPartition: 4,
  reorganizePartition: 4,
  coalescePartition: 4,
  exchangePartition: 4,
  partitionOperation: 4,
};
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
const BLOB_KEY_TYPES = new Set([
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
]);

export async function modifyTable(
  params: ModifyTableParams
): Promise<ModifyTableResult> {
  const { session, database, table, transaction, signal } = params;
  const data = Storage.getTable(database, table, session, transaction);
  const temp = session.getTempTable<TableData>(database, table);
  const base = temp ?? Storage.g_tableMap.get(`${database}.${table}`);
  if (!data || !base) {
    throw new SQLError({ err: 'table_not_found', args: [table] });
  }
  const flags = {
    strict: session.strictMode,
    singleRow: false,
    ignore: false,
    timeZone: session.timeZone,
  };
  const ROW_ID = Storage.ROW_ID_NAME;
  let column_list = [...data.column_list];
  let rows = [...data.row_map.values()];
  let primary =
    data.primary_key.columns[0] === ROW_ID
      ? []
      : data.primary_key.columns.map((name) => name.toLowerCase());
  let primaryType = data.primary_key.type;
  let indexList: IndexDef[] = data.indexList.map((index) => ({
    name: index.name,
    unique: index.unique,
    type: index.type,
    column_list: [...index.column_list],
  }));
  let { comment, collation } = data;
  let nextAutoIncrement = BigInt(data.nextAutoIncrement);
  let newName = table;
  let explicitCollation = false;

  function columnIndex(name: string): number {
    const name_lc = name.toLowerCase();
    const index = column_list.findIndex((col) => col.name_lc === name_lc);
    if (index < 0) {
      throw new SQLError({ err: 'column_not_found', args: [name] });
    }
    return index;
  }
  function checkColumnName(name: string, self: number): void {
    const name_lc = name.toLowerCase();
    if (name_lc === ROW_ID.toLowerCase()) {
      throw new SQLError({ err: 'ER_WRONG_COLUMN_NAME', args: [name] });
    }
    if (column_list.some((col, i) => i !== self && col.name_lc === name_lc)) {
      throw new SQLError({ err: 'ER_DUP_FIELDNAME', args: [name] });
    }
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
  function placeColumn(
    column: MemoryColumnDef,
    position: ColumnPosition | null
  ): void {
    if (position?.first) {
      column_list.unshift(column);
    } else if (position?.after !== undefined) {
      column_list.splice(columnIndex(position.after) + 1, 0, column);
    } else {
      column_list.push(column);
    }
  }
  function renameKeys(from: string, to: string): void {
    rows = rows.map((row) => {
      const { [from]: value, ...rest } = row;
      return { ...rest, [to]: value ?? null };
    });
    primary = primary.map((name) => (name === from ? to : name));
    indexList = indexList.map((index) => ({
      ...index,
      column_list: index.column_list.map((name) => (name === from ? to : name)),
    }));
  }
  function notNullValue(column: MemoryColumnDef): CellValue {
    if (flags.strict) {
      throw new SQLError({ err: 'WARN_DATA_TRUNCATED', args: [column.name] });
    }
    return Storage.storeCell(null, column, { ...flags, strict: false });
  }
  function fillAutoIncrement(column: MemoryColumnDef): void {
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
  function keyPartNames(key_list: IndexKeyPart[]): string[] {
    return key_list.map((part) => {
      if (
        'expression' in part ||
        part.prefixLength !== null ||
        part.direction === 'DESC'
      ) {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      const name_lc = part.column.toLowerCase();
      const column = column_list.find((col) => col.name_lc === name_lc);
      if (!column) {
        throw new SQLError({
          err: 'ER_KEY_COLUMN_DOES_NOT_EXITS',
          args: [part.column],
        });
      }
      if (column.mysqlType === 'JSON') {
        throw new SQLError({ err: 'ER_JSON_USED_AS_KEY', args: [column.name] });
      }
      if (BLOB_KEY_TYPES.has(column.mysqlType)) {
        throw new SQLError({
          err: 'ER_BLOB_KEY_WITHOUT_LENGTH',
          args: [column.name],
        });
      }
      return name_lc;
    });
  }
  function findIndex(name: string): number {
    return indexList.findIndex(
      (index) => index.name.toLowerCase() === name.toLowerCase()
    );
  }

  const ordered = [...params.changes].sort(
    (a, b) => CHANGE_PHASE[a.type] - CHANGE_PHASE[b.type]
  );
  for (const change of ordered) {
    signal.throwIfAborted();
    switch (change.type) {
      case 'addColumn': {
        checkColumnName(change.column.name, -1);
        checkCollation(change.column.collation);
        const column = toMemoryColumnDef(
          {
            ...change.column,
            nullable: !change.column.autoIncrement && change.column.nullable,
          },
          session.timeZone
        );
        placeColumn(column, change.position);
        if (column.autoIncrement) {
          fillAutoIncrement(column);
          break;
        }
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
          const next = filler ? await filler.fill(row, targets) : row;
          filled.push({
            ...next,
            [column.name_lc]: next[column.name_lc] ?? fillValue,
          });
        }
        rows = filled;
        break;
      }
      case 'changeColumn': {
        const index = columnIndex(change.name);
        const old = column_list[index];
        if (!old) {
          break;
        }
        checkColumnName(change.column.name, index);
        checkCollation(change.column.collation);
        const column = toMemoryColumnDef(
          {
            ...change.column,
            nullable: !change.column.autoIncrement && change.column.nullable,
          },
          session.timeZone
        );
        if (primary.includes(old.name_lc) && column.nullable !== false) {
          column.nullable = false;
          column.defaultValue = getDefault(column, session.timeZone);
        }
        column_list.splice(index, 1);
        if (change.position === null) {
          column_list.splice(index, 0, column);
        } else {
          placeColumn(column, change.position);
        }
        if (old.name_lc !== column.name_lc) {
          renameKeys(old.name_lc, column.name_lc);
        }
        const sameStorage =
          old.mysqlType === column.mysqlType &&
          old.length === column.length &&
          old.precision === column.precision &&
          old.scale === column.scale &&
          old.fsp === column.fsp &&
          Boolean(old.unsigned) === Boolean(column.unsigned) &&
          old.collation === column.collation &&
          JSON.stringify(old.members) === JSON.stringify(column.members);
        const textToText =
          CHAR_TYPES.has(old.mysqlType) && CHAR_TYPES.has(column.mysqlType);
        rows = rows.map((row) => {
          const value = row[column.name_lc] ?? null;
          if (value === null) {
            return column.nullable === false
              ? { ...row, [column.name_lc]: notNullValue(column) }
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
        if (column.autoIncrement && !old.autoIncrement) {
          fillAutoIncrement(column);
        }
        break;
      }
      case 'renameColumn': {
        const index = columnIndex(change.from);
        const old = column_list[index];
        if (!old) {
          break;
        }
        checkColumnName(change.to, index);
        const column = {
          ...old,
          name: change.to,
          name_lc: change.to.toLowerCase(),
        };
        column_list[index] = column;
        renameKeys(old.name_lc, column.name_lc);
        break;
      }
      case 'dropColumn': {
        const name_lc = change.name.toLowerCase();
        const index = column_list.findIndex((col) => col.name_lc === name_lc);
        if (index < 0) {
          throw new SQLError({
            err: 'ER_CANT_DROP_FIELD_OR_KEY',
            args: [change.name],
          });
        }
        if (column_list.length === 1) {
          throw new SQLError({ err: 'ER_CANT_REMOVE_ALL_FIELDS' });
        }
        column_list.splice(index, 1);
        rows = rows.map((row) => {
          const { [name_lc]: _dropped, ...rest } = row;
          return rest;
        });
        primary = primary.filter((name) => name !== name_lc);
        indexList = indexList
          .map((def) => ({
            ...def,
            column_list: def.column_list.filter((name) => name !== name_lc),
          }))
          .filter((def) => def.column_list.length > 0);
        break;
      }
      case 'setColumnDefault':
      case 'dropColumnDefault': {
        const index = columnIndex(change.name);
        const old = column_list[index];
        if (!old) {
          break;
        }
        const {
          default: _default,
          defaultExpr: _defaultExpr,
          defaultNow: _defaultNow,
          hasNoDefault: _hasNoDefault,
          ...rest
        } = old;
        const column: MemoryColumnDef = rest;
        if (change.type === 'setColumnDefault') {
          if (change.defaultExpr !== null) {
            column.defaultExpr = change.defaultExpr;
          } else {
            column.default = change.default;
          }
          column.defaultValue = getDefault(column, session.timeZone);
        } else {
          column.defaultValue = undefined;
          column.hasNoDefault = true;
        }
        column_list[index] = column;
        break;
      }
      case 'addIndex': {
        const { index } = change;
        if (
          index.kind === 'fulltext' ||
          index.kind === 'spatial' ||
          !index.visible ||
          index.comment !== null
        ) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        const names = keyPartNames(index.key_list);
        const first = column_list.find((col) => col.name_lc === names[0]);
        const name = uniqueIndexName(
          index.name,
          [first?.name ?? ''],
          [...indexList.map((def) => def.name), 'PRIMARY']
        );
        if (name.toLowerCase() === 'primary') {
          throw new SQLError({ err: 'ER_WRONG_NAME_FOR_INDEX', args: [name] });
        }
        if (findIndex(name) >= 0) {
          throw new SQLError({ err: 'ER_DUP_KEYNAME', args: [name] });
        }
        indexList.push({
          name,
          unique: index.kind === 'unique',
          type: index.type,
          column_list: names,
        });
        break;
      }
      case 'dropIndex': {
        if (change.name.toLowerCase() === 'primary' && primary.length > 0) {
          primary = [];
          primaryType = null;
          break;
        }
        const index = findIndex(change.name);
        if (index < 0) {
          throw new SQLError({
            err: 'ER_CANT_DROP_FIELD_OR_KEY',
            args: [change.name],
          });
        }
        indexList.splice(index, 1);
        break;
      }
      case 'renameIndex': {
        const index = findIndex(change.from);
        const def = indexList[index];
        if (!def) {
          throw new SQLError({
            err: 'ER_KEY_DOES_NOT_EXITS',
            args: [change.from, table],
          });
        }
        if (change.to.toLowerCase() === 'primary') {
          throw new SQLError({
            err: 'ER_WRONG_NAME_FOR_INDEX',
            args: [change.to],
          });
        }
        const clash = findIndex(change.to);
        if (clash >= 0 && clash !== index) {
          throw new SQLError({ err: 'ER_DUP_KEYNAME', args: [change.to] });
        }
        indexList[index] = { ...def, name: change.to };
        break;
      }
      case 'addPrimaryKey': {
        if (primary.length > 0) {
          throw new SQLError({ err: 'ER_MULTIPLE_PRI_KEY' });
        }
        if (change.indexType === 'btree') {
          throw new SQLError({
            err: 'ER_PK_INDEX_TYPE_UNSUPPORTED',
            args: ['BTREE'],
          });
        }
        primary = keyPartNames(change.key_list);
        primaryType = change.indexType;
        column_list = column_list.map((col) => {
          if (!primary.includes(col.name_lc) || col.nullable === false) {
            return col;
          }
          const column = { ...col, nullable: false };
          column.defaultValue = getDefault(column, session.timeZone);
          rows = rows.map((row) =>
            (row[col.name_lc] ?? null) === null
              ? { ...row, [col.name_lc]: notNullValue(column) }
              : row
          );
          return column;
        });
        break;
      }
      case 'dropPrimaryKey':
        if (primary.length === 0) {
          throw new SQLError({
            err: 'ER_CANT_DROP_FIELD_OR_KEY',
            args: ['PRIMARY'],
          });
        }
        primary = [];
        primaryType = null;
        break;
      case 'renameTable': {
        if (
          change.database !== null &&
          change.database.toLowerCase() !== database.toLowerCase()
        ) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        const exists = temp
          ? session.getTempTable(database, change.table) !== undefined
          : Storage.g_tableMap.has(`${database}.${change.table}`);
        if (change.table !== table && exists) {
          throw new SQLError({ err: 'table_exists', args: [change.table] });
        }
        newName = change.table;
        break;
      }
      case 'setTableOptions': {
        const { options } = change;
        if (
          options.rowFormat !== undefined ||
          options.encryption !== undefined
        ) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        if (options.engine !== undefined) {
          const engine = options.engine.toLowerCase();
          if (engine !== 'memory' && !(temp && engine === 'innodb')) {
            throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
          }
        }
        if (options.comment !== undefined) {
          comment = options.comment;
        }
        if (options.autoIncrement !== undefined) {
          nextAutoIncrement = options.autoIncrement;
        }
        if (options.collation !== undefined) {
          collation = options.collation;
          explicitCollation = true;
        } else if (options.charset !== undefined && !explicitCollation) {
          collation =
            CHARSET_DEFAULT_COLLATION_MAP[getCharset(options.charset)];
        }
        break;
      }
      case 'convertCharset': {
        const next =
          change.collation ??
          CHARSET_DEFAULT_COLLATION_MAP[getCharset(change.charset)];
        checkCollation(next);
        collation = next;
        column_list = column_list.map((col) =>
          col.collation !== undefined && col.collation !== COLLATIONS.BINARY
            ? { ...col, collation: next }
            : col
        );
        break;
      }
      case 'orderBy': {
        if (primary.length > 0) {
          break;
        }
        const keys = change.columns.flatMap((item) => {
          const column = column_list.find(
            (col) => col.name_lc === item.column.toLowerCase()
          );
          return column
            ? [{ column, descending: item.direction === 'DESC' }]
            : [];
        });
        rows = rows
          .map((row) => {
            const { [ROW_ID]: _rowId, ...rest } = row;
            return rest;
          })
          .sort((a, b) => {
            for (const { column, descending } of keys) {
              const [first, second] = (descending ? [b, a] : [a, b]).map(
                (row) => {
                  const value = row[column.name_lc] ?? null;
                  return column.members && value !== null
                    ? column.members.indexOf(String(value))
                    : value;
                }
              );
              const result = ascCompare(
                first,
                second,
                column.mysqlType === 'DECIMAL' ? 'number' : undefined,
                column.collation ?? collation
              );
              if (result !== 0) {
                return result;
              }
            }
            return 0;
          });
        break;
      }
      case 'setAlgorithm':
        if (change.algorithm === 'INPLACE' || change.algorithm === 'INSTANT') {
          throw new SQLError({
            err: 'ER_ALTER_OPERATION_NOT_SUPPORTED',
            args: [`ALGORITHM=${change.algorithm}`, 'ALGORITHM=COPY'],
          });
        }
        break;
      case 'force':
      case 'toggleKeys':
      case 'setLock':
      case 'setValidation':
        break;
      case 'setColumnVisibility':
      case 'setIndexVisibility':
      case 'addForeignKey':
      case 'dropForeignKey':
      case 'addCheck':
      case 'dropCheck':
      case 'dropConstraint':
      case 'setConstraintEnforced':
      case 'setTablespaceImport':
      case 'partitionBy':
      case 'removePartitioning':
      case 'addPartition':
      case 'reorganizePartition':
      case 'coalescePartition':
      case 'exchangePartition':
      case 'partitionOperation':
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      default: {
        const unhandled: never = change;
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET', args: [unhandled] });
      }
    }
  }

  checkCollation(collation);
  const autoColumns = column_list.filter((col) => col.autoIncrement);
  const keyStarts = [primary[0], ...indexList.map((def) => def.column_list[0])];
  const autoColumn = autoColumns[0];
  if (
    autoColumns.length > 1 ||
    (autoColumn && !keyStarts.includes(autoColumn.name_lc))
  ) {
    throw new SQLError({ err: 'ER_WRONG_AUTO_KEY' });
  }
  const { primary_key, primaryKeyType } = makePrimaryKey(
    column_list,
    primary.length > 0 ? primary : [ROW_ID],
    primaryType
  );
  const row_map = new Map<HashUniqueMakeKeyResult, CellRow>();
  for (const source of rows) {
    let row = source;
    if (primary.length === 0 && row[ROW_ID] === undefined) {
      row = { ...row, [ROW_ID]: Storage.nextRowId() };
    } else if (primary.length > 0 && ROW_ID in row) {
      const { [ROW_ID]: _rowId, ...rest } = row;
      row = rest;
    }
    const key = Storage.primaryKeyOf(primary_key, row);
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
  const builtList: MemoryIndex[] = indexList.map((def) => {
    const keyColumnList = keyColumns(column_list, def.column_list);
    const { keyOf, map } = buildIndex(
      keyColumnList,
      primaryKeyType,
      def.unique,
      def.type
    );
    for (const [pk, row] of row_map) {
      const key = keyOf(row, pk);
      if (def.unique && Storage.indexFind(map, key) !== undefined) {
        throw new SQLError({
          err: 'dup_primary_key_entry',
          args: [def.name, def.column_list.map((name) => row[name]).join('-')],
        });
      }
      Storage.indexAdd(map, key, pk);
    }
    return {
      ...def,
      column_list: keyColumnList.map((col) => col.name_lc),
      keyOf,
      map,
    };
  });
  Object.assign(base, {
    table: newName,
    collation,
    comment,
    column_list,
    primary_key,
    row_map,
    indexList: builtList,
    nextAutoIncrement:
      autoColumn?.mysqlType === 'BIGINT'
        ? nextAutoIncrement
        : Number(nextAutoIncrement),
  });
  if (newName !== table) {
    if (temp) {
      session.deleteTempTable(database, table);
      session.saveTempTable(database, newName, base);
    } else {
      Storage.deleteTable(database, table);
      Storage.saveTable(database, newName, base);
    }
  }
  return { affectedRows: row_map.size };
}
