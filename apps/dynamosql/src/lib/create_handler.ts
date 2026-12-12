import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../constants/mysql';
import { MAX_DECIMAL_SCALE } from '../constants/mysql_type';
import { SQLError } from '../error';

import { NON_STRING_TYPES } from './engine/helpers/cell_convert';
import { getExprCollation } from './expression/collation/collation_expression';
import { unescapeLiteral } from './expression/evaluate';
import { getExprMysqlType } from './expression/mysql_type';
import {
  isAggregateNode,
  getDatabaseName,
  getDatabaseFromTable,
  getTableFromTable,
  isBaseFrom,
} from './helpers/ast_helper';
import { CHARSET_DEFAULT_COLLATION_MAP, getCharset } from './helpers/charset';
import { makeCollation, getCollation } from './helpers/collation';
import { normalizeFloat, precisionFields } from './helpers/column_type_helper';
import { containsNode } from './helpers/group';
import { isUniqueConstraint, uniqueIndexName } from './helpers/unique_index';
import * as SchemaManager from './schema_manager';
import * as SelectHandler from './select_handler';
import * as TransactionManager from './transaction_manager';

import type { CHARSETS } from '../constants/mysql';
import type { ColumnDefParam, CellRow, UniqueDefParam } from './engine';
import type { HandlerParams, AffectedResult } from './handler_types';
import type {
  Create,
  CreateTable,
  CreateDatabase,
  CreateSchema,
  ColumnRef,
} from 'node-sql-parser/build/mysql';

type CreateIndex = Create & {
  index: string;
  index_type: 'unique' | null;
  index_columns: { column: string }[];
  index_using: { type: 'btree' | 'hash' } | null;
  table: { db: string | null; table: string };
};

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

const TEXT_LENGTHS: Record<string, number> = {
  TINYTEXT: 1020,
  TEXT: 262140,
  MEDIUMTEXT: 67108860,
  LONGTEXT: 4294967295,
  TINYBLOB: 255,
  BLOB: 65535,
  MEDIUMBLOB: 16777215,
  LONGBLOB: 4294967295,
};

const MAX_COMPUTED_VARCHAR_CHARS = 512;
const MAX_TEXT_CHARS = 16383;

const UNSIGNED_LENGTHS: Record<string, number> = {
  TINYINT: 3,
  SMALLINT: 5,
  MEDIUMINT: 8,
  INT: 10,
  INTEGER: 10,
};

export async function query(
  params: HandlerParams<Create>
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
  const info = await engine.getTableInfo({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const key_list = ast.index_columns.map((sub) => {
    const name = sub.column;
    return {
      name,
      mysqlType:
        info.column_list.find((col) => col.name === name)?.mysqlType ??
        'VARCHAR',
    };
  });
  return await engine.createIndex({
    dynamodb,
    session,
    database,
    table,
    index_name: ast.index,
    key_list,
    is_unique: ast.index_type === 'unique',
    signal,
    indexType: ast.index_using?.type ?? null,
  });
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
  params: HandlerParams<CreateTable>
): Promise<AffectedResult> {
  const { ast, session, signal, dynamodb } = params;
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
    }
  }
  if (charset && collation === undefined) {
    collation = CHARSET_DEFAULT_COLLATION_MAP[charset];
  }
  collation ??= db_info.collation;

  const is_temp = ast.temporary !== null;
  const duplicate_mode = ast.ignore_replace ?? undefined;
  const column_list: ColumnDefParam[] = [];
  const primary_key: string[] = [];
  const unique_list: UniqueDefParam[] = [];
  const index_list: UniqueDefParam[] = [];
  let primaryType: 'btree' | 'hash' | null = null;

  for (const def of ast.create_definitions ?? []) {
    if (def.resource === 'column') {
      def.definition = normalizeFloat(def.definition);
      const suffixWords = Array.isArray(def.definition.suffix)
        ? def.definition.suffix.map((word) => String(word).toUpperCase())
        : [];
      const literal = def.default_val?.value as
        { type: string; value: string | number | null } | undefined;
      const col = {
        name: def.column.column,
        mysqlType: def.definition.dataType,
        length:
          def.definition.length ??
          TEXT_LENGTHS[def.definition.dataType] ??
          (def.definition.suffix?.includes('UNSIGNED')
            ? (UNSIGNED_LENGTHS[def.definition.dataType] ?? null)
            : null),
        ...precisionFields(def.definition.dataType, def.definition),
        unsigned:
          suffixWords.includes('UNSIGNED') || suffixWords.includes('ZEROFILL')
            ? true
            : undefined,
        zerofill: suffixWords.includes('ZEROFILL') || undefined,
        collation: makeCollation(def, collation),
        nullable: def.nullable?.value !== 'not null',
        default:
          literal?.type === 'bool'
            ? Number(literal.value)
            : literal?.type === 'number' ||
                literal?.type === 'single_quote_string' ||
                literal?.type === 'null'
              ? literal.type === 'single_quote_string'
                ? unescapeLiteral(String(literal.value), "'")
                : literal.value
              : undefined,
        comment:
          typeof def.comment?.value === 'string'
            ? def.comment.value
            : def.comment?.value.value,
      };
      if (
        column_list.some((c) => c.name.toLowerCase() === col.name.toLowerCase())
      ) {
        throw new SQLError({ err: 'ER_DUP_FIELDNAME', args: [col.name] });
      }
      column_list.push(col);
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
      }
      primaryType = _indexType(def.index_options);
    } else if (
      def.resource === 'constraint' &&
      isUniqueConstraint(def.constraint_type)
    ) {
      const columns = def.definition.map((sub) =>
        String((sub as ColumnRef).column)
      );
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
        zerofill: source?.zerofill,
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
      });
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

  for (const name of primary_key) {
    const key_column = column_list.find((col) => col.name === name);
    if (key_column) {
      key_column.nullable = false;
    }
    if (key_column?.mysqlType === 'JSON') {
      throw new SQLError({ err: 'ER_JSON_USED_AS_KEY', args: [name] });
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
    const engine = await SchemaManager.getEngine({
      dynamodb,
      session,
      database,
      table,
      signal,
    });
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
    try {
      return await TransactionManager.run(
        async () => await engine.insertRowList(insertOpts),
        params
      );
    } catch (err) {
      await SchemaManager.dropTable({
        dynamodb,
        session,
        database,
        table,
        is_temp: false,
      });
      throw err;
    }
  }
  return { affectedRows: 0 };
}
