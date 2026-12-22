import { randomUUID } from 'node:crypto';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { zstdCompressSync } from 'node:zlib';

import { logger } from '@dynamosql/shared';

import { SQLError } from '@/error';
import type { Transaction } from '@/lib/transaction_manager';
import { RETRY_MAX_ATTEMPTS, backoffDelayMs } from '@/tools/backoff';
import { THROTTLE_ERRORS } from '@/tools/dynamodb';
import type { TransactWriteEntry } from '@/tools/dynamodb';
import type { ItemRecord } from '@/tools/dynamodb_helper';
import { NEVER_ABORT } from '@/tools/never_abort';

import { findTable } from './catalog';
import { ExpressionNames } from './helpers/expression';
import {
  changeIdentity,
  decodePayload,
  identityTargets,
  physicalId,
} from './identity';
import {
  confirmLease,
  endLease,
  leaseEntries,
  leaseLive,
  newLease,
} from './reader_lease';
import {
  MAX_COMMIT_ATTEMPTS,
  MVCC_TABLES,
  allocateId,
  cancellationCodes,
  dirtiedTables,
  dirtyAfter,
  dirtySetClauses,
  isConditionFailed,
  observe,
  readAttr,
  readSnapshot,
  rememberTxGuess,
  tableEncoders,
  walkTxChain,
} from './storage';
import { changeJson, leaseCheck } from './write';

import type {
  LockRowsParams,
  LockRowsResult,
  RowKey,
  UnlockRowsParams,
} from '../index';
import type { Change, Target } from './identity';
import type { ReaderLease } from './reader_lease';
import type { ChainLink, MvccContext, Snapshot } from './storage';
import type { CommitPlanner, PlanEntry } from './write';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export const MAX_PAYLOAD_BYTES = 350_000;
const MIN_SPILL_BYTES = 200_000;
export const PAYLOAD_OVERHEAD_BYTES = 64;
const MAX_REQUEST_ITEMS = 98;
export const MAX_REQUEST_BYTES = 3_500_000;
export const ITEM_OVERHEAD_BYTES = 100;
const REFRESH_MS = 60_000;
const PAGE_SIZE = 500;
const UNRESOLVED_MESSAGE =
  'mvcc commit outcome is unresolved; the transaction may still commit';
const RECORD_CONDITION = '#u = :u AND #p = :p AND attribute_not_exists(#i)';
const RECORD_NAMES = {
  '#u': 'tx_uuid',
  '#p': 'parent_tx_id',
  '#i': 'invalidated',
};
const STATE_CONDITION = '#f <= :t';
const STATE_NAMES = { '#f': 'compacted_below_tx_id' };

interface TxInfo {
  id: number;
  uuid: string;
  parent: number;
  view: Snapshot;
}

interface Refresh {
  timer: NodeJS.Timeout;
  controller: AbortController;
  busy: boolean;
}

interface PayloadItem {
  bytes: number;
  jsons: Map<string, string>;
}

interface OpenSpill {
  id: number;
  item: PayloadItem;
}

class UnresolvedCommitError extends Error {}

export interface TxState {
  ready: Promise<Snapshot>;
  tx?: TxInfo;
  targets?: Map<string, Target>;
  ordinals: Map<string, number>;
  indexKeys: Map<string, AttributeValue>;
  reads: Set<string>;
  lockedReads: Map<string, string>;
  changes: Map<string, Change>;
  dirtied: Set<string>;
  record: PayloadItem;
  overflow: boolean;
  open?: OpenSpill;
  nextSpill: number;
  checked: Set<number>;
  refresh?: Refresh;
  lease?: ReaderLease;
  fenced: boolean;
  done: boolean;
}

export function txStateFor(
  ctx: MvccContext,
  transaction: Transaction
): TxState {
  const existing = transaction.getData<TxState>('mvcc');
  if (existing !== undefined) {
    return existing;
  }
  const ready = readSnapshot({ ...ctx, signal: NEVER_ABORT }, true).then(
    (snapshot) => {
      if (snapshot === undefined) {
        throw new Error(`mvcc ${MVCC_TABLES.state} has no row`);
      }
      return snapshot;
    }
  );
  ready.catch(() => undefined);
  const state: TxState = {
    ready,
    ordinals: new Map(),
    indexKeys: new Map(),
    reads: new Set(),
    lockedReads: new Map(),
    changes: new Map(),
    dirtied: new Set(),
    record: { bytes: 0, jsons: new Map() },
    overflow: false,
    nextSpill: 1,
    checked: new Set(),
    fenced: false,
    done: false,
  };
  transaction.setData('mvcc', state);
  return state;
}

export async function stageStatement(
  ctx: MvccContext,
  transaction: Transaction,
  planner: CommitPlanner
): Promise<boolean> {
  const state = txStateFor(ctx, transaction);
  if (
    state.done ||
    state.fenced ||
    (state.lease !== undefined && !leaseLive(state.lease))
  ) {
    throw new SQLError('ER_LOCK_DEADLOCK');
  }
  await state.lease?.created.catch((err: unknown) => {
    throw new SQLError({ code: 'ER_LOCK_DEADLOCK', cause: err });
  });
  let tx = state.tx;
  if (tx === undefined) {
    let snapshot = await state.ready;
    const domain = ctx.session.transactionDomain;
    const uuid = randomUUID();
    const lease =
      state.lease === undefined
        ? newLease(ctx, transaction, snapshot.head)
        : undefined;
    const sentAt = { at: performance.now() };
    const id = await allocateId(
      ctx,
      MVCC_TABLES.transaction,
      'tx_id',
      (txId): ItemRecord => ({
        tx_domain: { S: domain },
        tx_id: { N: String(txId) },
        tx_uuid: { S: uuid },
        last_alive: { N: String(Math.floor(Date.now() / 1000)) },
        parent_tx_id: { N: String(snapshot.head) },
        schema_id: { N: String(snapshot.schemaId) },
        payload_zstd: {
          B: zstdCompressSync(Buffer.from('{"overflow":false,"changes":[]}')),
        },
      }),
      uuid,
      lease === undefined
        ? undefined
        : async (refresh) => {
            if (refresh) {
              const fresh = await readSnapshot(
                { ...ctx, signal: NEVER_ABORT },
                true
              );
              if (fresh === undefined) {
                throw new Error(`mvcc ${MVCC_TABLES.state} has no row`);
              }
              if (state.reads.size > 0 && fresh.head !== snapshot.head) {
                throw new SQLError('ER_LOCK_DEADLOCK');
              }
              snapshot = fresh;
              state.ready = Promise.resolve(fresh);
              lease.head = fresh.head;
            }
            sentAt.at = performance.now();
            return leaseEntries(lease);
          }
    );
    if (lease !== undefined) {
      state.lease = lease;
      confirmLease(lease, sentAt.at);
    }
    tx = { id, uuid, parent: snapshot.head, view: { ...snapshot, ownTx: id } };
    state.tx = tx;
    const controller = new AbortController();
    const refresh: Refresh = {
      controller,
      busy: false,
      timer: setInterval(() => {
        if (refresh.busy) {
          return;
        }
        refresh.busy = true;
        void (async (): Promise<void> => {
          try {
            await ctx.dynamodb.updateItem(
              {
                table: MVCC_TABLES.transaction,
                key: { tx_domain: { S: domain }, tx_id: { N: String(id) } },
                expression: 'SET last_alive = :now',
                names: { '#u': 'tx_uuid', '#i': 'invalidated' },
                condition: '#u = :u AND attribute_not_exists(#i)',
                values: {
                  ':now': { N: String(Math.floor(Date.now() / 1000)) },
                  ':u': { S: uuid },
                },
              },
              controller.signal
            );
          } catch (err) {
            if (isConditionFailed(err)) {
              state.fenced = true;
              state.refresh = undefined;
              clearInterval(refresh.timer);
              controller.abort();
              return;
            }
            if (!controller.signal.aborted) {
              logger.error('mvcc transaction refresh failed:', id, err);
            }
          }
        })().finally(() => {
          refresh.busy = false;
        });
      }, REFRESH_MS),
    };
    refresh.timer.unref();
    state.refresh = refresh;
  }
  const { id, uuid, parent, view } = tx;
  const targets = (state.targets ??= identityTargets(view.catalog));

  const ordinals = new Map(state.ordinals);
  const plan = await planner(view, id, 1, ordinals);
  if (plan === undefined) {
    return false;
  }

  const reads = new Set<string>();
  for (const read of plan.reads) {
    const target = targets.get(read.dynamodbTable);
    const identity =
      target === undefined
        ? undefined
        : changeIdentity(target, read.pk, read.values);
    if (identity !== undefined) {
      reads.add(identity.id);
    }
  }
  if (plan.entries.length === 0) {
    for (const read of reads) {
      state.reads.add(read);
    }
    return false;
  }

  const indexKeys = new Map(state.indexKeys);
  const entries = new Map<string, PlanEntry>();
  for (const planned of plan.entries) {
    let entry = planned;
    const target = targets.get(planned.dynamodbTable);
    const indexTxId = planned.pk.INDEX_TX_ID;
    if (
      target !== undefined &&
      (target.family === 'prefix' || target.family === 'sequence') &&
      indexTxId !== undefined
    ) {
      const identity = changeIdentity(target, planned.pk, planned.values);
      if (identity !== undefined) {
        const stored = indexKeys.get(identity.id);
        if (stored === undefined) {
          indexKeys.set(identity.id, indexTxId);
        } else {
          entry = {
            ...planned,
            pk: { ...planned.pk, INDEX_TX_ID: stored },
            item: { ...planned.item, INDEX_TX_ID: stored },
          };
        }
      }
    }
    entries.set(
      physicalId(entry.table, { ...entry.pk, TX_ID: { N: String(id) } }),
      entry
    );
  }

  const jsons = new Map<string, string>();
  const changes = new Map<string, Change>();
  for (const table of dirtiedTables(entries.values())) {
    state.dirtied.add(table);
  }
  for (const [key, entry] of entries) {
    jsons.set(
      key,
      changeJson(
        entry.kind,
        entry.tableDef,
        entry.dynamodbTable,
        entry.pk,
        entry.values
      )
    );
    changes.set(key, {
      txId: id,
      kind: 'row',
      deleted: entry.kind === 'delete',
      dynamodbTable: entry.dynamodbTable,
      pk: entry.pk,
      values: entry.values,
    });
  }

  let record = state.record;
  let overflow = state.overflow;
  let spilled = jsons;
  if (!overflow) {
    const trial: PayloadItem = {
      bytes: state.record.bytes,
      jsons: new Map(state.record.jsons),
    };
    for (const [key, json] of jsons) {
      addJson(trial, key, json);
    }
    if (trial.bytes + PAYLOAD_OVERHEAD_BYTES <= MAX_PAYLOAD_BYTES) {
      record = trial;
      spilled = new Map();
    } else {
      overflow = true;
    }
  }

  const touched = new Map<number, PayloadItem>();
  let open: OpenSpill | undefined =
    state.open === undefined
      ? undefined
      : {
          id: state.open.id,
          item: {
            bytes: state.open.item.bytes,
            jsons: new Map(state.open.item.jsons),
          },
        };
  let nextSpill = state.nextSpill;
  for (const [key, json] of spilled) {
    if (
      open !== undefined &&
      open.item.bytes + Buffer.byteLength(json) + 1 + PAYLOAD_OVERHEAD_BYTES >
        MAX_PAYLOAD_BYTES
    ) {
      open = undefined;
    }
    if (open === undefined) {
      open = { id: nextSpill, item: { bytes: 0, jsons: new Map() } };
      nextSpill += 1;
    }
    addJson(open.item, key, json);
    touched.set(open.id, open.item);
  }
  const spillBytes = new Map<number, Buffer>();
  for (const [spillId, item] of touched) {
    spillBytes.set(
      spillId,
      zstdCompressSync(
        Buffer.from(
          `{"overflow":false,"changes":[${[...item.jsons.values()].join(',')}]}`
        )
      )
    );
  }
  if (
    open !== undefined &&
    (spillBytes.get(open.id)?.length ?? 0) >= MIN_SPILL_BYTES
  ) {
    open = undefined;
  }

  const domain = ctx.session.transactionDomain;
  const recordKey = { tx_domain: { S: domain }, tx_id: { N: String(id) } };
  const recordValues = { ':u': { S: uuid }, ':p': { N: String(parent) } };
  const recordChanged = !(state.overflow && overflow);
  const recordZstd = recordChanged
    ? zstdCompressSync(
        Buffer.from(
          `{"overflow":${overflow},"changes":[${[...record.jsons.values()].join(',')}]}`
        )
      )
    : undefined;
  const stateCheck: TransactWriteEntry = {
    check: {
      table: MVCC_TABLES.state,
      key: { tx_domain: { S: domain } },
      condition: STATE_CONDITION,
      names: STATE_NAMES,
      values: { ':t': { N: String(id) } },
    },
  };
  const recordCheck: TransactWriteEntry = {
    check: {
      table: MVCC_TABLES.transaction,
      key: recordKey,
      condition: RECORD_CONDITION,
      names: RECORD_NAMES,
      values: recordValues,
    },
  };
  const recordStep: TransactWriteEntry =
    recordZstd === undefined
      ? recordCheck
      : {
          update: {
            table: MVCC_TABLES.transaction,
            key: recordKey,
            expression: 'SET payload_zstd = :z',
            condition: RECORD_CONDITION,
            names: RECORD_NAMES,
            values: { ...recordValues, ':z': { B: recordZstd } },
          },
        };

  const puts: { entry: TransactWriteEntry; size: number }[] = [];
  for (const [spillId, bytes] of spillBytes) {
    puts.push({
      entry: {
        put: {
          table: MVCC_TABLES.spill,
          item: {
            tx_id: { N: String(id) },
            spill_id: { N: String(spillId) },
            payload_zstd: { B: bytes },
          },
        },
      },
      size: bytes.length + ITEM_OVERHEAD_BYTES,
    });
  }
  for (const entry of entries.values()) {
    let size = ITEM_OVERHEAD_BYTES;
    for (const [name, value] of Object.entries(entry.item)) {
      size += Buffer.byteLength(name);
      if (value.S !== undefined) {
        size += Buffer.byteLength(value.S);
      } else if (value.B !== undefined) {
        size += value.B.length;
      } else if (value.N !== undefined) {
        size += value.N.length;
      } else {
        size += 1;
      }
    }
    puts.push({
      entry: { put: { table: entry.table, item: entry.item } },
      size,
    });
  }

  const requests: TransactWriteEntry[][] = [];
  let request: TransactWriteEntry[] = [recordStep, stateCheck];
  let count = 0;
  let bytes =
    recordZstd === undefined ? 0 : recordZstd.length + ITEM_OVERHEAD_BYTES;
  for (const put of puts) {
    if (count === MAX_REQUEST_ITEMS || bytes + put.size > MAX_REQUEST_BYTES) {
      requests.push(request);
      request = [recordCheck, stateCheck];
      count = 0;
      bytes = 0;
    }
    request.push(put.entry);
    count += 1;
    bytes += put.size;
  }
  requests.push(request);

  for (const [index, batch] of requests.entries()) {
    try {
      await sendWithRetry(ctx, batch);
    } catch (err) {
      if (isConditionFailed(err)) {
        state.fenced = true;
        state.done = true;
        stopRefresh(state);
        throw new SQLError({ code: 'ER_LOCK_DEADLOCK', cause: err });
      }
      if (ctx.signal.aborted) {
        state.done = true;
        stopRefresh(state);
        throw err;
      }
      if (index === 0) {
        throw err;
      }
      abandon(ctx, state);
      throw new SQLError({ code: 'ER_LOCK_DEADLOCK', cause: err });
    }
  }

  state.ordinals = ordinals;
  state.indexKeys = indexKeys;
  for (const read of reads) {
    state.reads.add(read);
  }
  for (const [key, change] of changes) {
    state.changes.set(key, change);
  }
  state.record = record;
  state.overflow = overflow;
  state.open = open;
  state.nextSpill = nextSpill;
  return true;
}

export async function lockRows(
  params: LockRowsParams
): Promise<LockRowsResult> {
  const { transaction, locks } = params;
  const acquired: RowKey[][] = locks.map(() => []);
  const skipped: RowKey[][] = locks.map(() => []);
  const state = transaction.getData<TxState>('mvcc');
  if (state === undefined || transaction.readOnly) {
    return { acquired, skipped };
  }
  const view = state.tx?.view ?? (await state.ready);
  const targets = (state.targets ??= identityTargets(view.catalog));
  locks.forEach((lock, index) => {
    const def = findTable(view.catalog, lock.database, lock.table);
    const encoders = def === undefined ? undefined : tableEncoders.get(def);
    const target =
      def === undefined ? undefined : targets.get(def.dynamodb_table);
    if (encoders === undefined || target === undefined) {
      throw new SQLError({ err: 'table_not_found', args: [lock.table] });
    }
    const { type } = encoders.primary.key;
    for (const key of lock.rowKeys) {
      const text = String(key);
      const attr = rowKeyAttr(type, text);
      const id = changeIdentity(
        target,
        { [target.partName]: attr },
        undefined
      )?.id;
      if (id !== undefined && !state.reads.has(id)) {
        state.reads.add(id);
        state.lockedReads.set(
          JSON.stringify([lock.database, lock.table, text]),
          id
        );
        acquired[index]?.push(key);
      }
    }
  });
  return { acquired, skipped };
}

export async function checkLinks(
  ctx: MvccContext,
  state: TxState,
  links: ChainLink[],
  ours: Set<string>,
  targets: Map<string, Target>
): Promise<void> {
  for (const link of links) {
    if (state.checked.has(link.tx_id)) {
      continue;
    }
    const rowNames = new ExpressionNames();
    const [row] = await ctx.dynamodb.queryFirst({
      table: MVCC_TABLES.transaction,
      keyCondition: `${rowNames.name('tx_domain')} = ${rowNames.str(ctx.session.transactionDomain)} AND ${rowNames.name('tx_id')} = ${rowNames.num(link.tx_id)}`,
      projection: rowNames.projection(['tx_id', 'payload_zstd']),
      names: rowNames.names,
      values: rowNames.values,
      consistent: true,
      limit: 1,
      signal: ctx.signal,
    });
    if (row === undefined) {
      throw new Error(
        `mvcc ${MVCC_TABLES.transaction} has no row for tx ${link.tx_id}`
      );
    }
    const decoded = decodePayload(
      link.tx_id,
      readAttr(row, MVCC_TABLES.transaction, 'payload_zstd', 'B')
    );
    const theirs = decoded.changes;
    if (decoded.overflow) {
      const spillNames = new ExpressionNames();
      for await (const page of ctx.dynamodb.queryIter({
        table: MVCC_TABLES.spill,
        keyCondition: `${spillNames.name('tx_id')} = ${spillNames.num(link.tx_id)}`,
        names: spillNames.names,
        values: spillNames.values,
        consistent: true,
        limit: PAGE_SIZE,
        signal: ctx.signal,
      })) {
        for (const item of page) {
          const bytes = readAttr(item, MVCC_TABLES.spill, 'payload_zstd', 'B');
          theirs.push(...decodePayload(link.tx_id, bytes).changes);
        }
      }
    }
    const conflict = theirs.some(
      (change) =>
        change.kind !== 'row' ||
        identityIds(targets, change).some((identity) => ours.has(identity))
    );
    if (conflict) {
      throw new SQLError('ER_LOCK_DEADLOCK');
    }
    state.checked.add(link.tx_id);
  }
}

export function rowKeyAttr(
  type: 'B' | 'N' | 'S',
  text: string
): AttributeValue {
  if (type === 'B') {
    return { B: Buffer.from(text, 'latin1') };
  }
  return type === 'S' ? { S: text } : { N: text };
}

export function unlockRows(params: UnlockRowsParams): void {
  const state = params.transaction.getData<TxState>('mvcc');
  if (state === undefined) {
    return;
  }
  for (const lock of params.locks) {
    for (const key of lock.rowKeys) {
      const name = JSON.stringify([lock.database, lock.table, String(key)]);
      const id = state.lockedReads.get(name);
      if (id !== undefined) {
        state.lockedReads.delete(name);
        state.reads.delete(id);
      }
    }
  }
}

export async function rollbackTransaction(
  ctx: MvccContext,
  transaction: Transaction
): Promise<void> {
  const state = transaction.getData<TxState>('mvcc');
  if (state === undefined || state.done) {
    return;
  }
  abandon(ctx, state);
}

export async function commitTransaction(
  ctx: MvccContext,
  transaction: Transaction
): Promise<void> {
  const state = transaction.getData<TxState>('mvcc');
  if (state === undefined) {
    return;
  }
  const tx = state.tx;
  if (tx === undefined) {
    state.done = true;
    endLease(state.lease);
    return;
  }
  if (state.done || state.fenced) {
    state.done = true;
    stopRefresh(state);
    throw new SQLError('ER_LOCK_DEADLOCK');
  }
  const { id, parent, view } = tx;
  const detached: MvccContext = { ...ctx, signal: NEVER_ABORT };
  const targets = (state.targets ??= identityTargets(view.catalog));
  const ours = new Set([
    ...state.reads,
    ...[...state.changes.values()].flatMap((change) =>
      identityIds(targets, change)
    ),
  ]);
  try {
    let conflicts = 0;
    for (let attempt = 0; ; attempt++) {
      ctx.signal.throwIfAborted();
      const latest = await readSnapshot(ctx, true);
      if (latest === undefined) {
        throw new Error(`mvcc ${MVCC_TABLES.state} has no row`);
      }
      if ((await walkTxChain(ctx, latest, id, view.floor)) !== undefined) {
        await finishCommit(ctx, state, id, latest);
        return;
      }

      if (latest.schemaId !== view.schemaId) {
        throw new SQLError('ER_LOCK_DEADLOCK');
      }
      const links = await walkTxChain(ctx, latest, parent, view.floor);
      if (links === undefined) {
        throw new SQLError('ER_LOCK_DEADLOCK');
      }
      await checkLinks(ctx, state, links, ours, targets);
      if (attempt >= MAX_COMMIT_ATTEMPTS) {
        throw new SQLError({
          code: 'ER_LOCK_DEADLOCK',
          cause: new Error('mvcc transaction commit kept conflicting'),
        });
      }

      const lease = state.lease;
      if (lease !== undefined && !leaseLive(lease)) {
        throw new SQLError('ER_LOCK_DEADLOCK');
      }
      const highest = Math.max(latest.highest, id);
      const published = {
        ...latest,
        head: id,
        highest,
        dirty: dirtyAfter(latest.dirty, state.dirtied, id),
      };
      const link = {
        tx_id: id,
        parent_tx_id: latest.head,
        schema_id: latest.schemaId,
      };
      const domain = ctx.session.transactionDomain;
      const txNames = new ExpressionNames();
      const stateNames = new ExpressionNames();
      const stateSet = [
        `${stateNames.name('head_tx_id')} = ${stateNames.num(id)}`,
        `${stateNames.name('parent_tx_id')} = ${stateNames.num(latest.head)}`,
        `${stateNames.name('highest_committed_tx_id')} = ${stateNames.num(highest)}`,
        ...dirtySetClauses(stateNames, latest.dirty, state.dirtied, id),
      ];
      const entries: TransactWriteEntry[] = [
        {
          update: {
            table: MVCC_TABLES.transaction,
            key: { tx_domain: { S: domain }, tx_id: { N: String(id) } },
            expression: `SET ${txNames.name('parent_tx_id')} = ${txNames.num(latest.head)}`,
            condition: `${txNames.name('tx_uuid')} = ${txNames.str(tx.uuid)} AND attribute_not_exists(${txNames.name('invalidated')})`,
            names: txNames.names,
            values: txNames.values,
          },
        },
        {
          update: {
            table: MVCC_TABLES.state,
            key: { tx_domain: { S: domain } },
            expression: `SET ${stateSet.join(', ')}`,
            condition: `${stateNames.name('head_tx_id')} = ${stateNames.num(latest.head)} AND ${stateNames.name('compacted_below_tx_id')} = ${stateNames.num(latest.floor)} AND ${stateNames.name('compacted_below_tx_id')} <= ${stateNames.num(id)}`,
            names: stateNames.names,
            values: stateNames.values,
          },
        },
        ...(lease === undefined ? [] : [leaseCheck(domain, lease.key)]),
      ];
      try {
        await ctx.dynamodb.transactWriteItems(entries, ctx.signal);
      } catch (err) {
        if (cancellationCodes(err)[2] === 'ConditionalCheckFailed') {
          throw new SQLError({ code: 'ER_LOCK_DEADLOCK', cause: err });
        }
        if (isConditionFailed(err)) {
          continue;
        }
        if (cancellationCodes(err).includes('TransactionConflict')) {
          await sleepMs(backoffDelayMs(conflicts), undefined, {
            signal: ctx.signal,
          });
          conflicts += 1;
          continue;
        }
        if (err instanceof Error && THROTTLE_ERRORS.has(err.name)) {
          throw err;
        }
        const status = httpStatus(err);
        const known =
          cancellationCodes(err).length > 0 ||
          (status !== undefined && status < 500);
        if (ctx.signal.aborted || !known) {
          const settled = await readSnapshot(detached, true);
          if (
            settled !== undefined &&
            (await walkTxChain(detached, settled, id, view.floor)) !== undefined
          ) {
            await finishCommit(detached, state, id, published, link);
            return;
          }
          state.done = true;
          stopRefresh(state);
          throw new UnresolvedCommitError(UNRESOLVED_MESSAGE, { cause: err });
        }
        throw new SQLError({ code: 'ER_LOCK_DEADLOCK', cause: err });
      }
      await finishCommit(ctx, state, id, published, link);
      return;
    }
  } catch (err) {
    if (err instanceof UnresolvedCommitError) {
      throw err;
    }
    if (ctx.signal.aborted) {
      state.done = true;
      stopRefresh(state);
      throw err;
    }
    abandon(ctx, state);
    throw err;
  }
}

async function sendWithRetry(
  ctx: MvccContext,
  batch: TransactWriteEntry[]
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    ctx.signal.throwIfAborted();
    try {
      await ctx.dynamodb.transactWriteItems(batch, ctx.signal);
      return;
    } catch (err) {
      await backoffTransient(ctx, err, attempt);
    }
  }
}

async function backoffTransient(
  ctx: MvccContext,
  err: unknown,
  attempt: number
): Promise<void> {
  const status = httpStatus(err);
  const transient =
    cancellationCodes(err).includes('TransactionConflict') ||
    (status === undefined
      ? !(err instanceof TypeError || err instanceof RangeError)
      : status >= 500);
  if (
    ctx.signal.aborted ||
    isConditionFailed(err) ||
    !transient ||
    attempt + 1 >= RETRY_MAX_ATTEMPTS
  ) {
    throw err;
  }
  await sleepMs(backoffDelayMs(attempt), undefined, { signal: ctx.signal });
}

export async function finishCommit(
  ctx: MvccContext,
  state: TxState,
  txId: number,
  snapshot: Snapshot,
  link?: { tx_id: number; parent_tx_id: number; schema_id: number }
): Promise<void> {
  state.done = true;
  stopRefresh(state);
  await observe(ctx, snapshot, link).catch(() => undefined);
  rememberTxGuess(ctx, txId);
}

function abandon(ctx: MvccContext, state: TxState): void {
  state.done = true;
  stopRefresh(state);
  const tx = state.tx;
  if (tx === undefined) {
    return;
  }
  void invalidate({ ...ctx, signal: NEVER_ABORT }, tx).catch((err: unknown) => {
    logger.error('mvcc transaction invalidate failed:', tx.id, err);
  });
}

function stopRefresh(state: TxState): void {
  endLease(state.lease);
  const refresh = state.refresh;
  if (refresh === undefined) {
    return;
  }
  state.refresh = undefined;
  clearInterval(refresh.timer);
  refresh.controller.abort();
}

async function invalidate(ctx: MvccContext, tx: TxInfo): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const names = new ExpressionNames();
      await ctx.dynamodb.transactWriteItems(
        [
          {
            update: {
              table: MVCC_TABLES.transaction,
              key: {
                tx_domain: { S: ctx.session.transactionDomain },
                tx_id: { N: String(tx.id) },
              },
              expression: `SET ${names.name('invalidated')} = ${names.value({ BOOL: true })}`,
              condition: `${names.name('tx_uuid')} = ${names.str(tx.uuid)} AND attribute_not_exists(${names.name('invalidated')})`,
              names: names.names,
              values: names.values,
            },
          },
        ],
        ctx.signal
      );
      return;
    } catch (err) {
      if (isConditionFailed(err)) {
        return;
      }
      await backoffTransient(ctx, err, attempt);
    }
  }
}

export function identityIds(
  targets: Map<string, Target>,
  change: Change
): string[] {
  const target =
    change.kind === 'row' ? targets.get(change.dynamodbTable) : undefined;
  const identity =
    target === undefined
      ? undefined
      : changeIdentity(target, change.pk, change.values);
  return identity === undefined ? [] : [identity.id];
}

function addJson(item: PayloadItem, key: string, json: string): void {
  const previous = item.jsons.get(key);
  if (previous !== undefined) {
    item.bytes -= Buffer.byteLength(previous) + 1;
  }
  item.jsons.set(key, json);
  item.bytes += Buffer.byteLength(json) + 1;
}

export function httpStatus(err: unknown): number | undefined {
  const metadata =
    err instanceof Object && '$metadata' in err ? err.$metadata : undefined;
  const status =
    metadata instanceof Object && 'httpStatusCode' in metadata
      ? metadata.httpStatusCode
      : undefined;
  return typeof status === 'number' ? status : undefined;
}
