import { setTimeout as sleepMs } from 'node:timers/promises';

import { logger } from '@dynamosql/shared';

import { SQLError } from '../error';

import type { Session } from '../session';
import type { DynamoDBWithCache } from './dynamodb';

export const LOCK_TABLE = '__dynamosql_locks';
export const LEASE_S = 10;
export const RENEW_MS = 1_000;
const POLL_MS = 250;
const MAX_NAME_LENGTH = 64;

export interface HeldLease {
  count: number;
  timer: NodeJS.Timeout;
  renewal: AbortController;
}

export function normalizeLockName(name: string): string {
  const lower = name.toLowerCase();
  if (lower === '' || Buffer.byteLength(lower) > MAX_NAME_LENGTH) {
    throw new SQLError({ code: 'ER_USER_LOCK_WRONG_NAME', args: [name] });
  }
  return lower;
}

async function ensureLockTable(
  dynamodb: DynamoDBWithCache,
  signal: AbortSignal
): Promise<void> {
  try {
    await dynamodb.getTable(LOCK_TABLE, signal);
    return;
  } catch (err) {
    if (!(err instanceof Error) || err.message !== 'resource_not_found') {
      throw err;
    }
  }
  let created = false;
  try {
    await dynamodb.createTable(
      { table: LOCK_TABLE, primary_key: [{ name: 'lock_key', type: 'S' }] },
      signal
    );
    created = true;
  } catch (err) {
    if (!(err instanceof Error) || err.message !== 'resource_in_use') {
      throw err;
    }
  }
  await dynamodb.waitForTable(LOCK_TABLE, { signal });
  if (created) {
    await dynamodb.enableTimeToLive(LOCK_TABLE, 'expires_at', signal);
  }
}

function isConditionFailure(err: unknown): boolean {
  return (
    (err as { name?: string } | null)?.name ===
    'ConditionalCheckFailedException'
  );
}

// Returns false when another owner holds an unexpired lease.
async function writeLease(
  session: Session,
  key: string,
  signal: AbortSignal
): Promise<boolean> {
  if (!session.dynamodb) {
    return false;
  }
  const nowS = Math.floor(Date.now() / 1000);
  try {
    await session.dynamodb.updateItem(
      {
        table: LOCK_TABLE,
        key: { lock_key: { S: key } },
        expression: 'SET owner_id = :owner, expires_at = :expires',
        condition:
          'attribute_not_exists(owner_id) OR expires_at < :now OR owner_id = :owner',
        values: {
          ':owner': { S: session.lockOwner },
          ':expires': { N: String(nowS + LEASE_S) },
          ':now': { N: String(nowS) },
        },
      },
      signal
    );
    return true;
  } catch (err) {
    if (isConditionFailure(err)) {
      return false;
    }
    throw err;
  }
}

export async function acquire(
  session: Session,
  name: string,
  timeout_s: number,
  signal: AbortSignal
): Promise<boolean> {
  if (!session.dynamodb) {
    throw new SQLError('ER_UNKNOWN_ERROR', 'Locks require DynamoDB');
  }
  await ensureLockTable(session.dynamodb, signal);
  const key = `${session.transactionDomain}_${name}`;
  const deadline = Date.now() + timeout_s * 1000;
  for (;;) {
    signal.throwIfAborted();
    if (await writeLease(session, key, signal)) {
      _addHeld(session, key);
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleepMs(POLL_MS, undefined, { signal }).catch((err: unknown) => {
      signal.throwIfAborted();
      throw err;
    });
  }
}

function _addHeld(session: Session, key: string): void {
  const existing = session.heldLocks.get(key);
  if (existing) {
    existing.count++;
    return;
  }
  const renewal = new AbortController();
  const timer = setInterval(() => {
    void _renew(session, key, renewal.signal);
  }, RENEW_MS);
  timer.unref();
  session.heldLocks.set(key, { count: 1, timer, renewal });
}

async function _renew(
  session: Session,
  key: string,
  signal: AbortSignal
): Promise<void> {
  try {
    if (!(await writeLease(session, key, signal))) {
      _drop(session, key);
    }
  } catch (err) {
    if (!signal.aborted) {
      logger.error('lock.renew: err:', err, key);
    }
  }
}

function _drop(session: Session, key: string): void {
  const lease = session.heldLocks.get(key);
  if (lease) {
    clearInterval(lease.timer);
    lease.renewal.abort();
    session.heldLocks.delete(key);
  }
}

export async function release(
  session: Session,
  name: string,
  signal: AbortSignal
): Promise<boolean | null> {
  const key = `${session.transactionDomain}_${name}`;
  const lease = session.heldLocks.get(key);
  if (!lease) {
    return (await holder(session, name, signal)) === null ? null : false;
  }
  lease.count--;
  if (lease.count > 0) {
    return true;
  }
  await _releaseLease(session, key, signal);
  return true;
}

async function _releaseLease(
  session: Session,
  key: string,
  signal: AbortSignal
): Promise<void> {
  _drop(session, key);
  if (!session.dynamodb) {
    return;
  }
  try {
    await session.dynamodb.updateItem(
      {
        table: LOCK_TABLE,
        key: { lock_key: { S: key } },
        expression: 'SET expires_at = :expired',
        condition: 'owner_id = :owner',
        values: {
          ':owner': { S: session.lockOwner },
          ':expired': { N: String(Math.floor(Date.now() / 1000) - 1) },
        },
      },
      signal
    );
  } catch (err) {
    if (!isConditionFailure(err)) {
      throw err;
    }
  }
}

export async function releaseAll(
  session: Session,
  signal: AbortSignal
): Promise<number> {
  const keys = [...session.heldLocks.keys()];
  await Promise.all(keys.map((key) => _releaseLease(session, key, signal)));
  return keys.length;
}

export async function holder(
  session: Session,
  name: string,
  signal: AbortSignal
): Promise<string | null> {
  if (!session.dynamodb) {
    return null;
  }
  const key = `${session.transactionDomain}_${name}`;
  const row = await session.dynamodb.getItem(
    { table: LOCK_TABLE, key: { lock_key: { S: key } }, consistent: true },
    signal
  );
  const owner = row?.owner_id?.S;
  const expires = Number(row?.expires_at?.N ?? 0);
  if (!owner || expires < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return owner;
}
