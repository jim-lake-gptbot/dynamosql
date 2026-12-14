import {
  INTEGER_DEFINITION_TYPES,
  MAX_DECIMAL_PRECISION,
} from '../../constants/mysql_type';
import { SQLError } from '../../error';
import { cellConvert } from '../engine/helpers/cell_convert';

import { getFunctionName } from './ast_helper';
import { makeCollation } from './collation';
import { normalizeFloat, precisionFields } from './column_type_helper';
import { evaluateCell } from './run_value';

import type { COLLATIONS } from '../../constants/mysql';
import type { Session } from '../../session';
import type { CellValue, ColumnDef, ColumnDefParam } from '../engine';
import type {
  CreateColumnDefinition,
  ExpressionValue,
  MysqlType as ParserMysqlType,
} from 'node-sql-parser/build/mysql';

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

export const MAX_TEXT_CHARS = 16383;

export const TEXT_LENGTHS: Record<string, number> = {
  TINYTEXT: 1020,
  TEXT: 262140,
  MEDIUMTEXT: 67108860,
  LONGTEXT: 4294967295,
  TINYBLOB: 255,
  BLOB: 65535,
  MEDIUMBLOB: 16777215,
  LONGBLOB: 4294967295,
};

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

const UNSIGNED_LENGTHS: Record<string, number> = {
  TINYINT: 3,
  SMALLINT: 5,
  MEDIUMINT: 8,
  INT: 10,
  INTEGER: 10,
};

function _fspArg(
  arg: ExpressionValue | { type: string; value?: unknown } | undefined
): number | null {
  if (arg && 'type' in arg && arg.type === 'number' && 'value' in arg) {
    return Number(arg.value);
  }
  return null;
}

export async function convertColumnDef(params: {
  def: CreateColumnDefinition;
  collation: COLLATIONS | null;
  session: Session;
  signal: AbortSignal;
  isMemory: boolean;
}): Promise<ColumnDefParam> {
  const { def, collation, session, signal, isMemory } = params;
  if (isMemory) {
    const alias = MEMORY_TYPE_ALIASES[def.definition.dataType.toUpperCase()];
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
      throw new SQLError({ err: 'ER_TOO_BIG_FIELDLENGTH', args: [name, 255] });
    }
    if (dataType === 'VARCHAR' && length != null && length > MAX_TEXT_CHARS) {
      throw new SQLError({
        err: 'ER_TOO_BIG_FIELDLENGTH',
        args: [name, MAX_TEXT_CHARS],
      });
    }
    if (dataType === 'BIT' && length != null && length > 64) {
      throw new SQLError({ err: 'ER_TOO_BIG_DISPLAYWIDTH', args: [name, 64] });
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
  return col;
}
