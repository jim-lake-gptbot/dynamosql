import { createBtreeScanner } from '@dynamosql/mvcc-index-encode';

import type { FromJoin, RowListParams } from '@/lib/engine';
import { isColumnRef } from '@/lib/helpers/ast_helper';

import { indexColumnsFor } from '../catalog';
import { encoderInput, keyLiteral } from '../write';

import { listItems, literalAttr } from './pushdown';

import type { EncoderInput, SecondaryEncoder } from '../storage';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';
import type {
  BtreeScanner,
  IndexPrefix,
  ScanBound,
} from '@dynamosql/mvcc-index-encode';

export interface BtreeRangePlan {
  low: Buffer;
  high: Buffer;
  equalityColumns: number;
  rangeColumn: boolean;
}

type Columns = ReturnType<typeof indexColumnsFor>;

interface Bound {
  value: EncoderInput;
  inclusive: boolean;
}

interface Slot {
  column: ColumnDef;
  eq?: EncoderInput;
  lower?: Bound;
  upper?: Bound;
  isNull: boolean;
  notNull: boolean;
  like?: string;
}

const FLOATING_TYPES = new Set(['FLOAT', 'DOUBLE']);
const LIKE_TYPES = new Set([
  'CHAR',
  'VARCHAR',
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
]);
const LIKE_COLLATIONS = new Set([
  'ascii_bin',
  'ascii_general_ci',
  'utf8mb4_0900_bin',
  'utf8mb4_0900_ai_ci',
  'utf8mb4_0900_as_ci',
  'utf8mb4_0900_as_cs',
]);
const FLIPPED = new Map<string, string>([
  ['=', '='],
  ['<', '>'],
  ['<=', '>='],
  ['>', '<'],
  ['>=', '<='],
]);
const scanners = new WeakMap<SecondaryEncoder, BtreeScanner<Columns>>();

function andTerms(expr: unknown): unknown[] {
  if (
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    expr.type === 'binary_expr' &&
    'operator' in expr &&
    expr.operator === 'AND' &&
    'left' in expr &&
    'right' in expr
  ) {
    return [...andTerms(expr.left), ...andTerms(expr.right)];
  }
  return [expr];
}

export function fullBtreeRange(
  encoder: SecondaryEncoder & { indexType: 'BTREE' }
): { low: Buffer; high: Buffer } {
  const scanner = scannerFor(encoder);
  const all = {
    values: [] as unknown as IndexPrefix<Columns>,
    inclusive: true,
  };
  const range = scanner.range(all, all);
  if (range === null) {
    throw new Error('full BTREE range is empty');
  }
  return range;
}

function scannerFor(
  encoder: SecondaryEncoder & { indexType: 'BTREE' }
): BtreeScanner<Columns> {
  let scanner = scanners.get(encoder);
  if (scanner === undefined) {
    scanner = createBtreeScanner({
      indexType: 'BTREE',
      columns: indexColumnsFor(encoder.columns),
    });
    scanners.set(encoder, scanner);
  }
  return scanner;
}

export function planBtreeRange(input: {
  def: TableDef;
  from: FromJoin;
  where: unknown;
  columnRefMap: RowListParams['columnRefMap'];
  encoder: SecondaryEncoder & { indexType: 'BTREE' };
  timeZone: string;
}): BtreeRangePlan | null | undefined {
  const { def, from, where, columnRefMap, encoder, timeZone } = input;
  const scanner = scannerFor(encoder);

  const slots: Slot[] = encoder.columns.map((column) => ({
    column,
    isNull: false,
    notNull: false,
  }));

  function slotOf(expr: unknown): Slot | undefined {
    if (
      !isColumnRef(expr) ||
      typeof expr.column !== 'string' ||
      columnRefMap.get(expr)?.from !== from
    ) {
      return undefined;
    }
    const wanted = expr.column.toLowerCase();
    const slot = slots.find(
      (candidate) => candidate.column.column_name.toLowerCase() === wanted
    );
    if (slot === undefined || FLOATING_TYPES.has(slot.column.mysql_type)) {
      return undefined;
    }
    return slot;
  }

  function valueOf(slot: Slot, expr: unknown): EncoderInput | undefined {
    const attr = literalAttr(def, slot.column, expr, timeZone);
    return attr === undefined
      ? undefined
      : encoderInput(slot.column, { [slot.column.dynamodb_name]: attr });
  }

  for (const term of andTerms(where)) {
    if (
      typeof term !== 'object' ||
      term === null ||
      !('type' in term) ||
      term.type !== 'binary_expr' ||
      !('operator' in term) ||
      !('left' in term) ||
      !('right' in term) ||
      typeof term.operator !== 'string'
    ) {
      continue;
    }
    const operator: string = term.operator;
    const left: unknown = term.left;
    const right: unknown = term.right;

    if (operator === 'BETWEEN') {
      const slot = slotOf(left);
      const items = listItems(right);
      if (slot === undefined || items?.length !== 2) {
        continue;
      }
      const lower = valueOf(slot, items[0]);
      const upper = valueOf(slot, items[1]);
      if (lower !== undefined) {
        slot.lower ??= { value: lower, inclusive: true };
      }
      if (upper !== undefined) {
        slot.upper ??= { value: upper, inclusive: true };
      }
    } else if (operator === 'IS' || operator === 'IS NOT') {
      const slot = slotOf(left);
      const isNull =
        typeof right === 'object' &&
        right !== null &&
        'type' in right &&
        right.type === 'null';
      if (slot === undefined || !slot.column.nullable || !isNull) {
        continue;
      }
      if (operator === 'IS') {
        slot.isNull = true;
      } else {
        slot.notNull = true;
      }
    } else if (operator === 'LIKE') {
      const slot = slotOf(left);
      const text = keyLiteral(right);
      if (
        slot === undefined ||
        typeof text !== 'string' ||
        (typeof right === 'object' &&
          right !== null &&
          'escape' in right &&
          right.escape !== null &&
          right.escape !== undefined) ||
        !LIKE_TYPES.has(slot.column.mysql_type) ||
        !LIKE_COLLATIONS.has(slot.column.collation ?? '') ||
        !text.endsWith('%')
      ) {
        continue;
      }
      const prefix = text.slice(0, -1);
      if (/[%_\\]/.test(prefix)) {
        continue;
      }
      slot.like ??= prefix;
    } else {
      const flipped = FLIPPED.get(operator);
      if (flipped === undefined) {
        continue;
      }
      const leftSlot = slotOf(left);
      const slot = leftSlot ?? slotOf(right);
      if (slot === undefined) {
        continue;
      }
      const value = valueOf(slot, leftSlot === undefined ? left : right);
      if (value === undefined) {
        continue;
      }
      const op = leftSlot === undefined ? flipped : operator;
      if (op === '=') {
        slot.eq ??= value;
      } else if (op === '>' || op === '>=') {
        slot.lower ??= { value, inclusive: op === '>=' };
      } else if (op === '<' || op === '<=') {
        slot.upper ??= { value, inclusive: op === '<=' };
      }
    }
  }

  const pinned: EncoderInput[] = [];
  for (const slot of slots) {
    if (slot.eq === undefined) {
      break;
    }
    pinned.push(slot.eq);
  }

  const leading = pinned as unknown as IndexPrefix<Columns>;
  const next = slots[pinned.length];
  if (next?.like !== undefined) {
    const range = scanner.like(leading, next.like);
    return { ...range, equalityColumns: pinned.length, rangeColumn: true };
  }
  const constrained =
    next !== undefined &&
    (next.isNull ||
      next.notNull ||
      next.lower !== undefined ||
      next.upper !== undefined);
  if (pinned.length === 0 && !constrained) {
    return undefined;
  }

  let lower: ScanBound<Columns> = { values: leading, inclusive: true };
  let upper: ScanBound<Columns> = { values: leading, inclusive: true };
  if (next !== undefined && next.isNull) {
    lower = {
      values: [...pinned, null] as unknown as IndexPrefix<Columns>,
      inclusive: true,
    };
    upper = lower;
  } else if (next !== undefined) {
    if (next.lower !== undefined) {
      lower = {
        values: [
          ...pinned,
          next.lower.value,
        ] as unknown as IndexPrefix<Columns>,
        inclusive: next.lower.inclusive,
      };
    } else if (
      next.column.nullable &&
      (next.upper !== undefined || next.notNull)
    ) {
      lower = {
        values: [...pinned, null] as unknown as IndexPrefix<Columns>,
        inclusive: false,
      };
    }
    if (next.upper !== undefined) {
      upper = {
        values: [
          ...pinned,
          next.upper.value,
        ] as unknown as IndexPrefix<Columns>,
        inclusive: next.upper.inclusive,
      };
    }
  }

  const range = scanner.range(lower, upper);
  if (range === null) {
    return null;
  }
  return {
    low: range.low,
    high: range.high,
    equalityColumns: pinned.length,
    rangeColumn: constrained,
  };
}
