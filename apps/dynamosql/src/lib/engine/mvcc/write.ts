import { randomUUID } from 'node:crypto';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { zstdCompressSync } from 'node:zlib';

import { SQLError } from '@/error';
import type { Transaction } from '@/lib/transaction_manager';
import { backoffDelayMs } from '@/tools/backoff';
import type { TransactWriteEntry } from '@/tools/dynamodb';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { NEVER_ABORT } from '@/tools/never_abort';

import { cellConvert } from '../helpers/cell_convert';

import { findTable, toTableInfo } from './catalog';
import { ExpressionNames } from './helpers/expression';
import { identityTargets } from './identity';
import { endLease, leaseLive } from './reader_lease';
import {
  MAX_COMMIT_ATTEMPTS,
  MVCC_TABLES,
  cachedSnapshot,
  cancellationCodes,
  dirtiedTables,
  dirtyAfter,
  dirtySetClauses,
  domainKey,
  isConditionFailed,
  observe,
  readAttr,
  readSnapshot,
  rememberTxGuess,
  txGuesses,
  walkTxChain,
} from './storage';
import {
  ITEM_OVERHEAD_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_REQUEST_BYTES,
  PAYLOAD_OVERHEAD_BYTES,
  checkLinks,
  finishCommit,
  httpStatus,
  identityIds,
  stageStatement,
  txStateFor,
} from './transaction';
import {
  decodeDecimalCoefficient,
  doubleFromOrderedBytes,
  encodeRow,
  fitsDecimalExactly,
  payloadJson,
} from './values';

import type { CellRow, CellValue } from '../index';
import type { VersionQuery } from './helpers/expression';
import type { Change } from './identity';
import type {
  EncodedKey,
  EncoderInput,
  MvccContext,
  Snapshot,
  TableEncoders,
} from './storage';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';

const MAX_TRANSACTION_ITEMS = 100;
export const MAX_CHANGE_ORDINAL = 0xffffffff;

const STRING_KEY_TYPES: ReadonlySet<string> = new Set(['VARCHAR', 'VARBINARY']);
const EXACT_KEY_TYPES: ReadonlySet<string> = new Set([
  'TINYINT',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'BIGINT',
  'DECIMAL',
  ...STRING_KEY_TYPES,
]);

export type KeyLiteral = string | number;

interface WriteStart {
  snapshot: Snapshot;
  tx: number;
}

export interface CommitMessages {
  verb: 'delete' | 'insert' | 'update';
  conflict: string;
  unresolved: string;
}

export interface DataKey {
  name: string;
  attr: AttributeValue;
  encoded: EncodedKey;
}

export interface PlanEntry {
  table: string;
  item: ItemRecord;
  kind: 'delete' | 'insert' | 'update';
  tableDef: TableDef;
  dynamodbTable: string;
  pk: ItemRecord;
  values?: ItemRecord;
}

export interface PlanRead {
  dynamodbTable: string;
  pk: ItemRecord;
  values?: ItemRecord;
}

interface CommitPlan {
  snapshot: Snapshot;
  entries: PlanEntry[];
  reads: PlanRead[];
}

export type CommitPlanner = (
  snapshot: Snapshot,
  tx: number,
  attempt: number,
  ordinals: Map<string, number>
) => Promise<CommitPlan | undefined>;

export interface UniqueCheck {
  keyName: string;
  keyValue: string;
  query: VersionQuery;
  read: PlanRead;
}

export interface StatementState {
  ordinals: Map<string, number>;
  uniqueTuples: Map<string, Set<string>>;
}

export function newStatementState(
  ordinals = new Map<string, number>()
): StatementState {
  return { ordinals, uniqueTuples: new Map() };
}

interface SecondaryWrites {
  entries: PlanEntry[];
  uniqueChecks: UniqueCheck[];
}

export async function startWrite(
  ctx: MvccContext,
  table: string
): Promise<WriteStart> {
  const snapshot = cachedSnapshot(ctx) ?? (await readSnapshot(ctx));
  if (snapshot === undefined) {
    throw new SQLError({ err: 'table_not_found', args: [table] });
  }
  const tx = Math.max(txGuesses.get(domainKey(ctx)) ?? 0, snapshot.highest + 1);
  return { snapshot, tx };
}

function changePayload(entries: PlanEntry[]): string {
  return `{"overflow":false,"changes":[${entries.map((e) => changeJson(e.kind, e.tableDef, e.dynamodbTable, e.pk, e.values)).join(',')}]}`;
}

function commitItems(
  ctx: MvccContext,
  txUuid: string,
  tx: number,
  snapshot: Snapshot,
  entries: PlanEntry[],
  payload: Buffer,
  trailing: TransactWriteEntry[]
): TransactWriteEntry[] {
  const domain = ctx.session.transactionDomain;
  const highest = Math.max(snapshot.highest, tx);
  const state = new ExpressionNames();
  const setClauses = [
    `${state.name('head_tx_id')} = ${state.num(tx)}`,
    `${state.name('parent_tx_id')} = ${state.num(snapshot.head)}`,
    `${state.name('highest_committed_tx_id')} = ${state.num(highest)}`,
    `${state.name('schema_id')} = ${state.num(snapshot.schemaId)}`,
    ...dirtySetClauses(state, snapshot.dirty, dirtiedTables(entries), tx),
  ];
  const stateUpdate = `SET ${setClauses.join(', ')}`;
  const stateCondition = `${state.name('head_tx_id')} = ${state.num(snapshot.head)} AND ${state.name('highest_committed_tx_id')} = ${state.num(snapshot.highest)} AND ${state.name('compacted_below_tx_id')} = ${state.num(snapshot.floor)} AND ${state.name('schema_id')} = ${state.num(snapshot.schemaId)} AND ${state.name('compacted_below_tx_id')} <= ${state.num(tx)}`;
  return [
    {
      put: {
        table: MVCC_TABLES.transaction,
        item: {
          tx_domain: { S: domain },
          tx_id: { N: String(tx) },
          tx_uuid: { S: txUuid },
          last_alive: { N: String(Math.floor(Date.now() / 1000)) },
          parent_tx_id: { N: String(snapshot.head) },
          schema_id: { N: String(snapshot.schemaId) },
          payload_zstd: { B: payload },
        },
        condition: 'attribute_not_exists(#d)',
        names: { '#d': 'tx_domain' },
      },
    },
    ...entries.map(({ table, item }) => ({
      put: {
        table,
        item,
        condition: 'attribute_not_exists(#k)',
        names: { '#k': 'INDEX_TX_ID' in item ? 'INDEX_TX_ID' : 'TX_ID' },
      },
    })),
    {
      update: {
        table: MVCC_TABLES.state,
        key: { tx_domain: { S: domain } },
        expression: stateUpdate,
        condition: stateCondition,
        names: state.names,
        values: state.values,
      },
    },
    ...trailing,
  ];
}

export function leaseCheck(
  domain: string,
  leaseKey: string
): TransactWriteEntry {
  const names = new ExpressionNames();
  return {
    check: {
      table: MVCC_TABLES.readerLease,
      key: { tx_domain: { S: domain }, lease_key: { S: leaseKey } },
      condition: `${names.name('expires_at')} > ${names.num(Math.floor(Date.now() / 1000))}`,
      names: names.names,
      values: names.values,
    },
  };
}

async function latestTxId(ctx: MvccContext): Promise<number> {
  const names = new ExpressionNames();
  const keyCondition = `${names.name('tx_domain')} = ${names.str(ctx.session.transactionDomain)}`;
  const projection = names.projection(['tx_id']);
  const [latest] = await ctx.dynamodb.queryFirst({
    table: MVCC_TABLES.transaction,
    keyCondition,
    projection,
    names: names.names,
    values: names.values,
    forward: false,
    consistent: true,
    limit: 1,
    signal: ctx.signal,
  });
  return latest === undefined
    ? 0
    : readAttr(latest, MVCC_TABLES.transaction, 'tx_id', 'N');
}

export async function commitWithRetry(
  ctx: MvccContext,
  start: WriteStart,
  messages: CommitMessages,
  planner: CommitPlanner
): Promise<boolean> {
  const domain = ctx.session.transactionDomain;
  const txUuid = randomUUID();
  let { snapshot, tx } = start;
  let conflicts = 0;

  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
    ctx.signal.throwIfAborted();
    const plan = await planner(snapshot, tx, attempt, new Map());
    if (plan === undefined || plan.entries.length === 0) {
      return false;
    }
    assertItemLimit(messages.verb, plan.entries.length + 2);
    snapshot = plan.snapshot;
    const payload = zstdCompressSync(Buffer.from(changePayload(plan.entries)));
    const highest = Math.max(snapshot.highest, tx);

    try {
      await ctx.dynamodb.transactWriteItems(
        commitItems(ctx, txUuid, tx, snapshot, plan.entries, payload, []),
        ctx.signal
      );
      await observe(
        ctx,
        {
          ...snapshot,
          head: tx,
          highest,
          dirty: dirtyAfter(snapshot.dirty, dirtiedTables(plan.entries), tx),
        },
        { tx_id: tx, parent_tx_id: snapshot.head, schema_id: snapshot.schemaId }
      ).catch(() => undefined);
      rememberTxGuess(ctx, tx);
      return true;
    } catch (err) {
      if (ctx.signal.aborted) {
        throw err;
      }
      const codes = cancellationCodes(err);
      const retryable =
        isConditionFailed(err) || codes.includes('TransactionConflict');
      if (!retryable) {
        const status = httpStatus(err);
        if (status !== undefined && status >= 400 && status < 500) {
          throw err;
        }
        const state = await readSnapshot(ctx, true);
        if (state === undefined) {
          throw new Error(
            `mvcc ${MVCC_TABLES.state} has no row for ${domain}`,
            { cause: err }
          );
        }
        if ((await walkTxChain(ctx, state, tx, snapshot.floor)) === undefined) {
          throw new Error(messages.unresolved, { cause: err });
        }
        rememberTxGuess(ctx, tx);
        return true;
      }
      if (codes.includes('TransactionConflict')) {
        await sleepMs(backoffDelayMs(conflicts), undefined, {
          signal: ctx.signal,
        });
        conflicts += 1;
      }
      const [reloaded, transactionHighest] = await Promise.all([
        readSnapshot(ctx, true),
        latestTxId(ctx),
      ]);
      if (reloaded === undefined) {
        throw new Error(`mvcc ${MVCC_TABLES.state} has no row for ${domain}`, {
          cause: err,
        });
      }
      snapshot = reloaded;
      tx = Math.max(transactionHighest, snapshot.highest) + 1;
    }
  }
  throw new Error(messages.conflict);
}

export async function commitPinnedWrite(
  ctx: MvccContext,
  transaction: Transaction,
  messages: CommitMessages,
  planner: CommitPlanner
): Promise<boolean> {
  const state = txStateFor(ctx, transaction);
  if (state.tx !== undefined || state.done || state.fenced) {
    return stageStatement(ctx, transaction, planner);
  }
  const pinned = await state.ready;
  let tx = Math.max(txGuesses.get(domainKey(ctx)) ?? 0, pinned.highest + 1);
  const firstPlan = await planner(pinned, tx, 0, new Map());
  if (firstPlan === undefined || firstPlan.entries.length === 0) {
    return false;
  }
  let plan = firstPlan;
  const firstPayload = zstdCompressSync(
    Buffer.from(changePayload(plan.entries))
  );
  const itemCount =
    plan.entries.length + 2 + (state.lease === undefined ? 0 : 1);
  const itemBytes = plan.entries.reduce(
    (sum, { item }) =>
      sum + ITEM_OVERHEAD_BYTES + Buffer.byteLength(JSON.stringify(item)),
    0
  );
  const fits =
    itemCount <= MAX_TRANSACTION_ITEMS &&
    firstPayload.byteLength + PAYLOAD_OVERHEAD_BYTES <= MAX_PAYLOAD_BYTES &&
    firstPayload.byteLength + itemBytes + 2 * ITEM_OVERHEAD_BYTES <=
      MAX_REQUEST_BYTES;
  if (!fits) {
    return stageStatement(ctx, transaction, planner);
  }
  const txUuid = randomUUID();
  const detached: MvccContext = { ...ctx, signal: NEVER_ABORT };
  const targets = (state.targets ??= identityTargets(pinned.catalog));
  let observed = pinned;
  let conflicts = 0;

  for (let attempt = 0; ; attempt++) {
    ctx.signal.throwIfAborted();
    const lease = state.lease;
    if (
      attempt >= MAX_COMMIT_ATTEMPTS ||
      tx < observed.floor ||
      (lease !== undefined && !leaseLive(lease))
    ) {
      throw new SQLError('ER_LOCK_DEADLOCK');
    }
    const payload = zstdCompressSync(Buffer.from(changePayload(plan.entries)));
    const trailing: TransactWriteEntry[] =
      lease === undefined
        ? []
        : [leaseCheck(ctx.session.transactionDomain, lease.key)];
    const changes: Change[] = [
      ...plan.entries.map((entry): Change => ({
        txId: tx,
        kind: 'row',
        deleted: entry.kind === 'delete',
        dynamodbTable: entry.dynamodbTable,
        pk: entry.pk,
        values: entry.values,
      })),
      ...plan.reads.map((read): Change => ({
        txId: tx,
        kind: 'row',
        deleted: false,
        dynamodbTable: read.dynamodbTable,
        pk: read.pk,
        values: read.values,
      })),
    ];
    const ours = new Set([
      ...state.reads,
      ...changes.flatMap((change) => identityIds(targets, change)),
    ]);

    try {
      await ctx.dynamodb.transactWriteItems(
        commitItems(ctx, txUuid, tx, observed, plan.entries, payload, trailing),
        ctx.signal
      );
    } catch (err) {
      const codes = cancellationCodes(err);
      if (
        lease !== undefined &&
        codes[plan.entries.length + 2] === 'ConditionalCheckFailed'
      ) {
        throw new SQLError({ code: 'ER_LOCK_DEADLOCK', cause: err });
      }
      if (
        codes
          .slice(0, plan.entries.length + 1)
          .includes('ConditionalCheckFailed')
      ) {
        tx = Math.max(await latestTxId(ctx), observed.highest) + 1;
        const replanned = await planner(pinned, tx, attempt, new Map());
        if (replanned === undefined || replanned.entries.length === 0) {
          return false;
        }
        plan = replanned;
        continue;
      }
      if (
        codes.includes('TransactionConflict') ||
        codes[plan.entries.length + 1] === 'ConditionalCheckFailed'
      ) {
        if (codes.includes('TransactionConflict')) {
          await sleepMs(backoffDelayMs(conflicts), undefined, {
            signal: ctx.signal,
          });
          conflicts += 1;
        }
        const latest = await readSnapshot(ctx, true);
        if (latest === undefined) {
          throw new Error(`mvcc ${MVCC_TABLES.state} has no row`, {
            cause: err,
          });
        }
        if (tx < latest.floor || latest.schemaId !== pinned.schemaId) {
          throw new SQLError('ER_LOCK_DEADLOCK');
        }
        const links = await walkTxChain(ctx, latest, pinned.head, pinned.floor);
        if (links === undefined) {
          throw new SQLError('ER_LOCK_DEADLOCK');
        }
        await checkLinks(ctx, state, links, ours, targets);
        observed = latest;
        continue;
      }
      const status = httpStatus(err);
      if (!ctx.signal.aborted && status !== undefined && status < 500) {
        throw err;
      }
      const settled = await readSnapshot(detached, true);
      if (
        settled === undefined ||
        (await walkTxChain(detached, settled, tx, pinned.floor)) === undefined
      ) {
        state.done = true;
        endLease(state.lease);
        throw new Error(messages.unresolved, { cause: err });
      }
    }
    await finishCommit(
      ctx,
      state,
      tx,
      {
        ...observed,
        head: tx,
        highest: Math.max(observed.highest, tx),
        dirty: dirtyAfter(observed.dirty, dirtiedTables(plan.entries), tx),
      },
      { tx_id: tx, parent_tx_id: observed.head, schema_id: observed.schemaId }
    );
    return true;
  }
}

export async function runWrite(
  ctx: MvccContext,
  transaction: Transaction,
  table: string,
  messages: CommitMessages,
  planner: CommitPlanner
): Promise<boolean> {
  if (!transaction.autoCommit) {
    return stageStatement(ctx, transaction, planner);
  }
  const start = await startWrite(ctx, table);
  return commitWithRetry(ctx, start, messages, planner);
}

export function assertItemLimit(
  verb: 'delete' | 'insert' | 'update',
  count: number
): void {
  if (count > MAX_TRANSACTION_ITEMS) {
    throw new Error(
      `mvcc ${verb} needs ${count} transaction items; the limit is ${MAX_TRANSACTION_ITEMS}`
    );
  }
}

export async function findCurrentTable(
  ctx: MvccContext,
  snapshot: Snapshot,
  attempt: number,
  database: string,
  name: string
): Promise<{ snapshot: Snapshot; table: TableDef }> {
  let current = snapshot;
  let table = findTable(current.catalog, database, name);
  if (table === undefined && attempt === 0) {
    const reloaded = await readSnapshot(ctx, true);
    if (reloaded === undefined) {
      throw new SQLError({ err: 'table_not_found', args: [name] });
    }
    current = reloaded;
    table = findTable(current.catalog, database, name);
  }
  if (table === undefined) {
    throw new SQLError({ err: 'table_not_found', args: [name] });
  }
  return { snapshot: current, table };
}

export function declaredDataKey(
  encoders: TableEncoders,
  row: ItemRecord
): DataKey {
  const { key, columns: declared, encode } = encoders.primary;
  if (encode === undefined) {
    const rowId = row[key.name];
    if (rowId?.N === undefined) {
      throw new Error(`mvcc ${key.name} has no row id in version`);
    }
    return { name: key.name, attr: rowId, encoded: BigInt(rowId.N) };
  }
  const [first, ...rest] = declared.map((col) => {
    const value = encoderInput(col, row);
    if (value === null) {
      throw new SQLError({ err: 'ER_BAD_NULL_ERROR', args: [col.column_name] });
    }
    return value;
  });
  if (first === undefined) {
    throw new Error(`mvcc ${key.name} has no primary columns`);
  }
  const [encoded] = encode([first, ...rest], 0, 0);
  const [single] = declared;
  const direct =
    declared.length === 1 &&
    single !== undefined &&
    key.name === single.dynamodb_name;
  const attr = direct ? row[key.name] : keyAttr(key.type, encoded);
  if (attr === undefined) {
    throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE', args: [key.name] });
  }
  return { name: key.name, attr, encoded };
}

export function keyLiteral(expr: unknown): KeyLiteral | undefined {
  if (
    typeof expr !== 'object' ||
    expr === null ||
    !('type' in expr) ||
    !('value' in expr)
  ) {
    return undefined;
  }
  const { type, value } = expr;
  if (
    (type === 'number' || type === 'bigint') &&
    (typeof value === 'number' || typeof value === 'string')
  ) {
    return value;
  }
  if (
    (type === 'single_quote_string' || type === 'double_quote_string') &&
    typeof value === 'string'
  ) {
    return value;
  }
  return undefined;
}

export function exactKeyItem(
  table: TableDef,
  columns: ColumnDef[],
  literals: Map<string, KeyLiteral>,
  timeZone: string
): ItemRecord | undefined {
  const engineColumns = toTableInfo(table).column_list;
  const keyRow: CellRow = {};
  for (const column of columns) {
    const literal = literals.get(column.column_name.toLowerCase());
    const engineColumn = engineColumns.find(
      (item) => item.name === column.column_name
    );
    if (
      literal === undefined ||
      engineColumn === undefined ||
      !EXACT_KEY_TYPES.has(column.mysql_type) ||
      (STRING_KEY_TYPES.has(column.mysql_type) && typeof literal !== 'string')
    ) {
      return undefined;
    }
    if (column.mysql_type === 'DECIMAL') {
      if (!fitsDecimalExactly(column, literal)) {
        return undefined;
      }
      keyRow[column.column_name] = String(literal);
      continue;
    }
    let value: CellValue;
    try {
      value = cellConvert(literal, engineColumn, {
        strict: true,
        singleRow: true,
        ignore: false,
        timeZone,
      });
    } catch (err) {
      if (err instanceof SQLError) {
        return undefined;
      }
      throw err;
    }
    if (
      value === null ||
      String(value) !== String(literal).replace(/^([+-]?\d+)\.0*$/, '$1')
    ) {
      return undefined;
    }
    keyRow[column.column_name] = value;
  }
  return encodeRow(table, keyRow);
}

export function keyText(attr: AttributeValue | undefined): string {
  if (attr === undefined) {
    throw new Error('mvcc version is missing its row key');
  }
  return attr.B !== undefined
    ? `B${Buffer.from(attr.B).toString('hex')}`
    : attr.S !== undefined
      ? `S${attr.S}`
      : `N${attr.N}`;
}

function claimUnique(
  state: StatementState,
  indexName: string,
  identity: string,
  keyValue: string
): void {
  const seen = state.uniqueTuples.get(indexName) ?? new Set<string>();
  if (seen.has(identity)) {
    throw new SQLError({
      err: 'dup_primary_key_entry',
      args: [keyValue, indexName],
    });
  }
  seen.add(identity);
  state.uniqueTuples.set(indexName, seen);
}

export function secondaryWrites(
  table: TableDef,
  snapshot: Snapshot,
  encoders: TableEncoders,
  row: ItemRecord,
  tx: number,
  dataKey: DataKey,
  op: 'delete' | 'insert' | 'update',
  state: StatementState = newStatementState()
): SecondaryWrites {
  const declared = encoders.primary.columns;
  const targets: ItemRecord =
    declared.length === 0 ? { DB_ROW_ID: dataKey.attr } : {};
  for (const col of declared) {
    targets[col.dynamodb_name] = row[col.dynamodb_name] ?? { NULL: true };
  }
  if (declared.length > 0) {
    targets[dataKey.name] = dataKey.attr;
  }
  const marker: ItemRecord = op === 'delete' ? { DELETED: { BOOL: true } } : {};
  const entries: PlanEntry[] = [];
  const uniqueChecks: UniqueCheck[] = [];

  for (const encoder of encoders.secondary) {
    const { index, columns } = encoder;
    const values = encoderValues(columns, row);
    const userAttrs: ItemRecord = {};
    for (const col of columns) {
      userAttrs[col.dynamodb_name] = row[col.dynamodb_name] ?? { NULL: true };
    }
    const common: ItemRecord = { ...userAttrs, ...targets };
    const unique = index.unique && !values.some((value) => value === null);
    const keyValue = values.map((value) => String(value)).join('-');
    const indexTable = `_${index.dynamodb_table}`;
    const ordinal = state.ordinals.get(index.index_uuid) ?? 0;
    if (ordinal > MAX_CHANGE_ORDINAL) {
      throw new Error(
        `mvcc ${op} needs more than ${MAX_CHANGE_ORDINAL + 1} entries in index ${index.index_name} in one transaction`
      );
    }

    if (encoder.indexType === 'BTREE') {
      const [, indexTxId] = encoder.encode(values, tx, ordinal);
      state.ordinals.set(index.index_uuid, ordinal + 1);
      const physical: ItemRecord = {
        INDEX_PARTITION: { S: 'ALL' },
        INDEX_TX_ID: { B: indexTxId },
      };
      entries.push({
        table: indexTable,
        item: { ...physical, TX_ID: { N: String(tx) }, ...marker, ...common },
        kind: op,
        tableDef: table,
        dynamodbTable: index.dynamodb_table,
        pk: physical,
        values: common,
      });
      if (unique) {
        const [, tupleKey] = encoder.encode(values, 0, 0);
        claimUnique(
          state,
          index.index_name,
          keyText({ B: tupleKey }),
          keyValue
        );
        const read: PlanRead = {
          dynamodbTable: index.dynamodb_table,
          pk: { INDEX_PARTITION: { S: 'ALL' }, INDEX_TX_ID: { B: tupleKey } },
          values: userAttrs,
        };
        const names = new ExpressionNames();
        const upper = encoder.encode(
          values,
          snapshot.ownTx ?? snapshot.highest,
          MAX_CHANGE_ORDINAL
        )[1];
        uniqueChecks.push({
          keyName: index.index_name,
          keyValue,
          query: {
            table: indexTable,
            keyCondition: `${names.name('INDEX_PARTITION')} = ${names.str('ALL')} AND ${names.name('INDEX_TX_ID')} BETWEEN ${names.value({ B: tupleKey })} AND ${names.value({ B: upper })}`,
            names: names.names,
            values: names.values,
            forward: false,
          },
          read,
        });
      }
      continue;
    }

    const partition = encoder.key;
    if (!encoder.unique) {
      const [hashKey, indexTxId] = encoder.encode(
        values,
        tx,
        ordinal,
        dataKey.encoded
      );
      const partitionAttr = keyAttr(partition.type, hashKey);
      if (isEmptyKey(partitionAttr)) {
        continue;
      }
      state.ordinals.set(index.index_uuid, ordinal + 1);
      const physical: ItemRecord = {
        [partition.name]: partitionAttr,
        INDEX_TX_ID: { B: indexTxId },
      };
      entries.push({
        table: indexTable,
        item: { ...physical, TX_ID: { N: String(tx) }, ...marker, ...common },
        kind: op,
        tableDef: table,
        dynamodbTable: index.dynamodb_table,
        pk: physical,
        values: common,
      });
      continue;
    }

    const [hashKey] = encoder.encode(values, tx, 0, dataKey.encoded);
    const partitionAttr = keyAttr(partition.type, hashKey);
    if (isEmptyKey(partitionAttr)) {
      continue;
    }
    if (unique) {
      claimUnique(state, index.index_name, keyText(partitionAttr), keyValue);
    }
    const partitionPk: ItemRecord = { [partition.name]: partitionAttr };
    entries.push({
      table: indexTable,
      item: {
        [partition.name]: partitionAttr,
        TX_ID: { N: String(tx) },
        ...marker,
        ...common,
      },
      kind: op,
      tableDef: table,
      dynamodbTable: index.dynamodb_table,
      pk: partitionPk,
      values: common,
    });
    if (unique) {
      const names = new ExpressionNames();
      uniqueChecks.push({
        keyName: index.index_name,
        keyValue,
        query: {
          table: indexTable,
          keyCondition: `${names.name(partition.name)} = ${names.value(partitionAttr)} AND ${names.name('TX_ID')} <= ${names.num(snapshot.ownTx ?? snapshot.highest)}`,
          names: names.names,
          values: names.values,
          forward: false,
        },
        read: {
          dynamodbTable: index.dynamodb_table,
          pk: partitionPk,
          values: userAttrs,
        },
      });
    }
  }
  return { entries, uniqueChecks };
}

export function changeJson(
  kind: 'delete' | 'insert' | 'update',
  table: TableDef,
  dynamodbTable: string,
  pk: ItemRecord,
  values?: ItemRecord
): string {
  const valuesPart =
    values === undefined ? '' : `,"values":${payloadJson(values)}`;
  return `{"kind":"${kind}","table_uuid":${JSON.stringify(table.table_uuid)},"dynamodb_table":${JSON.stringify(dynamodbTable)},"pk":${payloadJson(pk)}${valuesPart}}`;
}

export function keyAttr(
  type: 'B' | 'N' | 'S',
  value: EncodedKey
): AttributeValue {
  if (type === 'B') {
    return { B: Buffer.from(value as Buffer) };
  }
  if (type === 'S') {
    return { S: String(value) };
  }
  return { N: String(value) };
}

export function isEmptyKey(attr: AttributeValue): boolean {
  return attr.S === '' || (attr.B !== undefined && attr.B.length === 0);
}

export function encoderValues(
  columns: ColumnDef[],
  row: ItemRecord
): readonly [EncoderInput, ...EncoderInput[]] {
  const [first, ...rest] = columns.map((col) => encoderInput(col, row));
  if (first === undefined) {
    throw new Error('mvcc index has no columns');
  }
  return [first, ...rest];
}

export function encoderInput(col: ColumnDef, row: ItemRecord): EncoderInput {
  const attr = row[col.dynamodb_name];
  if (attr === undefined || attr.NULL === true) {
    return null;
  }
  if (attr.S !== undefined) {
    return attr.S;
  }
  if (attr.B !== undefined) {
    if (col.mysql_type === 'DOUBLE' || col.mysql_type === 'FLOAT') {
      return doubleFromOrderedBytes(attr.B);
    }
    if (col.mysql_type === 'DECIMAL') {
      return decodeDecimalCoefficient(attr.B);
    }
    return Buffer.from(attr.B);
  }
  const text = attr.N;
  if (text === undefined) {
    throw new Error(`mvcc ${col.column_name} has no stored value`);
  }
  switch (col.mysql_type) {
    case 'BIGINT':
    case 'DATETIME':
    case 'TIMESTAMP':
      return BigInt(text);
    case 'BIT':
      return (col.length ?? 1) <= 53 ? Number(text) : BigInt(text);
    default:
      return Number(text);
  }
}
