import { SQLError } from '@/error';
import type { FromJoin, RowListParams } from '@/lib/engine';
import { cellConvert } from '@/lib/engine/helpers/cell_convert';
import { isColumnRef } from '@/lib/helpers/ast_helper';

import { toTableInfo } from '../catalog';
import { encodeRow } from '../values';
import { keyLiteral } from '../write';

import type { ExpressionNames } from './expression';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';

interface Part {
  exact: boolean;
  render: (names: ExpressionNames) => string;
}

const COMPARISONS = new Map<string, { direct: string; flipped: string }>([
  ['=', { direct: '=', flipped: '=' }],
  ['<>', { direct: '<>', flipped: '<>' }],
  ['!=', { direct: '<>', flipped: '<>' }],
  ['<', { direct: '<', flipped: '>' }],
  ['<=', { direct: '<=', flipped: '>=' }],
  ['>', { direct: '>', flipped: '<' }],
  ['>=', { direct: '>=', flipped: '<=' }],
]);
const NUMBER_TYPES = new Set([
  'TINYINT',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'BIGINT',
  'BIT',
  'YEAR',
]);
const TEXT_TYPES = new Set([
  'CHAR',
  'VARCHAR',
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
]);
const BINARY_TYPES = new Set([
  'BINARY',
  'VARBINARY',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
]);
const TEMPORAL_TYPES = new Set(['DATE', 'DATETIME', 'TIME', 'TIMESTAMP']);
const FIXED_OFFSET = /^(?:[+-]\d{2}:\d{2}|UTC)$/i;
const BIN_COLLATIONS = new Set(['utf8mb4_0900_bin', 'ascii_bin']);
const MAX_EXACT_DECIMAL_PRECISION = 15;
const MAX_IN_LIST = 100;
const NULL_TYPE = 'NULL';

function canonicalNumber(text: string): string | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (match === null || (match[2] === '' && (match[3] ?? '') === '')) {
    return undefined;
  }
  const whole = (match[2] ?? '').replace(/^0+/, '') || '0';
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  const digits = fraction === '' ? whole : `${whole}.${fraction}`;
  return digits === '0' || match[1] !== '-' ? digits : `-${digits}`;
}

export function listItems(expr: unknown): unknown[] | undefined {
  if (
    typeof expr !== 'object' ||
    expr === null ||
    !('type' in expr) ||
    expr.type !== 'expr_list' ||
    !('value' in expr) ||
    !Array.isArray(expr.value)
  ) {
    return undefined;
  }
  const items: unknown[] = expr.value;
  return items;
}

export function literalAttr(
  def: TableDef,
  column: ColumnDef,
  expr: unknown,
  timeZone: string
): AttributeValue | undefined {
  const value = keyLiteral(expr);
  if (value === undefined) {
    return undefined;
  }
  if (TEMPORAL_TYPES.has(column.mysql_type)) {
    // TIMESTAMP is stored as UTC; a zone with DST makes some local times ambiguous or nonexistent.
    const zone = column.mysql_type === 'DATETIME' ? 'UTC' : timeZone;
    const engineColumn = toTableInfo(def).column_list.find(
      (item) => item.name === column.column_name
    );
    if (
      typeof value !== 'string' ||
      engineColumn === undefined ||
      (column.mysql_type === 'TIMESTAMP' && !FIXED_OFFSET.test(zone))
    ) {
      return undefined;
    }
    try {
      const converted = cellConvert(value, engineColumn, {
        strict: true,
        singleRow: true,
        ignore: false,
        timeZone: zone,
      });
      const [stored, written] = [String(converted), value.trim()].map((text) =>
        text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
      );
      if (converted === null || stored !== written) {
        return undefined;
      }
      return encodeRow(def, { [column.column_name]: converted })[
        column.dynamodb_name
      ];
    } catch (error) {
      if (error instanceof SQLError) {
        return undefined;
      }
      throw error;
    }
  }
  const isNumberLiteral =
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    (expr.type === 'number' || expr.type === 'bigint');
  let numeric: boolean;
  if (column.mysql_type === 'DECIMAL') {
    if (
      column.precision === null ||
      column.precision > MAX_EXACT_DECIMAL_PRECISION
    ) {
      return undefined;
    }
    numeric = true;
  } else if (NUMBER_TYPES.has(column.mysql_type)) {
    numeric = true;
  } else if (BINARY_TYPES.has(column.mysql_type)) {
    numeric = false;
  } else if (
    TEXT_TYPES.has(column.mysql_type) &&
    BIN_COLLATIONS.has(column.collation ?? '')
  ) {
    numeric = false;
  } else {
    return undefined;
  }
  if (numeric !== isNumberLiteral) {
    return undefined;
  }
  let encoded: AttributeValue | undefined;
  try {
    encoded = encodeRow(def, { [column.column_name]: value })[
      column.dynamodb_name
    ];
  } catch (error) {
    if (error instanceof SQLError) {
      return undefined;
    }
    throw error;
  }
  // The encoder converts like an insert (rounding, truncation, padding); only an unchanged literal is exact.
  const unchanged = numeric
    ? encoded?.N !== undefined &&
      canonicalNumber(encoded.N) === canonicalNumber(String(value))
    : encoded?.S === String(value) ||
      (encoded?.B !== undefined &&
        Buffer.compare(
          Buffer.from(encoded.B),
          Buffer.from(String(value), 'utf8')
        ) === 0);
  return unchanged ? encoded : undefined;
}

export function pushdownFilter(input: {
  def: TableDef;
  from: FromJoin;
  where: unknown;
  columnRefMap: RowListParams['columnRefMap'];
  names: ExpressionNames;
  timeZone: string;
  attrs?: ReadonlySet<string>;
}): { filter?: string } {
  const { def, from, columnRefMap, names, timeZone, attrs } = input;

  function columnOf(
    expr: unknown
  ): { attr: string; column: ColumnDef } | undefined {
    if (
      !isColumnRef(expr) ||
      typeof expr.column !== 'string' ||
      columnRefMap.get(expr)?.from !== from
    ) {
      return undefined;
    }
    const wanted = expr.column.toLowerCase();
    const column = def.columns.find(
      (candidate) => candidate.column_name.toLowerCase() === wanted
    );
    if (
      column === undefined ||
      (attrs !== undefined && !attrs.has(column.dynamodb_name))
    ) {
      return undefined;
    }
    return { attr: column.dynamodb_name, column };
  }

  function translate(expr: unknown): Part | undefined {
    if (typeof expr !== 'object' || expr === null || !('type' in expr)) {
      return undefined;
    }
    if (
      expr.type === 'unary_expr' &&
      'operator' in expr &&
      expr.operator === 'NOT' &&
      'expr' in expr
    ) {
      const inner = translate(expr.expr);
      if (inner?.exact !== true) {
        return undefined;
      }
      return { exact: true, render: (n) => `NOT ${inner.render(n)}` };
    }
    if (
      expr.type !== 'binary_expr' ||
      !('operator' in expr) ||
      !('left' in expr) ||
      !('right' in expr) ||
      typeof expr.operator !== 'string'
    ) {
      return undefined;
    }
    const operator: string = expr.operator;
    const left: unknown = expr.left;
    const right: unknown = expr.right;
    if (operator === 'AND' || operator === 'OR') {
      const a = translate(left);
      const b = translate(right);
      if (operator === 'OR') {
        if (a?.exact !== true || b?.exact !== true) {
          return undefined;
        }
        return {
          exact: true,
          render: (n) => `(${a.render(n)} OR ${b.render(n)})`,
        };
      }
      const parts = [a, b].filter((part): part is Part => part !== undefined);
      if (parts.length === 0) {
        return undefined;
      }
      return {
        exact: parts.length === 2 && parts.every((part) => part.exact),
        render: (n) =>
          parts.length === 1
            ? parts.map((part) => part.render(n)).join('')
            : `(${parts.map((part) => part.render(n)).join(' AND ')})`,
      };
    }
    if (operator === 'IS' || operator === 'IS NOT') {
      const column = columnOf(left);
      const isNull =
        typeof right === 'object' &&
        right !== null &&
        'type' in right &&
        right.type === 'null';
      if (column === undefined || !isNull) {
        return undefined;
      }
      const isNullOp = operator === 'IS';
      return {
        exact: true,
        render: (n) => {
          const attr = n.name(column.attr);
          const nullType = n.str(NULL_TYPE);
          return isNullOp
            ? `(attribute_not_exists(${attr}) OR attribute_type(${attr}, ${nullType}))`
            : `(attribute_exists(${attr}) AND NOT attribute_type(${attr}, ${nullType}))`;
        },
      };
    }
    if (operator === 'IN') {
      const column = columnOf(left);
      const items = listItems(right);
      if (
        column === undefined ||
        items === undefined ||
        items.length === 0 ||
        items.length > MAX_IN_LIST
      ) {
        return undefined;
      }
      const encoded: AttributeValue[] = [];
      for (const item of items) {
        const attr = literalAttr(def, column.column, item, timeZone);
        if (attr === undefined) {
          return undefined;
        }
        encoded.push(attr);
      }
      return {
        exact: true,
        render: (n) =>
          `${n.name(column.attr)} IN (${encoded.map((attr) => n.value(attr)).join(', ')})`,
      };
    }
    if (operator === 'BETWEEN') {
      const column = columnOf(left);
      const items = listItems(right);
      if (column === undefined || items?.length !== 2) {
        return undefined;
      }
      const lower = literalAttr(def, column.column, items[0], timeZone);
      const upper = literalAttr(def, column.column, items[1], timeZone);
      if (lower === undefined || upper === undefined) {
        return undefined;
      }
      return {
        exact: true,
        render: (n) =>
          `(${n.name(column.attr)} >= ${n.value(lower)} AND ${n.name(column.attr)} <= ${n.value(upper)})`,
      };
    }
    const ops = COMPARISONS.get(operator);
    const leftColumn = columnOf(left);
    const column = leftColumn ?? columnOf(right);
    if (ops === undefined || column === undefined) {
      return undefined;
    }
    const attr = literalAttr(
      def,
      column.column,
      leftColumn === undefined ? left : right,
      timeZone
    );
    if (attr === undefined) {
      return undefined;
    }
    const op = leftColumn === undefined ? ops.flipped : ops.direct;
    return {
      exact: true,
      render: (n) => {
        const attrName = n.name(column.attr);
        const value = n.value(attr);
        if (op === '<>') {
          return `(attribute_exists(${attrName}) AND NOT attribute_type(${attrName}, ${n.str(NULL_TYPE)}) AND ${attrName} <> ${value})`;
        }
        return `(${attrName} ${op} ${value})`;
      },
    };
  }

  const root = translate(input.where);
  return root === undefined ? {} : { filter: root.render(names) };
}
