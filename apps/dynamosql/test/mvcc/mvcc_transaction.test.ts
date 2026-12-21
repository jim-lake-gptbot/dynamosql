import { assert } from 'chai';
import { randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { MVCC_TABLES, readAttr } from '../../src/lib/engine/mvcc/storage';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';

const DB = 'mvcc_tx_conc';
const DOMAIN = '__dynamosql_default';
const DEADLOCK = 'ER_LOCK_DEADLOCK';
const SPILL_ROWS_PER_STATEMENT = 50;
const SPILL_STATEMENTS = 10;

function runQuery(
  conn: Session,
  sql: string
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: Record<string, unknown>) => rows.push(row));
    q.on('end', () => resolve(rows));
  });
}

async function errorCode(conn: Session, sql: string): Promise<unknown> {
  try {
    await runQuery(conn, sql);
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return null;
}

function num(item: ItemRecord | undefined, name: string): number {
  return readAttr(item, name, name, 'N');
}

function requireRow(row: ItemRecord | undefined, what: string): ItemRecord {
  if (row === undefined) {
    throw new Error(`no row for ${what}`);
  }
  return row;
}

function randomText(): string {
  return randomBytes(1500).toString('base64');
}

describe('mvcc transaction', function () {
  this.timeout(120000);
  const namespace = testNamespace();
  const dynamo = createDynamoDB({ namespace, region: process.env.AWS_REGION });
  const signal = new AbortController().signal;
  const sessions: Session[] = [];
  let conn: Session;

  function newSession(): Session {
    const session = DynamoSQL.createConnection({ namespace }) as Session;
    sessions.push(session);
    return session;
  }

  async function readIds(table: string, column = 'id'): Promise<number[]> {
    const session = newSession();
    const rows = await runQuery(
      session,
      `SELECT ${column} FROM ${DB}.${table} ORDER BY ${column}`
    );
    return rows.map((r) => Number(r[column]));
  }

  async function readRows(table: string): Promise<Record<string, unknown>[]> {
    return runQuery(newSession(), `SELECT * FROM ${DB}.${table} ORDER BY id`);
  }

  async function stateRow(): Promise<ItemRecord> {
    return requireRow(
      await dynamo.getItem(
        {
          table: MVCC_TABLES.state,
          key: { tx_domain: { S: DOMAIN } },
          consistent: true,
        },
        signal
      ),
      'state'
    );
  }

  async function txRecord(tx: number): Promise<ItemRecord> {
    return requireRow(
      await dynamo.getItem(
        {
          table: MVCC_TABLES.transaction,
          key: { tx_domain: { S: DOMAIN }, tx_id: { N: String(tx) } },
          consistent: true,
        },
        signal
      ),
      `transaction ${tx}`
    );
  }

  async function allTxIds(): Promise<number[]> {
    const ids: number[] = [];
    const pages = dynamo.queryIter({
      table: MVCC_TABLES.transaction,
      keyCondition: 'tx_domain = :domain',
      projection: 'tx_id',
      values: { ':domain': { S: DOMAIN } },
      consistent: true,
      signal,
    });
    for await (const page of pages) {
      for (const row of page) {
        ids.push(num(row, 'tx_id'));
      }
    }
    return ids;
  }

  async function payloadOverflows(tx: number): Promise<boolean> {
    const record = await txRecord(tx);
    const payload = zstdDecompressSync(
      readAttr(record, 'tx', 'payload_zstd', 'B')
    ).toString('utf8');
    return (JSON.parse(payload) as { overflow: boolean }).overflow === true;
  }

  async function spillItemCount(tx: number): Promise<number> {
    let count = 0;
    for await (const page of dynamo.queryIter({
      table: MVCC_TABLES.spill,
      keyCondition: 'tx_id = :tx_id',
      projection: 'spill_id',
      values: { ':tx_id': { N: String(tx) } },
      consistent: true,
      signal,
    })) {
      count += page.length;
    }
    return count;
  }

  async function watermark(): Promise<number> {
    const ids = await allTxIds();
    return ids.reduce((max, id) => Math.max(max, id), 0);
  }

  async function newTxIds(after: number): Promise<number[]> {
    const ids = await allTxIds();
    return ids.filter((id) => id > after).sort((a, b) => a - b);
  }

  async function waitForInvalidated(tx: number): Promise<ItemRecord> {
    let record = await txRecord(tx);
    for (let i = 0; i < 40 && record.invalidated?.BOOL !== true; i++) {
      await setTimeout(250);
      record = await txRecord(tx);
    }
    return record;
  }

  async function createPkTable(name: string): Promise<void> {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${name} (id INT PRIMARY KEY, v INT) ENGINE=mvcc`
    );
  }

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = newSession();
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    await runQuery(conn, `CREATE DATABASE ${DB}`);
  });

  after(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    try {
      await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    } finally {
      for (const s of sessions) {
        s.destroy();
      }
    }
  });

  it('isolation: an uncommitted insert is invisible to another session until COMMIT', async function () {
    await createPkTable('iso_insert');
    const a = newSession();
    await runQuery(a, 'SET autocommit = 0');
    await runQuery(a, `INSERT INTO ${DB}.iso_insert VALUES (1, 10)`);
    assert.deepEqual(await readIds('iso_insert'), []);
    await runQuery(a, 'COMMIT');
    assert.deepEqual(await readIds('iso_insert'), [1]);
  });

  it('isolation: an uncommitted delete is invisible to another session until COMMIT', async function () {
    await createPkTable('iso_delete');
    await runQuery(
      conn,
      `INSERT INTO ${DB}.iso_delete VALUES (1, 10), (2, 20)`
    );
    const a = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `DELETE FROM ${DB}.iso_delete WHERE id = 2`);
    assert.deepEqual(await readIds('iso_delete'), [1, 2]);
    await runQuery(a, 'COMMIT');
    assert.deepEqual(await readIds('iso_delete'), [1]);
  });

  it('isolation: an uncommitted update is invisible to another session until COMMIT', async function () {
    await createPkTable('iso_update');
    await runQuery(conn, `INSERT INTO ${DB}.iso_update VALUES (1, 10)`);
    const a = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `UPDATE ${DB}.iso_update SET v = 11 WHERE id = 1`);
    assert.deepEqual(await readRows('iso_update'), [{ id: 1, v: 10 }]);
    await runQuery(a, 'COMMIT');
    assert.deepEqual(await readRows('iso_update'), [{ id: 1, v: 11 }]);
  });

  it('write-write conflict on updated row: the second COMMIT fails with ER_LOCK_DEADLOCK', async function () {
    await createPkTable('ww_update');
    await runQuery(conn, `INSERT INTO ${DB}.ww_update VALUES (1, 10)`);
    const a = newSession();
    const b = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `UPDATE ${DB}.ww_update SET v = 11 WHERE id = 1`);
    await runQuery(b, 'BEGIN');
    await runQuery(b, `UPDATE ${DB}.ww_update SET v = 12 WHERE id = 1`);
    await runQuery(a, 'COMMIT');
    assert.equal(await errorCode(b, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await readRows('ww_update'), [{ id: 1, v: 11 }]);
  });

  it('write-write conflict between a transaction UPDATE and a concurrent autocommit UPDATE: the transaction COMMIT fails with ER_LOCK_DEADLOCK', async function () {
    await createPkTable('ww_auto_update');
    await runQuery(conn, `INSERT INTO ${DB}.ww_auto_update VALUES (1, 10)`);
    const a = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `UPDATE ${DB}.ww_auto_update SET v = 11 WHERE id = 1`);
    await runQuery(conn, `UPDATE ${DB}.ww_auto_update SET v = 12 WHERE id = 1`);
    assert.equal(await errorCode(a, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await readRows('ww_auto_update'), [{ id: 1, v: 12 }]);
  });

  it('out-of-order commit: the later transaction commits first, both succeed, and the chain ends at the earlier one', async function () {
    await createPkTable('ooo');
    const before = await watermark();
    const a = newSession();
    const b = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `INSERT INTO ${DB}.ooo VALUES (1, 10)`);
    await runQuery(b, 'BEGIN');
    await runQuery(b, `INSERT INTO ${DB}.ooo VALUES (2, 20)`);
    const [txA, txB] = await newTxIds(before);
    assert.isDefined(txA);
    assert.isDefined(txB);
    if (txA === undefined || txB === undefined) {
      return;
    }
    assert.isBelow(txA, txB);
    await runQuery(b, 'COMMIT');
    await runQuery(a, 'COMMIT');

    assert.deepEqual(await readIds('ooo'), [1, 2]);
    const state = await stateRow();
    assert.equal(num(state, 'head_tx_id'), txA);
    assert.equal(num(state, 'highest_committed_tx_id'), txB);
  });

  it('write-write conflict on the same primary key: the second COMMIT fails with ER_LOCK_DEADLOCK and its record is invalidated', async function () {
    await createPkTable('ww_pk');
    const before = await watermark();
    const a = newSession();
    const b = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `INSERT INTO ${DB}.ww_pk VALUES (5, 51)`);
    await runQuery(b, 'BEGIN');
    await runQuery(b, `INSERT INTO ${DB}.ww_pk VALUES (5, 52)`);
    const [, txB] = await newTxIds(before);
    assert.isDefined(txB);
    if (txB === undefined) {
      return;
    }
    await runQuery(a, 'COMMIT');
    assert.equal(await errorCode(b, 'COMMIT'), DEADLOCK);
    const loser = await waitForInvalidated(txB);
    assert.isTrue(loser.invalidated?.BOOL === true);
    assert.deepEqual(await readRows('ww_pk'), [{ id: 5, v: 51 }]);
  });

  it('unique index conflict: the second COMMIT fails with ER_LOCK_DEADLOCK', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.ww_uq (id INT PRIMARY KEY, code INT, UNIQUE KEY uq_code (code)) ENGINE=mvcc`
    );
    const a = newSession();
    const b = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `INSERT INTO ${DB}.ww_uq VALUES (1, 100)`);
    await runQuery(b, 'BEGIN');
    await runQuery(b, `INSERT INTO ${DB}.ww_uq VALUES (2, 100)`);
    await runQuery(a, 'COMMIT');
    assert.equal(await errorCode(b, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await readIds('ww_uq'), [1]);
  });

  it('read dependency: a DELETE of a missing key conflicts with a concurrent autocommit INSERT of that key', async function () {
    await createPkTable('read_dep');
    const a = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `DELETE FROM ${DB}.read_dep WHERE id = 60`);
    await runQuery(conn, `INSERT INTO ${DB}.read_dep VALUES (60, 600)`);
    assert.equal(await errorCode(a, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await readRows('read_dep'), [{ id: 60, v: 600 }]);
  });

  it('non-conflicting concurrent transactions both commit', async function () {
    await createPkTable('nonconflict');
    const a = newSession();
    const b = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `INSERT INTO ${DB}.nonconflict VALUES (1, 1)`);
    await runQuery(b, 'BEGIN');
    await runQuery(b, `INSERT INTO ${DB}.nonconflict VALUES (2, 2)`);
    const results = await Promise.allSettled([
      runQuery(a, 'COMMIT'),
      runQuery(b, 'COMMIT'),
    ]);
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.lengthOf(rejected, 0);
    assert.deepEqual(await readIds('nonconflict'), [1, 2]);
  });

  it('ROLLBACK returns at once, then the transaction record becomes invalidated and its rows stay invisible', async function () {
    await createPkTable('rb');
    const before = await watermark();
    const a = newSession();
    await runQuery(a, 'BEGIN');
    await runQuery(a, `INSERT INTO ${DB}.rb VALUES (3, 30)`);
    const [tx] = await newTxIds(before);
    assert.isDefined(tx);
    if (tx === undefined) {
      return;
    }
    await runQuery(a, 'ROLLBACK');
    const record = await waitForInvalidated(tx);
    assert.isTrue(record.invalidated?.BOOL === true);
    assert.deepEqual(await readIds('rb'), []);
  });

  it('spill: a transaction over 350 KB spills, commits, and makes every row visible', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.spill_rows (id INT PRIMARY KEY, pad VARCHAR(4000)) ENGINE=mvcc`
    );
    const before = await watermark();
    const a = newSession();
    await runQuery(a, 'BEGIN');
    for (let s = 0; s < SPILL_STATEMENTS; s++) {
      const values = Array.from(
        { length: SPILL_ROWS_PER_STATEMENT },
        (_, i) => `(${s * SPILL_ROWS_PER_STATEMENT + i + 1}, '${randomText()}')`
      ).join(', ');
      await runQuery(a, `INSERT INTO ${DB}.spill_rows VALUES ${values}`);
    }
    const [tx] = await newTxIds(before);
    assert.isDefined(tx);
    if (tx === undefined) {
      return;
    }
    assert.isTrue(await payloadOverflows(tx));
    assert.isAbove(await spillItemCount(tx), 0);
    await runQuery(a, 'COMMIT');
    const ids = await readIds('spill_rows');
    assert.lengthOf(ids, SPILL_ROWS_PER_STATEMENT * SPILL_STATEMENTS);
  });

  it('spill: a second spilled transaction that ROLLBACKs leaves no visible rows', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.spill_rolled (id INT PRIMARY KEY, pad VARCHAR(4000)) ENGINE=mvcc`
    );
    const before = await watermark();
    const a = newSession();
    await runQuery(a, 'BEGIN');
    for (let s = 0; s < SPILL_STATEMENTS; s++) {
      const values = Array.from(
        { length: SPILL_ROWS_PER_STATEMENT },
        (_, i) =>
          `(${10000 + s * SPILL_ROWS_PER_STATEMENT + i}, '${randomText()}')`
      ).join(', ');
      await runQuery(a, `INSERT INTO ${DB}.spill_rolled VALUES ${values}`);
    }
    const [tx] = await newTxIds(before);
    assert.isDefined(tx);
    if (tx === undefined) {
      return;
    }
    assert.isAbove(await spillItemCount(tx), 0);
    await runQuery(a, 'ROLLBACK');
    const record = await waitForInvalidated(tx);
    assert.isTrue(record.invalidated?.BOOL === true);
    assert.deepEqual(await readIds('spill_rolled'), []);
  });
});
