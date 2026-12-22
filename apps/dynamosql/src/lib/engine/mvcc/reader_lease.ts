import { randomUUID } from 'node:crypto';
import { setTimeout as sleepMs } from 'node:timers/promises';

import { logger } from '@dynamosql/shared';

import type { Transaction } from '@/lib/transaction_manager';
import { backoffDelayMs } from '@/tools/backoff';
import type { TransactWriteEntry } from '@/tools/dynamodb';
import { NEVER_ABORT } from '@/tools/never_abort';

import { ExpressionNames } from './helpers/expression';
import {
  MAX_COMMIT_ATTEMPTS,
  MVCC_TABLES,
  cancellationCodes,
  isConditionFailed,
  readAttr,
  readSnapshot,
} from './storage';

import type { MvccContext, Snapshot } from './storage';

const LEASE_TTL_S = 10;
const RENEW_MS = 1_000;
const VALID_MS = 8_000;

export interface ReaderLease {
  key: string;
  head: number;
  ctx: MvccContext;
  transaction: Transaction;
  created: Promise<void>;
  validUntil: number;
  timer?: NodeJS.Timeout;
  controller: AbortController;
  busy: boolean;
  lost: boolean;
  released: boolean;
}

export function newLease(
  ctx: MvccContext,
  transaction: Transaction,
  head: number
): ReaderLease {
  return {
    key: randomUUID(),
    head,
    ctx: { ...ctx, signal: NEVER_ABORT },
    transaction,
    created: Promise.resolve(),
    validUntil: performance.now() + VALID_MS,
    controller: new AbortController(),
    busy: false,
    lost: false,
    released: false,
  };
}

export function leaseEntries(lease: ReaderLease): TransactWriteEntry[] {
  const domain = lease.ctx.session.transactionDomain;
  return [
    {
      put: {
        table: MVCC_TABLES.readerLease,
        item: {
          tx_domain: { S: domain },
          lease_key: { S: lease.key },
          head_tx_id: { N: String(lease.head) },
          expires_at: {
            N: String(Math.floor(Date.now() / 1000) + LEASE_TTL_S),
          },
        },
      },
    },
    {
      check: {
        table: MVCC_TABLES.state,
        key: { tx_domain: { S: domain } },
        condition: 'head_tx_id = :h',
        values: { ':h': { N: String(lease.head) } },
      },
    },
  ];
}

export function startLease(
  ctx: MvccContext,
  transaction: Transaction,
  ready: Promise<Snapshot>
): { lease: ReaderLease; leased: Promise<Snapshot> } {
  const lease = newLease(ctx, transaction, 0);
  const leased = (async (): Promise<Snapshot> => {
    let snapshot = await ready;
    for (let attempt = 1; ; attempt++) {
      lease.head = snapshot.head;
      const sentAt = performance.now();
      try {
        await lease.ctx.dynamodb.transactWriteItems(
          leaseEntries(lease),
          NEVER_ABORT
        );
        confirmLease(lease, sentAt);
        return snapshot;
      } catch (err) {
        const codes = cancellationCodes(err);
        if (
          (codes.at(-1) !== 'ConditionalCheckFailed' &&
            !codes.includes('TransactionConflict')) ||
          attempt >= MAX_COMMIT_ATTEMPTS
        ) {
          throw err;
        }
        if (codes.includes('TransactionConflict')) {
          await sleepMs(backoffDelayMs(attempt - 1), undefined, {
            signal: NEVER_ABORT,
          });
        }
      }
      const fresh = await readSnapshot(lease.ctx, true);
      if (fresh === undefined) {
        throw new Error(`mvcc ${MVCC_TABLES.state} has no row`);
      }
      snapshot = fresh;
    }
  })();
  lease.created = leased.then(() => undefined);
  lease.created.catch(() => undefined);
  leased.catch(() => undefined);
  return { lease, leased };
}

export function confirmLease(lease: ReaderLease, sentAt: number): void {
  lease.validUntil = sentAt + VALID_MS;
  if (lease.released || lease.lost) {
    return;
  }
  lease.timer = setInterval(() => {
    if (lease.busy || !leaseLive(lease)) {
      return;
    }
    lease.busy = true;
    void (async (): Promise<void> => {
      const { signal } = lease.controller;
      const { dynamodb, session } = lease.ctx;
      const domain = session.transactionDomain;
      const renewedAt = performance.now();
      const nowS = Math.floor(Date.now() / 1000);
      try {
        await dynamodb.updateItem(
          {
            table: MVCC_TABLES.readerLease,
            key: { tx_domain: { S: domain }, lease_key: { S: lease.key } },
            expression: 'SET expires_at = :new',
            condition: 'expires_at > :now',
            values: {
              ':new': { N: String(nowS + LEASE_TTL_S) },
              ':now': { N: String(nowS) },
            },
          },
          signal
        );
        lease.validUntil = renewedAt + VALID_MS;
      } catch (err) {
        if (signal.aborted) {
          return;
        }
        if (!isConditionFailed(err)) {
          logger.error('mvcc reader lease renew failed:', lease.key, err);
          return;
        }
        const read = new ExpressionNames();
        const [row] = await dynamodb.queryFirst({
          table: MVCC_TABLES.readerLease,
          keyCondition: `${read.name('tx_domain')} = ${read.str(domain)} AND ${read.name('lease_key')} = ${read.str(lease.key)}`,
          projection: read.projection(['expires_at']),
          names: read.names,
          values: read.values,
          consistent: true,
          limit: 1,
          signal,
        });
        const expiresAt =
          row === undefined
            ? undefined
            : readAttr(row, MVCC_TABLES.readerLease, 'expires_at', 'N');
        if (
          expiresAt === undefined ||
          expiresAt <= Math.floor(Date.now() / 1000)
        ) {
          markLost(lease);
        }
      }
    })().finally(() => {
      lease.busy = false;
    });
  }, RENEW_MS);
  lease.timer.unref();
}

export function leaseLive(lease: ReaderLease): boolean {
  if (lease.lost) {
    return false;
  }
  if (performance.now() < lease.validUntil) {
    return true;
  }
  markLost(lease);
  return false;
}

function markLost(lease: ReaderLease): void {
  if (lease.lost) {
    return;
  }
  lease.lost = true;
  stopLease(lease);
  lease.transaction.requireRollback();
}

function stopLease(lease: ReaderLease): void {
  if (lease.timer !== undefined) {
    clearInterval(lease.timer);
  }
  lease.controller.abort();
}

export function endLease(lease: ReaderLease | undefined): void {
  if (lease === undefined || lease.released) {
    return;
  }
  lease.released = true;
  stopLease(lease);
  const { dynamodb, session } = lease.ctx;
  const domain = session.transactionDomain;
  void lease.created
    .then(
      () => {
        const names = new ExpressionNames();
        return dynamodb.transactWriteItems(
          [
            {
              delete: {
                table: MVCC_TABLES.readerLease,
                key: { tx_domain: { S: domain }, lease_key: { S: lease.key } },
                condition: `attribute_exists(${names.name('tx_domain')})`,
                names: names.names,
              },
            },
          ],
          NEVER_ABORT
        );
      },
      () => undefined
    )
    .catch((err: unknown) => {
      logger.error('mvcc reader lease release failed:', lease.key, err);
    });
}
