import { SQLError } from '@/error';
import type { Transaction } from '@/lib/transaction_manager';
import type { Session } from '@/session';

type Holder =
  | { mode: 'read'; transaction: Transaction }
  | { mode: 'write'; token: object; owner: string };
type Waiter = Holder & { grant: () => void; waitStart: number };

interface LockState {
  readers: Set<Transaction>;
  writer: { token: object; owner: string } | null;
  queue: Waiter[];
}

const MAX_TIMER_MS = 2_147_483_647;

const g_locks = new Map<string, LockState>();
const g_held = new WeakMap<Transaction, Set<string>>();

function stateOf(key: string): LockState {
  let state = g_locks.get(key);
  if (!state) {
    state = { readers: new Set(), writer: null, queue: [] };
    g_locks.set(key, state);
  }
  return state;
}

function canGrantNow(state: LockState, mode: Holder['mode']): boolean {
  if (state.queue.length > 0 || state.writer) {
    return false;
  }
  return mode === 'read' || state.readers.size === 0;
}

function grantPass(key: string): void {
  const state = g_locks.get(key);
  if (!state) {
    return;
  }
  while (state.queue.length > 0 && !state.writer) {
    const head: Waiter | undefined = state.queue[0];
    if (!head) {
      break;
    }
    if (head.mode === 'write') {
      if (state.readers.size > 0) {
        break;
      }
      state.queue.shift();
      state.writer = { token: head.token, owner: head.owner };
      head.grant();
      break;
    }
    state.queue.shift();
    state.readers.add(head.transaction);
    heldKeys(head.transaction).add(key);
    head.grant();
  }
  if (state.readers.size === 0 && !state.writer && state.queue.length === 0) {
    g_locks.delete(key);
  }
}

function heldKeys(transaction: Transaction): Set<string> {
  let keys = g_held.get(transaction);
  if (!keys) {
    keys = new Set();
    g_held.set(transaction, keys);
  }
  return keys;
}

function waitFor(
  key: string,
  holder: Holder,
  session: Session,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const waiter: Waiter & { cleanup?: () => void } = {
      ...holder,
      waitStart: Date.now(),
      grant: () => {
        waiter.cleanup?.();
        resolve();
      },
    };
    function fail(err: Error): void {
      waiter.cleanup?.();
      const state = stateOf(key);
      state.queue = state.queue.filter((item) => item !== waiter);
      grantPass(key);
      reject(err);
    }
    const timer = setTimeout(
      () => {
        fail(new SQLError('ER_LOCK_WAIT_TIMEOUT'));
      },
      Math.min(session.lockWaitTimeout * 1000, MAX_TIMER_MS)
    );
    function onAbort(): void {
      fail(
        signal.reason instanceof Error ? signal.reason : new Error('aborted')
      );
    }
    waiter.cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    stateOf(key).queue.push(waiter);
  });
}

function sortedUnique(keyList: string[]): string[] {
  return [...new Set(keyList)].sort();
}

export async function acquireRead(
  transaction: Transaction,
  keyList: string[],
  session: Session,
  signal: AbortSignal
): Promise<void> {
  for (const key of sortedUnique(keyList)) {
    if (g_held.get(transaction)?.has(key)) {
      continue;
    }
    const state = stateOf(key);
    if (canGrantNow(state, 'read')) {
      state.readers.add(transaction);
      heldKeys(transaction).add(key);
    } else {
      await waitFor(key, { mode: 'read', transaction }, session, signal);
    }
  }
}

export interface LockSnapshotHolder {
  mode: 'read' | 'write';
  transaction?: Transaction;
  owner?: string;
  waitStart?: number;
}
export interface LockSnapshotEntry {
  key: string;
  readers: Transaction[];
  writer: string | null;
  queue: LockSnapshotHolder[];
}

export function snapshotLocks(): LockSnapshotEntry[] {
  return [...g_locks].map(([key, state]) => ({
    key,
    readers: [...state.readers],
    writer: state.writer?.owner ?? null,
    queue: state.queue.map((waiter) =>
      waiter.mode === 'read'
        ? {
            mode: 'read',
            transaction: waiter.transaction,
            waitStart: waiter.waitStart,
          }
        : { mode: 'write', owner: waiter.owner, waitStart: waiter.waitStart }
    ),
  }));
}

export function releaseTransaction(transaction: Transaction): void {
  const keys = g_held.get(transaction);
  if (!keys) {
    return;
  }
  g_held.delete(transaction);
  for (const key of keys) {
    const state = g_locks.get(key);
    if (state) {
      state.readers.delete(transaction);
      grantPass(key);
    }
  }
}

export async function withWrite<T>(
  keyList: string[],
  session: Session,
  signal: AbortSignal,
  fn: () => Promise<T>
): Promise<T> {
  const token = {};
  const owner = session.lockOwner;
  const acquired: string[] = [];
  try {
    for (const key of sortedUnique(keyList)) {
      const state = stateOf(key);
      if (canGrantNow(state, 'write')) {
        state.writer = { token, owner };
      } else {
        await waitFor(key, { mode: 'write', token, owner }, session, signal);
      }
      acquired.push(key);
    }
    return await fn();
  } finally {
    for (const key of acquired) {
      const state = g_locks.get(key);
      if (state?.writer?.token === token) {
        state.writer = null;
        grantPass(key);
      }
    }
  }
}
