import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '../constants/mysql';
import {
  INTEGER_DEFINITION_TYPES,
  MAX_DECIMAL_PRECISION,
  MAX_DECIMAL_SCALE,
} from '../constants/mysql_type';
import { SQLError } from '../error';

import { NON_STRING_TYPES, cellConvert } from './engine/helpers/cell_convert';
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
import { makeCollation, getCollation } from './helpers/collation';
import { createColumnDefaultFiller } from './helpers/column_default';
import { normalizeFloat, precisionFields } from './helpers/column_type_helper';
import { containsNode } from './helpers/group';
import { evaluateCell } from './helpers/run_value';
import { isUniqueConstraint, uniqueIndexName } from './helpers/unique_index';
import * as SchemaManager from './schema_manager';
import * as SelectHandler from './select_handler';
import * as TransactionManager from './transaction_manager';

import type { CHARSETS } from '../constants/mysql';
import type {
  CellValue,
  ColumnDef,
  ColumnDefParam,
  CellRow,
  UniqueDefParam,
} from './engine';
import type { HandlerParams, AffectedResult } from './handler_types';
import type {
  Create,
  CreateTable,
  CreateDatabase,
  CreateSchema,
  ColumnRef,
  ConvertDataType,
  ExpressionValue,
  ExprList,
  Function as FunctionExpr,
  MysqlType as ParserMysqlType,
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

const BLOB_TYPES = new Set<string>([
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
]);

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

const MEMORY_TYPE_ALIASES: Record<string, ParserMysqlType> = {
  CHARACTER: 'CHAR',
  NCHAR: 'CHAR',
  'NATIONAL CHAR': 'CHAR',
  'CHARACTER VARYING': 'VARCHAR',
  NVARCHAR: 'VARCHAR',
  'NATIONAL VARCHAR': 'VARCHAR',
  INTEGER: 'INT',
  BOOL: 'BOOLEAN',
  DEC: 'DECIMAL',
  NUMERIC: 'DECIMAL',
  FIXED: 'DECIMAL',
  REAL: 'DOUBLE',
  'DOUBLE PRECISION': 'DOUBLE',
  LONG: 'MEDIUMTEXT',
  'LONG VARCHAR': 'MEDIUMTEXT',
};

const MAX_COMPUTED_VARCHAR_CHARS = 512;
const MAX_TEXT_CHARS = 16383;

const NOW_KEYWORDS = new Set([
  'CURRENT_TIMESTAMP',
  'NOW',
  'LOCALTIME',
  'LOCALTIMESTAMP',
]);
const AUTO_INCREMENT_TYPES = new Set([
  'TINYINT',
  'BOOL',
  'BOOLEAN',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'INTEGER',
  'BIGINT',
]);

const NO_DEFAULT_TYPES = new Set([
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
  'JSON',
  'GEOMETRY',
  'POINT',
  'LINESTRING',
  'POLYGON',
  'MULTIPOINT',
  'MULTILINESTRING',
  'MULTIPOLYGON',
  'GEOMETRYCOLLECTION',
]);

function _fspArg(
  arg: ExpressionValue | ConvertDataType | ExprList | undefined
): number | null {
  if (arg && 'type' in arg && arg.type === 'number' && 'value' in arg) {
    return Number(arg.value);
  }
  return null;
}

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
  if (is_temp) {
    TransactionManager.assertNotReadOnly(session);
    TransactionManager.openImplicit(session);
  }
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
      if (is_memory) {
        const alias =
          MEMORY_TYPE_ALIASES[def.definition.dataType.toUpperCase()];
        if (alias) {
          def.definition.dataType = alias;
        }
        if (def.definition.dataType.toUpperCase() === 'SERIAL') {
          def.definition.dataType = 'BIGINT';
          def.definition.suffix = ['UNSIGNED'];
          def.nullable = { type: 'not null', value: 'not null' };
          def.auto_increment = 'auto_increment';
          def.unique = 'unique';
        }
        const dataType = def.definition.dataType.toUpperCase();
        const length = def.definition.length;
        const name = def.column.column;
        if (
          def.auto_increment === 'auto_increment' &&
          !AUTO_INCREMENT_TYPES.has(dataType)
        ) {
          throw new SQLError({ err: 'ER_WRONG_FIELD_SPEC', args: [name] });
        }
        if (
          dataType === 'DECIMAL' &&
          length != null &&
          length > MAX_DECIMAL_PRECISION
        ) {
          throw new SQLError({
            err: 'ER_TOO_BIG_PRECISION_DECIMAL',
            args: [length, name, MAX_DECIMAL_PRECISION],
          });
        }
        if (
          dataType === 'DECIMAL' &&
          length != null &&
          (def.definition.scale ?? 0) > length
        ) {
          throw new SQLError({ err: 'ER_M_BIGGER_THAN_D', args: [name] });
        }
        if (dataType === 'FLOAT' && length != null && length > 53) {
          throw new SQLError({ err: 'ER_WRONG_FIELD_SPEC', args: [name] });
        }
        if (
          (dataType === 'TIME' ||
            dataType === 'DATETIME' ||
            dataType === 'TIMESTAMP') &&
          length != null &&
          length > 6
        ) {
          throw new SQLError({ err: 'ER_TOO_BIG_PRECISION' });
        }
        if (dataType === 'YEAR' && length != null && length !== 4) {
          throw new SQLError({ err: 'ER_INVALID_YEAR_COLUMN_LENGTH' });
        }
        if (dataType === 'CHAR' && length != null && length > 255) {
          throw new SQLError({
            err: 'ER_TOO_BIG_FIELDLENGTH',
            args: [name, 255],
          });
        }
        if (
          dataType === 'VARCHAR' &&
          length != null &&
          length > MAX_TEXT_CHARS
        ) {
          throw new SQLError({
            err: 'ER_TOO_BIG_FIELDLENGTH',
            args: [name, MAX_TEXT_CHARS],
          });
        }
        if (dataType === 'BIT' && length != null && length > 64) {
          throw new SQLError({
            err: 'ER_TOO_BIG_DISPLAYWIDTH',
            args: [name, 64],
          });
        }
      }
      def.definition = normalizeFloat(def.definition);
      const suffixWords = Array.isArray(def.definition.suffix)
        ? def.definition.suffix.map((word) => String(word).toUpperCase())
        : [];
      const col: ColumnDefParam = {
        name: def.column.column,
        mysqlType: def.definition.dataType,
        length:
          (INTEGER_DEFINITION_TYPES.has(def.definition.dataType.toUpperCase())
            ? undefined
            : def.definition.length) ??
          TEXT_LENGTHS[def.definition.dataType] ??
          (def.definition.suffix?.includes('UNSIGNED')
            ? (UNSIGNED_LENGTHS[def.definition.dataType] ?? null)
            : null),
        ...precisionFields(def.definition.dataType, def.definition),
        unsigned: suffixWords.includes('UNSIGNED') || undefined,
        members:
          (def.definition.dataType === 'ENUM' ||
            def.definition.dataType === 'SET') &&
          def.definition.expr
            ? (
                def.definition.expr as unknown as { value: { value: string }[] }
              ).value.map((member) => member.value.replace(/ +$/, ''))
            : undefined,
        collation: makeCollation(def, collation),
        nullable: def.nullable?.value !== 'not null',
        autoIncrement: def.auto_increment === 'auto_increment' || undefined,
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
      const defaultValue = def.default_val?.value;
      const isNowType =
        col.mysqlType === 'DATETIME' || col.mysqlType === 'TIMESTAMP';
      const colFsp = col.fsp ?? 0;
      if (
        defaultValue &&
        'parentheses' in defaultValue &&
        defaultValue.parentheses === true
      ) {
        col.defaultExpr = defaultValue;
      } else if (
        defaultValue &&
        'type' in defaultValue &&
        defaultValue.type === 'function' &&
        NOW_KEYWORDS.has(getFunctionName(defaultValue.name).toUpperCase())
      ) {
        const nowArgs = defaultValue.args?.value ?? [];
        const nowFsp = nowArgs.length === 0 ? 0 : _fspArg(nowArgs[0]);
        if (!isNowType || nowArgs.length > 1 || nowFsp !== colFsp) {
          throw new SQLError({ err: 'ER_INVALID_DEFAULT', args: [col.name] });
        }
        col.defaultNow = true;
      } else if (defaultValue) {
        if (
          NO_DEFAULT_TYPES.has(col.mysqlType) &&
          !('type' in defaultValue && defaultValue.type === 'null')
        ) {
          throw new SQLError({
            err: 'ER_BLOB_CANT_HAVE_DEFAULT',
            args: [col.name],
          });
        }
        const column: ColumnDef = {
          ...col,
          length: col.length ?? undefined,
          precision: col.precision ?? undefined,
          scale: col.scale ?? undefined,
          fsp: col.fsp ?? undefined,
          collation: col.collation ?? undefined,
        };
        let value: CellValue;
        let source: CellValue;
        try {
          source = await evaluateCell(defaultValue, { session, signal });
          value = cellConvert(source, column, {
            strict: true,
            singleRow: true,
            ignore: false,
            timeZone: session.timeZone,
          });
        } catch {
          throw new SQLError({ err: 'ER_INVALID_DEFAULT', args: [col.name] });
        }
        if (
          value === null &&
          (col.nullable === false ||
            (source !== null &&
              (col.mysqlType === 'DATE' ||
                col.mysqlType === 'DATETIME' ||
                col.mysqlType === 'TIMESTAMP')))
        ) {
          throw new SQLError({ err: 'ER_INVALID_DEFAULT', args: [col.name] });
        }
        col.default = value;
      }
      if (def.on_update) {
        const updateArgs = def.on_update.expr?.value ?? [];
        const updateFsp = updateArgs.length === 0 ? 0 : _fspArg(updateArgs[0]);
        const valid =
          isNowType &&
          NOW_KEYWORDS.has(def.on_update.keyword.toUpperCase()) &&
          updateArgs.length <= 1 &&
          updateFsp === colFsp;
        if (!valid) {
          throw new SQLError({ err: 'ER_INVALID_ON_UPDATE', args: [col.name] });
        }
        col.onUpdateNow = true;
      }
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

  if (is_memory) {
    const blob_key = column_list.find(
      (col) =>
        BLOB_TYPES.has(col.mysqlType) &&
        unprefixedKeyNames.has(col.name.toLowerCase())
    );
    if (blob_key) {
      throw new SQLError({
        err: 'ER_BLOB_KEY_WITHOUT_LENGTH',
        args: [blob_key.name],
      });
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

  if (is_memory) {
    if (autoIncrementNames.size > 1) {
      throw new SQLError({ err: 'ER_WRONG_AUTO_KEY' });
    }
    const keyStarts = new Set<string>();
    if (primary_key.length > 0) {
      keyStarts.add(String(primary_key[0]).toLowerCase());
    }
    for (const key of [...unique_list, ...index_list]) {
      const first = key.key_list[0];
      if (first) {
        keyStarts.add(first.name.toLowerCase());
      }
    }
    for (const name of autoIncrementNames) {
      if (!keyStarts.has(name)) {
        throw new SQLError({ err: 'ER_WRONG_AUTO_KEY' });
      }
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
    try {
      return await TransactionManager.run(
        async ({ transaction }) =>
          await engine.insertRowList({ ...insertOpts, transaction }),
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
