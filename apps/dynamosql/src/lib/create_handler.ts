import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../constants/mysql';
import { MAX_DECIMAL_SCALE } from '../constants/mysql_type';
import { SQLError } from '../error';
import { NEVER_ABORT } from '../tools/never_abort';

import * as Engine from './engine';
import { NON_STRING_TYPES } from './engine/helpers/cell_convert';
import { getExprCollation } from './expression/collation/collation_expression';
import { unescapeLiteral } from './expression/evaluate';
import { getExprMysqlType } from './expression/mysql_type';
import { FunctionHandlers } from './expression/value/functions';
import {
  isAggregateNode,
  getDatabaseName,
  getDatabaseFromTable,
  getFunctionName,
  getTableFromTable,
  isBaseFrom,
} from './helpers/ast_helper';
import { CHARSET_DEFAULT_COLLATION_MAP, getCharset } from './helpers/charset';
import { getCollation } from './helpers/collation';
import {
  convertColumnDef,
  MAX_TEXT_CHARS,
  TEXT_LENGTHS,
} from './helpers/column_def';
import { createColumnDefaultFiller } from './helpers/column_default';
import { containsNode } from './helpers/group';
import { indexKeyParts } from './helpers/index_key_parts';
import {
  loadTableDefinition,
  toKeyList,
  validateTableDefinition,
} from './helpers/table_definition';
import { isUniqueConstraint, uniqueIndexName } from './helpers/unique_index';
import * as SchemaManager from './schema_manager';
import * as SelectHandler from './select_handler';

import type { CHARSETS } from '../constants/mysql';
import type { CellRow, ColumnDefParam, UniqueDefParam } from './engine';
import type { HandlerParams, AffectedResult } from './handler_types';
import type { Transaction } from './transaction_manager';
import type {
  Create,
  CreateTable,
  CreateDatabase,
  CreateSchema,
  ColumnRef,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

type CreateIndex = Create & {
  index: string;
  index_type: 'unique' | null;
  index_columns: { column: string }[];
  index_using: { type: 'btree' | 'hash' } | null;
  table: { db: string | null; table: string };
};

function isFunctionExpr(node: object): node is FunctionExpr {
  return 'type' in node && node.type === 'function';
}

function isCreateDatabase(ast: Create): ast is CreateDatabase | CreateSchema {
  return ast.keyword === 'database' || ast.keyword === 'schema';
}

function isCreateTable(ast: Create): ast is CreateTable {
  return ast.keyword === 'table';
}

function isCreateIndex(ast: Create): ast is CreateIndex {
  return ast.keyword === 'index';
}

function _indexType(
  options: readonly { type?: unknown }[] | null | undefined
): 'btree' | 'hash' | null {
  const type = options?.[0]?.type;
  return type === 'btree' || type === 'hash' ? type : null;
}

const MAX_COMPUTED_VARCHAR_CHARS = 512;

export async function query(
  params: HandlerParams<Create> & { transaction: Transaction }
): Promise<AffectedResult> {
  const { ast } = params;
  if (isCreateDatabase(ast)) {
    return await _createDatabase({ ...params, ast });
  } else if (isCreateTable(ast)) {
    return await _createTable({ ...params, ast });
  } else if (isCreateIndex(ast)) {
    return await _createIndex({ ...params, ast });
  } else {
    logger.error('unsupported create:', ast.keyword);
    throw new SQLError('unsupported');
  }
}
async function _createIndex(
  params: HandlerParams<CreateIndex>
): Promise<AffectedResult> {
  const { ast, session, signal, dynamodb } = params;
  const database = ast.table.db ?? session.getCurrentDatabase();
  if (!database) {
    throw new SQLError('no_current_database');
  }
  const table = ast.table.table;
  if (!table || !ast.index) {
    throw new SQLError('bad_table_name');
  }
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const definition = await loadTableDefinition({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const names = indexKeyParts(ast.index_columns).map((part) => {
    if (
      'expression' in part ||
      part.prefixLength !== null ||
      part.direction === 'DESC'
    ) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    return part.column;
  });
  const key: UniqueDefParam = {
    name: ast.index,
    key_list: toKeyList(names, definition.column_list),
    type: ast.index_using?.type ?? null,
  };
  const isUnique = ast.index_type === 'unique';
  if (isUnique) {
    definition.unique_list.push(key);
  } else {
    definition.index_list.push(key);
  }
  validateTableDefinition({
    column_list: definition.column_list,
    primary_key: definition.primary_key,
    unique_list: definition.unique_list,
    index_list: definition.index_list,
    isMemory: engine === Engine.getEngineByName('memory'),
    unprefixedKeyNames: new Set(names.map((name) => name.toLowerCase())),
  });
  const result = await engine.modifyTable({ ...definition, signal });
  return { affectedRows: result.affectedRows ?? 0 };
}
async function _createDatabase(
  params: HandlerParams<CreateDatabase | CreateSchema>
): Promise<AffectedResult> {
  const { ast, dynamodb, session, signal } = params;
  const nameNode = ast.keyword === 'schema' ? ast.schema : ast.database;
  if (!nameNode) {
    throw new SQLError('bad_database_name');
  }
  const database = getDatabaseName(nameNode);
  let collation: COLLATIONS | undefined = undefined;
  let charset: CHARSETS | undefined = undefined;
  for (const def of ast.create_definitions ?? []) {
    switch (def.keyword) {
      case 'collate':
      case 'default collate':
        collation = getCollation(def.value.value);
        break;
      case 'charset':
      case 'character set':
      case 'default charset':
      case 'default character set':
        charset = getCharset(def.value.value);
        break;
    }
  }
  if (charset !== undefined && collation === undefined) {
    collation = CHARSET_DEFAULT_COLLATION_MAP[charset];
  }
  collation ??= COLLATIONS.UTF8MB4_0900_AI_CI;
  const success = await SchemaManager.createDatabase({
    database,
    collation,
    dynamodb,
    session,
    signal,
  });
  if (!success && !ast.if_not_exists) {
    throw new SQLError({ err: 'ER_DB_CREATE_EXISTS' });
  }
  return { affectedRows: 1 };
}
async function _createTable(
  params: HandlerParams<CreateTable> & { transaction: Transaction }
): Promise<AffectedResult> {
  const { ast, session, signal, dynamodb, transaction } = params;
  const database = getDatabaseFromTable(ast) ?? session.getCurrentDatabase();
  if (!database) {
    throw new SQLError('no_current_database');
  }
  const table = getTableFromTable(ast);
  if (!table) {
    throw new SQLError('bad_table_name');
  }
  const db_info = await SchemaManager.getDatabase({
    dynamodb,
    session,
    database,
    signal,
  });
  if (!db_info) {
    throw new SQLError({ err: 'db_not_found', args: [database] });
  }

  let table_engine: string | undefined;
  let charset: CHARSETS | undefined = undefined;
  let collation: COLLATIONS | undefined = undefined;
  let comment: string | undefined = undefined;
  let auto_increment_start: bigint | undefined = undefined;
  for (const opt of ast.table_options ?? []) {
    switch (opt.keyword) {
      case 'engine':
        table_engine = opt.value;
        break;
      case 'comment':
        comment = unescapeLiteral(opt.value.slice(1, -1), "'");
        break;
      case 'collate':
      case 'default collate':
        collation = getCollation(opt.value.value);
        break;
      case 'charset':
      case 'character set':
      case 'default charset':
      case 'default character set':
        charset = getCharset(opt.value.value);
        break;
      case 'auto_increment':
        auto_increment_start = BigInt(opt.value);
        break;
    }
  }
  if (charset && collation === undefined) {
    collation = CHARSET_DEFAULT_COLLATION_MAP[charset];
  }
  collation ??= db_info.collation;

  const is_temp = ast.temporary !== null;
  const is_memory = is_temp || table_engine?.toLowerCase() === 'memory';
  const duplicate_mode = ast.ignore_replace ?? undefined;
  const column_list: ColumnDefParam[] = [];
  const autoIncrementNames = new Set<string>();
  const primary_key: string[] = [];
  const unique_list: UniqueDefParam[] = [];
  const index_list: UniqueDefParam[] = [];
  let primaryType: 'btree' | 'hash' | null = null;
  const unprefixedKeyNames = new Set<string>();

  for (const def of ast.create_definitions ?? []) {
    if (def.resource === 'column') {
      if (
        column_list.some(
          (c) => c.name.toLowerCase() === def.column.column.toLowerCase()
        )
      ) {
        throw new SQLError({
          err: 'ER_DUP_FIELDNAME',
          args: [def.column.column],
        });
      }
      if (
        column_list.some(
          (c) => c.name.toLowerCase() === def.column.column.toLowerCase()
        )
      ) {
        throw new SQLError({
          err: 'ER_DUP_FIELDNAME',
          args: [def.column.column],
        });
      }
      const col = await convertColumnDef({
        def,
        collation,
        session,
        signal,
        isMemory: is_memory,
      });
      column_list.push(col);
      if (def.auto_increment === 'auto_increment') {
        autoIncrementNames.add(col.name.toLowerCase());
      }
      if (def.primary_key === 'primary key') {
        primary_key.push(col.name);
      }
      if (def.unique) {
        const name = uniqueIndexName(
          null,
          [col.name],
          unique_list.map((u) => u.name)
        );
        unique_list.push({
          name,
          key_list: [{ name: col.name, mysqlType: col.mysqlType }],
          type: null,
        });
      }
    } else if (
      def.resource === 'constraint' &&
      def.constraint_type === 'primary key'
    ) {
      for (const sub of def.definition) {
        if (!('column' in sub)) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        primary_key.push(String(sub.column));
        if (!sub.suffix) {
          unprefixedKeyNames.add(String(sub.column).toLowerCase());
        }
      }
      primaryType = _indexType(def.index_options);
    } else if (
      def.resource === 'constraint' &&
      isUniqueConstraint(def.constraint_type)
    ) {
      const columns = def.definition.map((sub) =>
        String((sub as ColumnRef).column)
      );
      for (const sub of def.definition) {
        if (!(sub as ColumnRef).suffix) {
          unprefixedKeyNames.add(
            String((sub as ColumnRef).column).toLowerCase()
          );
        }
      }
      const name = uniqueIndexName(
        ('index' in def ? def.index : null) ?? def.constraint,
        columns,
        unique_list.map((u) => u.name)
      );
      const key_list = columns.map((column) => ({
        name: column,
        mysqlType:
          column_list.find((col) => col.name === column)?.mysqlType ??
          'VARCHAR',
      }));
      const type = _indexType(
        'index_options' in def ? def.index_options : null
      );
      unique_list.push({ name, key_list, type });
    } else if (def.resource === 'index') {
      const columns = def.definition.map((sub) => {
        if (!('column' in sub)) {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        if (!sub.suffix) {
          unprefixedKeyNames.add(String(sub.column).toLowerCase());
        }
        return String(sub.column);
      });
      const key_list = columns.map((column) => ({
        name: column,
        mysqlType:
          column_list.find((col) => col.name === column)?.mysqlType ??
          'VARCHAR',
      }));
      const name = uniqueIndexName(
        def.index ?? null,
        columns,
        index_list.map((i) => i.name)
      );
      index_list.push({ name, key_list, type: _indexType(def.index_options) });
    }
  }
  let list: CellRow[] | undefined;
  if (ast.query_expr) {
    const opts = {
      ast: ast.query_expr,
      session,
      signal,
      dynamodb,
      transaction,
      isWrite: true,
      isIgnore: duplicate_mode === 'ignore',
    };
    const { rows, columns, queryColumns, state } =
      await SelectHandler.internalQuery(opts);

    state.isImplicitGroup =
      !ast.query_expr.groupby &&
      (containsNode(ast.query_expr.columns, isAggregateNode) ||
        containsNode(ast.query_expr.having, isAggregateNode));
    const isSetOperation = Boolean(ast.query_expr._next);
    const defined = column_list.splice(0);
    const row_keys = columns.map((field, i) => {
      const name_lc = field.name.toLowerCase();
      if (column_list.some((col) => col.name.toLowerCase() === name_lc)) {
        throw new SQLError({ err: 'ER_DUP_FIELDNAME', args: [field.name] });
      }
      const existing = defined.find(
        (col) => col.name.toLowerCase() === name_lc
      );
      if (existing) {
        column_list.push(existing);
        return existing.name;
      }
      const result = queryColumns[i]?.result ?? {};
      const expr = queryColumns[i]?.expr;
      const info = isSetOperation
        ? (result.unionType ?? null)
        : expr
          ? getExprMysqlType(expr, state)
          : null;
      let column_expr: unknown = expr;
      while (
        (column_expr as { type?: string; operator?: string } | undefined)
          ?.type === 'unary_expr' &&
        (column_expr as { operator?: string }).operator === '+'
      ) {
        column_expr = (column_expr as { expr?: unknown }).expr;
      }
      const isBareColumn =
        !isSetOperation &&
        (column_expr as { type?: string } | undefined)?.type === 'column_ref';
      const columnFrom = isBareColumn
        ? state.columnRefMap?.get(column_expr as ColumnRef)?.from
        : undefined;
      const columnName = String(
        (column_expr as ColumnRef).column
      ).toLowerCase();
      const source = columnFrom
        ? state.tableInfoMap
            ?.get(columnFrom)
            ?.columns.find((col) => col.name_lc === columnName)
        : undefined;
      const isBaseColumn = columnFrom !== undefined && isBaseFrom(columnFrom);

      const baseType = info?.type ?? result.mysqlType;
      const byteLength = info ? info.length : result.length;
      const isLongComputedVarchar =
        baseType === 'VARCHAR' &&
        !isBareColumn &&
        byteLength !== undefined &&
        byteLength > MAX_COMPUTED_VARCHAR_CHARS * 4;
      const mysqlType =
        baseType === 'NULL'
          ? 'VARBINARY'
          : isLongComputedVarchar
            ? byteLength > MAX_TEXT_CHARS * 4
              ? 'LONGTEXT'
              : 'TEXT'
            : (baseType ?? 'VARCHAR');
      const is_text = !NON_STRING_TYPES.has(mysqlType);
      const isCharType = mysqlType === 'CHAR' || mysqlType === 'VARCHAR';
      let length =
        baseType === 'NULL'
          ? 0
          : byteLength === undefined
            ? null
            : isCharType && info
              ? Math.round(byteLength / 4)
              : (TEXT_LENGTHS[mysqlType] ?? byteLength);
      let precision = info
        ? (info.precision ?? null)
        : (result.precision ?? null);
      let scale = info ? (info.scale ?? null) : (result.scale ?? null);
      if (scale !== null && scale > MAX_DECIMAL_SCALE) {
        precision = (precision ?? 0) - (scale - MAX_DECIMAL_SCALE);
        scale = MAX_DECIMAL_SCALE;
      }
      if (!info && length === null && is_text) {
        const strings = rows
          .map((row) => row[i])
          .filter((v) => v !== null && v !== undefined)
          .map(String);
        length = Math.max(1, ...strings.map((v) => v.length));
      } else if (!info && precision === null && mysqlType === 'DECIMAL') {
        const parts = rows
          .map((row) => row[i])
          .filter((v) => v !== null && v !== undefined)
          .map((v) => String(v).replace('-', '').split('.'));
        scale ??= Math.max(0, ...parts.map((p) => p[1]?.length ?? 0));
        const int_digits = Math.max(1, ...parts.map((p) => p[0]?.length ?? 0));
        precision = int_digits + scale;
      }
      const nullable = info?.nullable ?? true;
      column_list.push({
        name: field.name,
        mysqlType,
        length,
        precision,
        scale,
        unsigned: info ? info.unsigned : result.unsigned,
        fsp:
          (mysqlType === 'DATETIME' ||
            mysqlType === 'TIMESTAMP' ||
            mysqlType === 'TIME') &&
          scale !== 0
            ? scale
            : null,
        collation: is_text
          ? (result.collation ??
            (expr ? getExprCollation(expr, state) : null) ??
            collation)
          : null,
        nullable,
        default:
          (isBaseColumn ? source?.default : undefined) ??
          (nullable ||
          (isBaseColumn
            ? source?.default === undefined
            : source?.hasNoDefault === true)
            ? undefined
            : is_text
              ? isCharType ||
                mysqlType === 'VARBINARY' ||
                mysqlType === 'BINARY'
                ? ''
                : undefined
              : NON_STRING_TYPES.has(mysqlType) && mysqlType !== 'JSON'
                ? 0
                : mysqlType === 'TIME'
                  ? '00:00:00'
                  : undefined),
        comment: result.comment,
        defaultExpr: isBaseColumn ? source?.defaultExpr : undefined,
        defaultNow: isBaseColumn ? source?.defaultNow : undefined,
        onUpdateNow: isBaseColumn ? source?.onUpdateNow : undefined,
      });
      const added = column_list[column_list.length - 1];
      if (
        added?.nullable &&
        added.default === undefined &&
        added.defaultExpr === undefined &&
        !added.defaultNow
      ) {
        added.default = null;
      }
      return field.name;
    });
    column_list.unshift(...defined.filter((col) => !column_list.includes(col)));

    list = rows.map((row) => {
      const obj: CellRow = {};
      row_keys.forEach((name, i) => {
        const column = column_list.find((col) => col.name === name);
        if (column && i < row.length) {
          obj[name.toLowerCase()] = row[i] ?? null;
        }
      });
      return obj;
    });
    for (const name of primary_key) {
      if (!column_list.some((col) => col.name === name)) {
        throw new SQLError({
          err: 'ER_KEY_COLUMN_DOES_NOT_EXITS',
          args: [name],
        });
      }
    }
  }

  for (const [index, col] of column_list.entries()) {
    containsNode(col.defaultExpr, (node) => {
      if (typeof node !== 'object' || node === null || !('type' in node)) {
        return false;
      }
      if (node.type === 'var') {
        throw new SQLError({
          err: 'ER_DEFAULT_VAL_GENERATED_VARIABLES',
          args: [col.name],
        });
      }
      if (isFunctionExpr(node)) {
        const fnName = getFunctionName(node.name).toLowerCase();
        if (!FunctionHandlers[fnName]) {
          throw new SQLError({
            err: 'ER_DEFAULT_VAL_GENERATED_NAMED_FUNCTION_IS_NOT_ALLOWED',
            args: [col.name, fnName],
          });
        }
      }
      if (node.type === 'column_ref' && 'column' in node) {
        const refName = String(node.column).toLowerCase();
        const refIndex = column_list.findIndex(
          (c) => c.name.toLowerCase() === refName
        );
        if (refIndex < 0) {
          throw new SQLError({
            err: 'default_expr_column_not_found',
            args: [String(node.column)],
          });
        }
        const isForward =
          refIndex > index && column_list[refIndex]?.defaultExpr !== undefined;
        if (refIndex === index || isForward) {
          throw new SQLError({
            err: 'ER_DEFAULT_VAL_GENERATED_NON_PRIOR',
            args: [col.name],
          });
        }
        if (autoIncrementNames.has(refName)) {
          throw new SQLError({
            err: 'ER_DEFAULT_VAL_GENERATED_REF_AUTO_INC',
            args: [col.name],
          });
        }
      }
      return false;
    });
  }

  validateTableDefinition({
    column_list,
    primary_key,
    unique_list,
    index_list,
    isMemory: is_memory,
    unprefixedKeyNames,
  });
  for (const col of column_list) {
    if (
      col.nullable &&
      col.default === undefined &&
      col.defaultExpr === undefined &&
      !col.defaultNow
    ) {
      col.default = null;
    }
  }

  try {
    const opts = {
      dynamodb,
      session,
      database,
      table,
      collation,
      column_list,
      unique_list,
      index_list,
      primary_key,
      primaryType,
      is_temp,
      table_engine,
      signal,
      comment,
      autoIncrementStart: auto_increment_start,
    };
    await SchemaManager.createTable(opts);
  } catch (err) {
    if (
      err instanceof SQLError &&
      err.code === 'ER_TABLE_EXISTS_ERROR' &&
      ast.if_not_exists
    ) {
      return { affectedRows: 0 };
    }
    throw err;
  }
  if (list && list.length > 0) {
    try {
      const engine = await SchemaManager.getEngine({
        dynamodb,
        session,
        database,
        table,
        signal,
      });
      const { column_list: tableColumns } = await engine.getTableInfo({
        dynamodb,
        database,
        table,
        session,
        signal,
      });
      const filler = createColumnDefaultFiller({
        columns: tableColumns,
        session,
        signal,
        convertFlags: {
          strict: session.strictMode,
          singleRow: false,
          ignore: duplicate_mode === 'ignore',
          timeZone: session.timeZone,
        },
      });
      if (filler) {
        const names = tableColumns.map((col) => col.name.toLowerCase());
        for (const [i, row] of list.entries()) {
          const given = new Set(
            Object.keys(row).map((name) => name.toLowerCase())
          );
          const targets = new Set(names.filter((name) => !given.has(name)));
          list[i] = await filler.fill(row, targets);
        }
      }
      const insertOpts = {
        dynamodb,
        session,
        database,
        table,
        list,
        signal,
        duplicate_mode: duplicate_mode ?? undefined,
        is_ignore: duplicate_mode === 'ignore',
        single_row: false,
      };
      return await engine.insertRowList({ ...insertOpts, transaction });
    } catch (err) {
      await SchemaManager.dropTables({
        dynamodb,
        session,
        tables: [{ database, table }],
        is_temp: false,
        if_exists: false,
        signal: NEVER_ABORT,
      }).catch((dropErr: unknown) => {
        logger.error('create select: drop table after err:', dropErr);
      });
      throw err;
    }
  }
  return { affectedRows: 0 };
}
