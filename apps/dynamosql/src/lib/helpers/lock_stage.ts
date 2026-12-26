import { SQLError } from '@/error';
import type { Session } from '@/session';

import { ROW_KEY } from '../engine';

import { getSourceName, isBaseFrom } from './ast_helper';
import { beginWriteTables, makeEngineGroups } from './engine_groups';
import { parseLockingRead } from './locking_read';
import { limitBounds, makeLimit } from './row_pipeline';

import type { Engine, RowKey, RowTrackResult } from '../engine';
import type {
  DynamoDBClient,
  SourceRow,
  SourceRowResult,
} from '../handler_types';
import type { IterQueryResults } from '../select_handler';
import type { Transaction } from '../transaction_manager';
import type { LockClause } from './locking_read';
import type { SelectModifyAST } from './select_modify';
import type { From, Limit } from 'node-sql-parser/build/mysql';

export interface LockSpec {
  mode: 'X' | 'S';
  wait: 'wait' | 'nowait' | 'skip';
}
export interface LockStage {
  beforeGroup(iter: AsyncIterable<SourceRow[]>): AsyncIterable<SourceRow[]>;
  atLimit(
    iter: AsyncIterable<SourceRow[]>,
    limit: Limit | null
  ): AsyncIterable<SourceRow[]>;
}
interface LockTarget {
  from: From;
  engine: Engine;
  database: string;
  table: string;
  spec: LockSpec;
}
interface LockEntry {
  target: LockTarget;
  mode: 'X' | 'S';
  keys: Set<RowKey>;
}
export interface LockLedger {
  deadline: number;
  taken: Map<string, LockEntry>;
  used: Map<string, LockEntry>;
  finishers: (() => RowTrackResult[])[];
}

function entryIn(
  map: Map<string, LockEntry>,
  target: LockTarget,
  mode: 'X' | 'S'
): LockEntry {
  const name = `${target.database}.${target.table}`;
  let entry = map.get(name);
  if (!entry) {
    entry = { target, mode, keys: new Set() };
    map.set(name, entry);
  } else if (mode === 'X') {
    entry.mode = 'X';
  }
  return entry;
}

export async function lockedQuery(params: {
  ast: SelectModifyAST;
  lockSpecs: Map<From, LockSpec> | undefined;
  session: Session;
  dynamodb: DynamoDBClient | null;
  signal: AbortSignal;
  transaction: Transaction | null;
  rowKeyFroms: Set<From> | undefined;
  lockSubqueries?: boolean;
  lockLedger?: LockLedger;
  build: (
    rowKeyFroms: Set<From> | undefined,
    stage: LockStage | undefined,
    lockLedger: LockLedger | undefined
  ) => Promise<IterQueryResults>;
}): Promise<IterQueryResults> {
  const { ast, session, dynamodb, signal, transaction, build } = params;
  const nested = params.lockLedger !== undefined;
  const ledger: LockLedger = params.lockLedger ?? {
    deadline: Date.now() + session.innodbLockWaitTimeout * 1000,
    taken: new Map(),
    used: new Map(),
    finishers: [],
  };
  const subqueryLedger = params.lockSubqueries || nested ? ledger : undefined;

  let specs = params.lockSpecs;
  if (!specs && ast.type === 'select' && Array.isArray(ast.from)) {
    const parsed = parseLockingRead(ast.locking_read);
    const clauses: LockClause[] =
      nested && parsed.length === 0
        ? [{ mode: 'share', wait: 'wait' }]
        : parsed;
    const named = new Set(clauses.flatMap((clause) => clause.of ?? []));
    specs = new Map();
    for (const item of ast.from.filter(isBaseFrom)) {
      const name = getSourceName(item);
      for (const clause of clauses) {
        if (clause.of ? clause.of.includes(name) : !named.has(name)) {
          specs.set(item, {
            mode: clause.mode === 'update' ? 'X' : 'S',
            wait: clause.wait,
          });
        }
      }
    }
  }
  const entries = [...(specs ?? [])].flatMap(([from, spec]) =>
    isBaseFrom(from)
      ? [
          {
            from,
            spec,
            database: from.db ?? session.getCurrentDatabase() ?? '',
            table: from.table,
          },
        ]
      : []
  );
  const groups = await makeEngineGroups({ dynamodb, session, signal }, entries);
  const targets: LockTarget[] = groups.flatMap((group) =>
    group.engine.lockRows
      ? group.list.map((item) => ({ ...item, engine: group.engine }))
      : []
  );
  if (targets.length === 0 && !nested && !params.lockSubqueries) {
    return build(params.rowKeyFroms, undefined, undefined);
  }
  if (!transaction) {
    throw new Error('locking read requires a transaction');
  }
  const owner = transaction;
  const rowKeyFroms = new Set([
    ...(params.rowKeyFroms ?? []),
    ...targets.map((target) => target.from),
  ]);
  await beginWriteTables(
    { dynamodb, session, transaction: owner, signal },
    targets
  );

  function remainingSeconds(): number {
    const remaining = (ledger.deadline - Date.now()) / 1000;
    if (remaining <= 0) {
      throw new SQLError('ER_LOCK_WAIT_TIMEOUT');
    }
    return remaining;
  }
  function unlock(entry: LockEntry, keys: RowKey[]): void {
    const { target } = entry;
    if (keys.length > 0) {
      target.engine.unlockRows?.({
        session,
        transaction: owner,
        locks: [
          { database: target.database, table: target.table, rowKeys: keys },
        ],
      });
    }
    for (const key of keys) {
      entry.keys.delete(key);
    }
  }
  function releaseAll(): void {
    for (const entry of ledger.taken.values()) {
      unlock(entry, [...entry.keys]);
    }
  }
  function startTracks(): void {
    const byEngine = new Map<Engine, { database: string; table: string }[]>();
    for (const target of targets) {
      const list = byEngine.get(target.engine) ?? [];
      list.push({ database: target.database, table: target.table });
      byEngine.set(target.engine, list);
    }
    for (const [engine, tables] of byEngine) {
      ledger.finishers.push(engine.startRowTrack({ session, tables }));
    }
  }
  function finishTracks(): RowTrackResult[] {
    return ledger.finishers.splice(0).flatMap((finish) => finish());
  }

  async function* collect(
    iter: AsyncIterable<SourceRow[]>
  ): AsyncIterable<SourceRow[]> {
    for await (const batch of iter) {
      for (const row of batch) {
        for (const target of targets) {
          const key = row.source.get(target.from)?.[ROW_KEY];
          if (key !== undefined) {
            entryIn(ledger.used, target, target.spec.mode).keys.add(key);
          }
        }
      }
      yield batch;
    }
  }
  async function lockCollected(): Promise<void> {
    const byEngine = new Map<Engine, LockEntry[]>();
    for (const entry of ledger.used.values()) {
      if (entry.keys.size > 0) {
        const list = byEngine.get(entry.target.engine) ?? [];
        list.push(entry);
        byEngine.set(entry.target.engine, list);
      }
    }
    for (const [engine, list] of byEngine) {
      const result = await engine.lockRows?.({
        session,
        transaction: owner,
        locks: list.map((entry) => ({
          database: entry.target.database,
          table: entry.target.table,
          rowKeys: [...entry.keys],
          mode: entry.mode,
        })),
        wait: 'wait',
        timeoutSeconds: remainingSeconds(),
        signal,
      });
      list.forEach((entry, index) => {
        for (const key of result?.acquired[index] ?? []) {
          entryIn(ledger.taken, entry.target, entry.mode).keys.add(key);
        }
      });
    }
  }

  async function* lockStream(
    iter: AsyncIterable<SourceRow[]>,
    limit: Limit | null
  ): AsyncIterable<SourceRow[]> {
    const bounds = limit ? limitBounds(limit) : undefined;
    let skip = bounds?.skip ?? 0;
    let send = bounds?.send;
    for await (const batch of iter) {
      let offset = 0;
      while (offset < batch.length && send !== 0) {
        const size = send === undefined ? batch.length : skip + send;
        const chunk = batch.slice(offset, offset + size);
        offset += chunk.length;
        const kept = chunk.map((row) => ({
          row,
          skipped: false,
          fresh: [] as [LockEntry, RowKey][],
        }));
        for (const target of targets) {
          const pending = kept.flatMap((entry) => {
            const key = entry.row.source.get(target.from)?.[ROW_KEY];
            return !entry.skipped && key !== undefined ? [{ entry, key }] : [];
          });
          if (pending.length === 0) {
            continue;
          }
          const result = await target.engine.lockRows?.({
            session,
            transaction: owner,
            locks: [
              {
                database: target.database,
                table: target.table,
                rowKeys: pending.map(({ key }) => key),
                mode: target.spec.mode,
              },
            ],
            wait: target.spec.wait,
            timeoutSeconds: remainingSeconds(),
            signal,
          });
          const acquired = new Set(result?.acquired[0]);
          const skipped = new Set(result?.skipped[0]);
          const used = entryIn(ledger.used, target, target.spec.mode);
          const taken = entryIn(ledger.taken, target, target.spec.mode);
          for (const { entry, key } of pending) {
            if (skipped.has(key)) {
              entry.skipped = true;
            } else {
              used.keys.add(key);
              if (acquired.has(key)) {
                taken.keys.add(key);
                entry.fresh.push([taken, key]);
              }
            }
          }
        }
        for (const entry of kept) {
          if (entry.skipped) {
            for (const [lock, key] of entry.fresh) {
              unlock(lock, [key]);
            }
          }
        }
        const locked = kept.filter((entry) => !entry.skipped);
        const dropped = locked.splice(0, skip);
        skip -= dropped.length;
        for (const entry of dropped) {
          for (const [lock, key] of entry.fresh) {
            entryIn(ledger.used, lock.target, lock.mode).keys.delete(key);
            unlock(lock, [key]);
          }
        }
        const sent = send === undefined ? locked : locked.splice(0, send);
        if (send !== undefined) {
          send -= sent.length;
        }
        if (sent.length > 0) {
          yield sent.map((entry) => entry.row);
        }
      }
      if (send === 0) {
        return;
      }
    }
  }

  const streamStage: LockStage = {
    beforeGroup: (iter) => lockStream(iter, null),
    atLimit: (iter, limit) => lockStream(iter, limit),
  };
  const waitStage: LockStage = {
    beforeGroup: collect,
    atLimit: (iter, limit) => collect(limit ? makeLimit(iter, limit) : iter),
  };

  if (nested) {
    startTracks();
    const inner = await build(rowKeyFroms, waitStage, ledger);
    return {
      ...inner,
      resultIter: (async function* () {
        const batches: SourceRowResult[][] = [];
        for await (const batch of inner.resultIter) {
          batches.push(batch);
        }
        await lockCollected();
        yield* batches;
      })(),
    };
  }

  const streaming = targets.some((target) => target.spec.wait !== 'wait');
  if (!params.lockSubqueries && !targets.some((t) => t.spec.wait === 'wait')) {
    let first: IterQueryResults;
    try {
      first = await build(rowKeyFroms, streamStage, subqueryLedger);
    } catch (err) {
      finishTracks();
      throw err;
    }
    return {
      ...first,
      resultIter: (async function* () {
        try {
          yield* first.resultIter;
        } catch (err) {
          releaseAll();
          throw err;
        } finally {
          finishTracks();
        }
      })(),
    };
  }

  const stage = streaming ? streamStage : waitStage;
  let first: IterQueryResults;
  try {
    if (!streaming) {
      startTracks();
    }
    first = await build(rowKeyFroms, stage, subqueryLedger);
  } catch (err) {
    releaseAll();
    finishTracks();
    throw err;
  }
  return {
    ...first,
    resultIter: (async function* () {
      let current = first;
      try {
        for (;;) {
          const batches: SourceRowResult[][] = [];
          for await (const batch of current.resultIter) {
            batches.push(batch);
          }
          if (!streaming) {
            await lockCollected();
          }
          const changed = finishTracks().some(
            ({ database, table, rowKeys }) => {
              const used = ledger.used.get(`${database}.${table}`);
              return rowKeys.some((key) => used?.keys.has(key));
            }
          );
          if (streaming || !changed) {
            for (const entry of ledger.taken.values()) {
              const final = ledger.used.get(
                `${entry.target.database}.${entry.target.table}`
              );
              unlock(
                entry,
                [...entry.keys].filter((key) => !final?.keys.has(key))
              );
            }
            yield* batches;
            return;
          }
          remainingSeconds();
          ledger.used = new Map();
          signal.throwIfAborted();
          startTracks();
          current = await build(rowKeyFroms, stage, subqueryLedger);
        }
      } catch (err) {
        releaseAll();
        throw err;
      } finally {
        finishTracks();
      }
    })(),
  };
}
