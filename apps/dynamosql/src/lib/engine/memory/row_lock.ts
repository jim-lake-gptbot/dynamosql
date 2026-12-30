import { SQLError } from '@/error';
import { waitInQueue } from '@/lib/lock_wait';
import type { Transaction } from '@/lib/transaction_manager';

import * as Storage from './storage';

import type {
  LockRowsParams,
  LockRowsResult,
  RowKey,
  UnlockRowsParams,
} from '../index';
import type { TableData } from './storage';

type LockMode = 'S' | 'X';

interface Holder {
  owner: Transaction;
  mode: LockMode;
}
interface Waiter {
  owner: Transaction;
  mode: LockMode;
  state: LockState;
  takes: boolean;
  grant: () => void;
}
interface LockState {
  table: TableData;
  key: RowKey;
  holders: Holder[];
  queue: Waiter[];
}
interface Request {
  list: number;
  table: TableData;
  key: RowKey;
  mode: LockMode;
}

const g_tables = new WeakMap<TableData, Map<RowKey, LockState>>();
const g_waiting = new Map<Transaction, Waiter>();
const g_owned = new WeakMap<Transaction, Set<LockState>>();

function statesOf(table: TableData): Map<RowKey, LockState> {
  let states = g_tables.get(table);
  if (!states) {
    states = new Map();
    g_tables.set(table, states);
  }
  return states;
}

function blockersOf(
  state: LockState,
  owner: Transaction,
  mode: LockMode,
  ahead: Waiter[]
): Transaction[] {
  return [...state.holders, ...ahead]
    .filter((h) => h.owner !== owner && (h.mode === 'X' || mode === 'X'))
    .map((h) => h.owner);
}

function covers(
  state: LockState | undefined,
  owner: Transaction,
  mode: LockMode
): boolean {
  const held = state?.holders.find((h) => h.owner === owner);
  return held !== undefined && (mode === 'S' || held.mode === 'X');
}

function dropIfIdle(state: LockState): void {
  if (state.holders.length === 0 && state.queue.length === 0) {
    g_tables.get(state.table)?.delete(state.key);
  }
}

function grantInto(
  state: LockState,
  owner: Transaction,
  mode: LockMode
): boolean {
  const held = state.holders.find((h) => h.owner === owner);
  if (held) {
    if (mode === 'X') {
      held.mode = 'X';
    }
    return false;
  }
  state.holders.push({ owner, mode });
  let owned = g_owned.get(owner);
  if (!owned) {
    owned = new Set();
    g_owned.set(owner, owned);
    owner.onEnd(() => {
      for (const ownedState of g_owned.get(owner) ?? []) {
        ownedState.holders = ownedState.holders.filter(
          (h) => h.owner !== owner
        );
        processQueue(ownedState);
      }
      g_owned.delete(owner);
    });
  }
  owned.add(state);
  return true;
}

function processQueue(state: LockState): void {
  for (const waiter of [...state.queue]) {
    const index = state.queue.indexOf(waiter);
    if (
      blockersOf(state, waiter.owner, waiter.mode, state.queue.slice(0, index))
        .length === 0
    ) {
      state.queue.splice(index, 1);
      g_waiting.delete(waiter.owner);
      if (waiter.takes) {
        grantInto(state, waiter.owner, waiter.mode);
      }
      waiter.grant();
    }
  }
  dropIfIdle(state);
}

function release(owner: Transaction, state: LockState): void {
  const before = state.holders.length;
  state.holders = state.holders.filter((h) => h.owner !== owner);
  if (state.holders.length !== before) {
    g_owned.get(owner)?.delete(state);
    processQueue(state);
  }
}

function grant(owner: Transaction, request: Request): boolean {
  const states = statesOf(request.table);
  let state = states.get(request.key);
  if (!state) {
    state = { table: request.table, key: request.key, holders: [], queue: [] };
    states.set(request.key, state);
  }
  return grantInto(state, owner, request.mode);
}

export function tryExclusiveRowLock(params: LockRowsParams): boolean {
  const { session, transaction: owner, locks, wait } = params;
  const lock = wait === 'wait' && locks.length === 1 ? locks[0] : undefined;
  if (lock === undefined || lock.mode !== 'X') {
    return false;
  }
  const key = lock.rowKeys.length === 1 ? lock.rowKeys[0] : undefined;
  if (key === undefined) {
    return false;
  }
  if (owner._ended) {
    throw new Error('lock requested on an ended transaction');
  }
  const table = Storage.getTable(lock.database, lock.table, session);
  if (!table) {
    return false;
  }
  const state = g_tables.get(table)?.get(key);
  if (state && !covers(state, owner, 'X')) {
    return false;
  }
  grant(owner, { list: 0, table, key, mode: 'X' });
  return true;
}

export async function lockRows(
  params: LockRowsParams
): Promise<LockRowsResult> {
  const { session, transaction: owner, locks, wait, signal } = params;
  if (owner._ended) {
    throw new Error('lock requested on an ended transaction');
  }
  const requests: Request[] = locks.flatMap((lock, list) => {
    const table = Storage.getTable(lock.database, lock.table, session);
    if (!table) {
      throw new SQLError({ err: 'table_not_found', args: [lock.table] });
    }
    return lock.rowKeys.map((key) => ({ list, table, key, mode: lock.mode }));
  });
  const acquired: RowKey[][] = locks.map(() => []);
  const skipped: RowKey[][] = locks.map(() => []);
  if (wait !== 'wait') {
    const taken: Request[] = [];
    for (const request of requests) {
      const state = statesOf(request.table).get(request.key);
      if (covers(state, owner, request.mode)) {
        continue;
      }
      if (
        !state ||
        blockersOf(state, owner, request.mode, state.queue).length === 0
      ) {
        if (grant(owner, request)) {
          acquired[request.list]?.push(request.key);
          taken.push(request);
        }
      } else if (wait === 'skip') {
        skipped[request.list]?.push(request.key);
      } else {
        unlockRequests(owner, taken);
        throw new SQLError('ER_LOCK_NOWAIT');
      }
    }
    return { acquired, skipped };
  }
  const deadline = Date.now() + params.timeoutSeconds * 1000;
  for (;;) {
    let blocked:
      { state: LockState; mode: LockMode; blockers: Transaction[] } | undefined;
    for (const request of requests) {
      const state = statesOf(request.table).get(request.key);
      if (state && !covers(state, owner, request.mode)) {
        const blockers = blockersOf(state, owner, request.mode, state.queue);
        if (blockers.length > 0) {
          blocked = { state, mode: request.mode, blockers };
          break;
        }
      }
    }
    if (!blocked) {
      break;
    }
    const seen = new Set<Transaction>();
    const stack = [...blocked.blockers];
    for (let next = stack.pop(); next; next = stack.pop()) {
      if (next === owner) {
        owner.requireRollback();
        throw new SQLError('ER_LOCK_DEADLOCK');
      }
      const waiter = g_waiting.get(next);
      if (waiter && !seen.has(next)) {
        seen.add(next);
        const ahead = waiter.state.queue.slice(
          0,
          waiter.state.queue.indexOf(waiter)
        );
        stack.push(
          ...blockersOf(waiter.state, waiter.owner, waiter.mode, ahead)
        );
      }
    }
    const remaining = (deadline - Date.now()) / 1000;
    if (remaining <= 0) {
      throw new SQLError('ER_LOCK_WAIT_TIMEOUT');
    }
    const { state, mode } = blocked;
    // Waits without taking the lock, so the whole set is granted together.
    await waitInQueue({
      queue: state.queue,
      createWaiter: (onGrant) => {
        const waiter: Waiter = {
          owner,
          mode,
          state,
          takes: false,
          grant: onGrant,
        };
        g_waiting.set(owner, waiter);
        return waiter;
      },
      onLeave: () => {
        g_waiting.delete(owner);
        processQueue(state);
      },
      timeoutSeconds: remaining,
      signal,
    });
  }
  for (const request of requests) {
    if (grant(owner, request)) {
      acquired[request.list]?.push(request.key);
    }
  }
  return { acquired, skipped };
}

function unlockRequests(owner: Transaction, requests: Request[]): void {
  for (const request of requests) {
    const state = g_tables.get(request.table)?.get(request.key);
    if (state) {
      release(owner, state);
    }
  }
}

export function unlockRows(params: UnlockRowsParams): void {
  const { session, transaction, locks } = params;
  for (const lock of locks) {
    const table = Storage.getTable(lock.database, lock.table, session);
    if (table) {
      unlockRequests(
        transaction,
        lock.rowKeys.map((key) => ({ list: 0, table, key, mode: 'S' }))
      );
    }
  }
}
