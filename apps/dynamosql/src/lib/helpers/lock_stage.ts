import { SQLError } from '@/error';
import type { Session } from '@/session';

import { ROW_KEY } from '../engine';

import { getSourceName, isBaseFrom } from './ast_helper';
import { makeEngineGroups } from './engine_groups';
import { parseLockingRead } from './locking_read';
import { limitBounds, makeLimit } from './row_pipeline';

import type { Engine, RowKey } from '../engine';
import type {
  DynamoDBClient,
  SourceRow,
  SourceRowResult,
} from '../handler_types';
import type { IterQueryResults } from '../select_handler';
import type { Transaction } from '../transaction_manager';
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

export async function lockedQuery(params: {
  ast: SelectModifyAST;
  lockSpecs: Map<From, LockSpec> | undefined;
  session: Session;
  dynamodb: DynamoDBClient;
  signal: AbortSignal;
  transaction: Transaction | null;
  rowKeyFroms: Set<From> | undefined;
  build: (
    rowKeyFroms: Set<From> | undefined,
    stage: LockStage | undefined
  ) => Promise<IterQueryResults>;
}): Promise<IterQueryResults> {
  const { ast, session, dynamodb, signal, transaction, build } = params;
  let specs = params.lockSpecs;
  if (!specs && ast.type === 'select' && Array.isArray(ast.from)) {
    const clauses = parseLockingRead(ast.locking_read);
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
  if (targets.length === 0) {
    return build(params.rowKeyFroms, undefined);
  }
  if (!transaction) {
    throw new Error('locking read requires a transaction');
  }
  const owner = transaction;
  const rowKeyFroms = new Set([
    ...(params.rowKeyFroms ?? []),
    ...targets.map((target) => target.from),
  ]);
  const deadline = Date.now() + session.innodbLockWaitTimeout * 1000;
  const taken = new Map<LockTarget, Set<RowKey>>(
    targets.map((target) => [target, new Set()])
  );
  const run = { used: new Map<LockTarget, Set<RowKey>>(), waited: false };

  function remainingSeconds(): number {
    const remaining = (deadline - Date.now()) / 1000;
    if (remaining <= 0) {
      throw new SQLError('ER_LOCK_WAIT_TIMEOUT');
    }
    return remaining;
  }
  function unlock(target: LockTarget, keys: RowKey[]): void {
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
      taken.get(target)?.delete(key);
    }
  }
  function releaseAll(): void {
    for (const [target, keys] of taken) {
      unlock(target, [...keys]);
    }
  }
  function used(target: LockTarget): Set<RowKey> {
    let keys = run.used.get(target);
    if (!keys) {
      keys = new Set();
      run.used.set(target, keys);
    }
    return keys;
  }

  async function* collect(
    iter: AsyncIterable<SourceRow[]>
  ): AsyncIterable<SourceRow[]> {
    for await (const batch of iter) {
      for (const row of batch) {
        for (const target of targets) {
          const key = row.source.get(target.from)?.[ROW_KEY];
          if (key !== undefined) {
            used(target).add(key);
          }
        }
      }
      yield batch;
    }
  }
  async function lockCollected(): Promise<boolean> {
    let changed = false;
    for (const group of groups) {
      const groupTargets = targets.filter(
        (target) => target.engine === group.engine && run.used.has(target)
      );
      if (groupTargets.length === 0) {
        continue;
      }
      const result = await group.engine.lockRows?.({
        session,
        transaction: owner,
        locks: groupTargets.map((target) => ({
          database: target.database,
          table: target.table,
          rowKeys: [...used(target)],
          mode: target.spec.mode,
        })),
        wait: 'wait',
        timeoutSeconds: remainingSeconds(),
        signal,
      });
      groupTargets.forEach((target, index) => {
        for (const key of result?.acquired[index] ?? []) {
          taken.get(target)?.add(key);
          changed = true;
        }
      });
      if (result?.waited) {
        changed = true;
      }
    }
    return changed;
  }

  async function lockChunk(
    rows: SourceRow[]
  ): Promise<{ row: SourceRow; fresh: [LockTarget, RowKey][] }[]> {
    const kept = rows.map((row) => ({
      row,
      skipped: false,
      fresh: [] as [LockTarget, RowKey][],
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
      for (const { entry, key } of pending) {
        if (skipped.has(key)) {
          entry.skipped = true;
        } else {
          used(target).add(key);
          if (acquired.has(key)) {
            taken.get(target)?.add(key);
            entry.fresh.push([target, key]);
          }
        }
      }
      if (result?.waited) {
        run.waited = true;
        return [];
      }
    }
    for (const entry of kept) {
      if (entry.skipped) {
        for (const [target, key] of entry.fresh) {
          unlock(target, [key]);
        }
      }
    }
    return kept.filter((entry) => !entry.skipped);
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
        const locked = await lockChunk(chunk);
        if (run.waited) {
          return;
        }
        const dropped = locked.splice(0, skip);
        skip -= dropped.length;
        for (const entry of dropped) {
          for (const [target, key] of entry.fresh) {
            used(target).delete(key);
            unlock(target, [key]);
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

  const streaming = targets.some((target) => target.spec.wait !== 'wait');
  const stage: LockStage = streaming
    ? {
        beforeGroup: (iter) => lockStream(iter, null),
        atLimit: (iter, limit) => lockStream(iter, limit),
      }
    : {
        beforeGroup: collect,
        atLimit: (iter, limit) =>
          collect(limit ? makeLimit(iter, limit) : iter),
      };

  const first = await build(rowKeyFroms, stage);
  if (!targets.some((target) => target.spec.wait === 'wait')) {
    return {
      ...first,
      resultIter: (async function* () {
        try {
          yield* first.resultIter;
        } catch (err) {
          releaseAll();
          throw err;
        }
      })(),
    };
  }
  return {
    ...first,
    resultIter: (async function* () {
      try {
        let current = first;
        for (;;) {
          const batches: SourceRowResult[][] = [];
          for await (const batch of current.resultIter) {
            batches.push(batch);
          }
          // A row read before its lock was granted may be stale, so any new lock re-runs.
          const rerun = streaming ? run.waited : await lockCollected();
          if (!rerun) {
            for (const [target, keys] of taken) {
              const final = run.used.get(target);
              unlock(
                target,
                [...keys].filter((key) => !final?.has(key))
              );
            }
            yield* batches;
            return;
          }
          remainingSeconds();
          run.waited = false;
          run.used = new Map();
          signal.throwIfAborted();
          current = await build(rowKeyFroms, stage);
        }
      } catch (err) {
        releaseAll();
        throw err;
      }
    })(),
  };
}
