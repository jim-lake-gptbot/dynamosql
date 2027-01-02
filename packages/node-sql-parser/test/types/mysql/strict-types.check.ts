import type { Select, ValueExpr, LikeEscape, NestedQueryAst, Binary, Delete, DeleteSingleTable, DeleteTargets, DeleteFromTargets } from './mysql';

// Positive: a HAVING bool is an ExpressionValue, so Select.having accepts it.
export const havingBool: Select['having'] = { type: 'bool', value: true };

// Positive: LikeEscape attaches to a ValueExpr right operand.
const escape: LikeEscape = { type: 'ESCAPE', value: { type: 'single_quote_string', value: '!' } };
export const right: ValueExpr = { type: 'single_quote_string', value: 'a', escape };

// Negative: the discriminator must be the literal 'ESCAPE'.
// @ts-expect-error type must be the literal 'ESCAPE'
export const badEscape: LikeEscape = { type: 'ESC', value: { type: 'single_quote_string', value: '!' } };

declare const sel: Select;

// Negative: NestedQueryAst has no tableList or columnList, even when they are undefined.
// @ts-expect-error NestedQueryAst has no tableList or columnList property
export const wrapped: NestedQueryAst = { ast: sel, tableList: undefined, columnList: undefined };

// Negative: Binary requires operator.
// @ts-expect-error Binary requires operator
export const noOp: Binary = { type: 'binary_expr', left: { type: 'number', value: 1 }, right: { type: 'number', value: 2 } };

// Delete is a union. Narrowing on `table === null` selects DeleteFromTargets, where the targets are
// in `from`. Otherwise `table` is the target list, and `addition: true` selects DeleteSingleTable.
declare const del: Delete;
export function deleteTargetNames(d: Delete): string[] {
  if (d.table === null) {
    const names: string[] = [];
    // DELETE cannot produce Dual, so every target entry has a table name.
    for (const entry of d.from) names.push(entry.table);
    return names;
  }
  return d.table.map(target => target.table);
}
export function isSingleTableDelete(d: Delete): d is DeleteSingleTable {
  return d.table !== null && d.table.length === 1 && d.table[0].addition === true;
}
export const singleTableName: string | undefined = isSingleTableDelete(del) ? del.table[0].table : undefined;
// Narrow-only access without `'table' in` checks: DeleteFromTargets keeps `from` as the target list.
// `using` is an array or a LeftmostJoinGroup object, so Array.isArray separates the two.
export function fromTargetsUsing(d: Delete): boolean {
  return Array.isArray(d.using) ? d.using.length > 0 : d.using !== null;
}
// Start with valid statements so each negative check changes just one field.
const a = { db: null, table: 'a', as: null };
const b = { db: null, table: 'b', as: null };
const explicit: DeleteTargets = {
  with: null, type: 'delete', table: [a], from: [a], using: null,
  where: null, orderby: null, limit: null,
};
const single: DeleteSingleTable = { ...explicit, table: [{ ...a, addition: true }], from: [a] };
const viaUsing: DeleteFromTargets = { ...explicit, table: null, from: [a, b], using: [a, b] };

// @ts-expect-error Dual cannot be a delete target
export const dualInTargets: DeleteTargets = { ...explicit, table: [{ type: 'dual' }] };
// @ts-expect-error an implicit target needs addition: true
export const singleWithoutAddition: DeleteSingleTable = { ...single, table: [a] };
// @ts-expect-error Delete requires table even when the value is null
export const noDeleteTable: Delete = { with: null, type: 'delete', from: [a], using: null, where: null, orderby: null, limit: null };
// @ts-expect-error table must be an array or null
export const numericDeleteTable: Delete = { ...single, table: 42 };
// @ts-expect-error addition cannot be a string
export const stringAddition: Delete = { ...single, table: [{ ...a, addition: 'x' }] };
// @ts-expect-error explicit targets and implicit targets are distinct
export const implicitAsExplicit: DeleteTargets = single;
// @ts-expect-error an explicit target list cannot be empty
export const emptyTargets: Delete = { ...explicit, table: [] };
// @ts-expect-error a single-table DELETE requires a source
export const emptyFrom: Delete = { ...single, from: [] };
// @ts-expect-error USING requires a source
export const emptyUsing: Delete = { ...viaUsing, using: [] };
// @ts-expect-error the parser only emits addition: true or omits the flag
export const falseAddition: Delete = { ...single, table: [{ ...a, addition: false }] };
// @ts-expect-error target-before-FROM syntax cannot also have a DELETE-level USING clause
export const mixedForms: DeleteTargets = { ...explicit, using: [a] };

// One target with USING retains addition: true, but follows the multi-table restrictions.
const rowCount = { type: 'number', value: 1 } as const;
const bareLimit = { seperator: '', value: [rowCount] } satisfies NonNullable<DeleteSingleTable['limit']>;
export const countedDelete: DeleteSingleTable = { ...single, using: null, limit: bareLimit };
export const oneUsing = { ...single, using: [a], orderby: null, limit: null } satisfies DeleteSingleTable;

// @ts-expect-error no LIMIT with USING, even when only one target is named
export const usingLimit: Delete = { ...oneUsing, limit: bareLimit };
// @ts-expect-error no ORDER BY with USING
export const usingOrder: Delete = { ...oneUsing, orderby: [{ type: 'ASC', expr: rowCount }] };
// @ts-expect-error USING names cannot declare aliases
export const usingAlias: Delete = { ...oneUsing, from: [{ ...a, as: 'x' }] };
// @ts-expect-error PARTITION belongs on the source side of USING
export const usingPartition: Delete = { ...oneUsing, from: [{ ...a, partition: ['p0'] }] };
// @ts-expect-error DELETE LIMIT requires one row count
export const noDeleteCount: Delete = { ...countedDelete, limit: { seperator: '', value: [] } };
// @ts-expect-error DELETE LIMIT never takes a second count
export const twoDeleteCounts: Delete = { ...countedDelete, limit: { seperator: '', value: [rowCount, rowCount] } };
// @ts-expect-error comma is a SELECT-only LIMIT separator
export const commaDeleteCount: Delete = { ...countedDelete, limit: { seperator: ',', value: [rowCount, rowCount] } };
// @ts-expect-error OFFSET is a SELECT-only LIMIT separator
export const offsetDeleteCount: Delete = { ...countedDelete, limit: { seperator: 'offset', value: [rowCount, rowCount] } };

// Structural assignment must also reject invalid targets that pass excess-property checks.
const joinedName = { ...a, join: 'INNER JOIN' } as const;
const partitionedName = { ...a, partition: ['p0'] };
// @ts-expect-error a join is never an explicit target
export const joinedTarget: DeleteTargets = { ...explicit, table: [joinedName] };
// @ts-expect-error a partition is never part of an explicit target
export const partitionedTarget: DeleteTargets = { ...explicit, table: [partitionedName] };

// Optimizer hints: narrowing on the literal `name` exposes that hint's fields without casts.
import type { OptimizerGenericHint, OptimizerHint } from './mysql';

export function queryBlockOf(hint: OptimizerHint): string | undefined {
  if (hint.name === 'QB_NAME') return hint.queryBlock;
  return undefined;
}

export function setVarNameOf(hint: OptimizerHint): string | undefined {
  if (hint.name !== 'SET_VAR') return undefined;
  const scale: 'K' | 'M' | 'G' | undefined = hint.value.type === 'number' || hint.value.type === 'large_number' ? hint.value.scale : undefined;
  return scale === undefined ? hint.variable : hint.variable + scale;
}

export function millisOf(hint: OptimizerHint): number | undefined {
  return hint.name === 'MAX_EXECUTION_TIME' ? hint.value : undefined;
}

export function indexNamesOf(hint: OptimizerHint): string[] | undefined {
  if (hint.name !== 'INDEX') return undefined;
  const table: string = hint.table.table;
  return [table, ...hint.indexes];
}

export function prefixTablesOf(hint: OptimizerHint): string[] | undefined {
  if (hint.name !== 'JOIN_PREFIX') return undefined;
  return hint.tables.map(t => t.table);
}

// Negative: JOIN_PREFIX has tables, not indexes.
// @ts-expect-error JOIN_PREFIX has no indexes
export const joinWithIndexes: OptimizerHint = { name: 'JOIN_PREFIX', tables: [], indexes: [] };

// Negative: MAX_EXECUTION_TIME takes a numeric value, not a string.
// @ts-expect-error MAX_EXECUTION_TIME value must be a number
export const maxExecString: OptimizerHint = { name: 'MAX_EXECUTION_TIME', value: '500' };

// Negative: the legacy raw shape is not a hint.
// @ts-expect-error legacy raw args shape is not allowed
export const legacyHint: OptimizerHint = { name: 'QB_NAME', args: 'x' };

// Negative: QB_NAME requires queryBlock.
// @ts-expect-error QB_NAME requires queryBlock
export const qbMissing: OptimizerHint = { name: 'QB_NAME' };

// Negative: an unknown hint name is not in the union.
// @ts-expect-error unknown hint name
export const unknownName: OptimizerHint = { name: 'NOT_A_HINT', queryBlock: 'a' };

// Negative: names are the uppercase literals only.
// @ts-expect-error lowercase name is not a literal member
export const lowerName: OptimizerHint = { name: 'qb_name', queryBlock: 'a' };

// Negative: SUBQUERY takes one of the two strategy keywords.
// @ts-expect-error SUBQUERY strategy must be INTOEXISTS or MATERIALIZATION
export const badSubquery: OptimizerHint = { name: 'SUBQUERY', strategy: 'LOOSESCAN' };

// Reader element type and public hint must be mutually assignable.
import type { readHintBody } from '../../../src/optimizer-hints';

type ReaderHint = NonNullable<ReturnType<typeof readHintBody>>[number];

export function readerToPublic(item: ReaderHint): OptimizerHint | OptimizerGenericHint {
  return item;
}

export function publicToReader(hint: OptimizerHint | OptimizerGenericHint): ReaderHint {
  return hint;
}

// Narrowing: QB_NAME exposes a required string queryBlock.
export function qbNameBlock(hint: OptimizerHint): string | undefined {
  if (hint.name !== 'QB_NAME') return undefined;
  const block: string = hint.queryBlock;
  return block;
}

// Narrowing: SET_VAR exposes variable and a typed OptimizerHintValue.
export function setVarFields(hint: OptimizerHint): { variable: string; type: string } | undefined {
  if (hint.name !== 'SET_VAR') return undefined;
  const variable: string = hint.variable;
  return { variable, type: hint.value.type };
}

// Narrowing: INDEX exposes one table and an indexes string list.
export function indexFields(hint: OptimizerHint): { table: string; indexes: string[] } | undefined {
  if (hint.name !== 'INDEX') return undefined;
  return { table: hint.table.table, indexes: hint.indexes };
}

// Negative: SEMIJOIN strategies are the four keywords only.
// @ts-expect-error BOGUS is not a SEMIJOIN strategy
export const bogusSemijoin: OptimizerHint = { name: 'SEMIJOIN', strategies: ['BOGUS'] };

// Negative: SUBQUERY takes INTOEXISTS or MATERIALIZATION, not an arbitrary string.
// @ts-expect-error X is not a SUBQUERY strategy
export const xSubquery: OptimizerHint = { name: 'SUBQUERY', strategy: 'X' };

// Negative: QB_NAME without queryBlock is missing a required field.
// @ts-expect-error QB_NAME requires queryBlock
export const qbNoBlock: OptimizerHint = { name: 'QB_NAME' };

// Negative: legacy raw args are not an OptimizerHint.
// @ts-expect-error legacy raw args are not allowed
export const legacyBka: OptimizerHint = { name: 'BKA', args: '...' };

// --- ALTER SET/DROP DEFAULT: canonical names and aliases ---
import type {
  AlterSetColumnDefault, AlterDropColumnDefault, AlterSetDefault, AlterDropDefault,
  AlterAddColumnList, AlterKeysSwitch, AlterExpr,
  StatsPersistentValue, StatsAutoRecalcValue, PackKeysValue,
  IndexType, TablePartitionByHash, TablePartitionByRange, PartitionDefinition,
} from './mysql';

const colRef = { type: 'column_ref' as const, table: null, column: 'status' };
const numExpr = { type: 'number' as const, value: 1 };

// Positive: canonical AlterSetColumnDefault shape.
export const setDefault: AlterSetColumnDefault = {
  type: 'alter', resource: 'column', action: 'set default', keyword: 'column',
  column: colRef, default: numExpr,
};

// Positive: alias resolves to the same shape.
export const setDefaultAlias: AlterSetDefault = setDefault;

// Positive: canonical AlterDropColumnDefault shape (no `default` field).
export const dropDefault: AlterDropColumnDefault = {
  type: 'alter', resource: 'column', action: 'drop default', keyword: 'column',
  column: colRef,
};

// Positive: alias resolves to the same shape.
export const dropDefaultAlias: AlterDropDefault = dropDefault;

// Negative: SET DEFAULT requires the `default` expression.
// @ts-expect-error SET DEFAULT requires default
export const missingSetDefault: AlterSetColumnDefault = {
  type: 'alter', resource: 'column', action: 'set default', keyword: 'column',
  column: colRef,
};

// Negative: DROP DEFAULT must not have a `default` field.
// @ts-expect-error DROP DEFAULT has no default field
export const extraDropDefault: AlterDropColumnDefault = { type: 'alter', resource: 'column', action: 'drop default', keyword: 'column', column: colRef, default: numExpr };

// Positive: both aliases are members of AlterExpr.
export const setInExpr: AlterExpr = setDefaultAlias;
export const dropInExpr: AlterExpr = dropDefaultAlias;

// Positive: AlterAddColumnList.
export const addColList: AlterAddColumnList = {
  type: 'alter', resource: 'column', action: 'add', keyword: 'column',
  columns: [],
};

// Negative: AlterAddColumnList action must be 'add'.
// @ts-expect-error action must be 'add'
export const badAddColList: AlterAddColumnList = { type: 'alter', resource: 'column', action: 'modify', keyword: 'column', columns: [] };

// Positive: AlterKeysSwitch.
export const keysSwitch: AlterKeysSwitch = {
  type: 'alter', resource: 'keys', action: 'disable',
};

// Negative: AlterKeysSwitch action must be 'disable' or 'enable'.
// @ts-expect-error action must be disable or enable
export const badKeysSwitch: AlterKeysSwitch = { type: 'alter', resource: 'keys', action: 'toggle' };

// --- Stats and pack_keys option values ---
const persistentOk: StatsPersistentValue = 'default';
const persistentOk0: StatsPersistentValue = '0';
const persistentOk1: StatsPersistentValue = '1';
export { persistentOk, persistentOk0, persistentOk1 };

// @ts-expect-error STATS_PERSISTENT value must be 'default', '0' or '1'
export const badPersistent: StatsPersistentValue = '2';

const recalcOk: StatsAutoRecalcValue = 'default';
export { recalcOk };
// @ts-expect-error STATS_AUTO_RECALC value must be 'default', '0' or '1'
export const badRecalc: StatsAutoRecalcValue = 'true';

const packOk: PackKeysValue = 'default';
export { packOk };
// @ts-expect-error PACK_KEYS value must be 'default', '0' or '1'
export const badPackKeys: PackKeysValue = 'yes';

// --- IndexType: only btree and hash ---
const usingBtree: IndexType = { keyword: 'using', type: 'btree' };
const usingHash: IndexType = { keyword: 'using', type: 'hash' };
export { usingBtree, usingHash };

// @ts-expect-error IndexType type must be btree or hash
export const badIndexType: IndexType = { keyword: 'using', type: 'rtree' };

// --- Partition: method must be a valid literal ---
const hashPart: TablePartitionByHash = {
  type: 'partition by', method: 'hash', columns: [colRef], count: 4,
};
export { hashPart };

// @ts-expect-error partition method must be 'hash' or 'linear hash'
export const badHashMethod: TablePartitionByHash = { type: 'partition by', method: 'range', columns: [colRef], count: 4 };

// @ts-expect-error RANGE partition requires definitions
export const badRangePart: TablePartitionByRange = {
  type: 'partition by', method: 'range', columns_keyword: false, columns: [colRef],
};
