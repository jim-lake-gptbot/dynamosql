import { assert } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';

type Row = Record<string, unknown>;

const DEADLOCK = 'ER_LOCK_DEADLOCK';
const BULK_FIRST = 47400;
const BULK_COUNT = 120;
const BULK_END = BULK_FIRST + BULK_COUNT;

function runQuery(conn: Session, sql: string): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    const rows: Row[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: Row) => rows.push(row));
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

const BULK_CHUNK = 10;

function bulkIndexedInserts(): string[] {
  const statements: string[] = [];
  for (let start = 0; start < BULK_COUNT; start += BULK_CHUNK) {
    const values = Array.from({ length: BULK_CHUNK }, (_, j) => {
      const i = start + j;
      const id = BULK_FIRST + i;
      return `(${id}, ${i % 7}, 'bulk', ${id}, NULL, 'b${i}')`;
    });
    statements.push(
      `INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES ${values.join(', ')}`
    );
  }
  return statements;
}

async function insertBulkIndexed(conn: Session): Promise<void> {
  await runQuery(
    conn,
    `DELETE FROM mvcc_boot.indexed WHERE id >= ${BULK_FIRST} AND id < ${BULK_END}`
  );
  for (const sql of bulkIndexedInserts()) {
    await runQuery(conn, sql);
  }
}

describe('mvcc multi delete conflicts', function () {
  const sessions: Session[] = [];
  let writer: Session;

  function connect(): Session {
    const session = DynamoSQL.createConnection({
      namespace: testNamespace(),
    }) as Session;
    sessions.push(session);
    return session;
  }

  async function orderQty(id: number): Promise<unknown> {
    const rows = await runQuery(
      writer,
      `SELECT qty FROM mvcc_boot.orders WHERE id = ${id}`
    );
    return rows[0]?.qty;
  }

  async function orderIds(): Promise<unknown[]> {
    const rows = await runQuery(
      writer,
      'SELECT id FROM mvcc_boot.orders WHERE id >= 47300 AND id < 47310 ORDER BY id'
    );
    return rows.map((row) => row.id);
  }

  async function resync(): Promise<void> {
    await runQuery(
      writer,
      'DELETE FROM mvcc_boot.orders WHERE id >= 47300 AND id < 47310'
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47300, 'md_a', 1), (47301, 'md_b', 2), (47302, 'md_c', 3), (47303, 'md_d', 4)"
    );
    await runQuery(
      writer,
      "DELETE FROM mvcc_boot.pair WHERE a = 47300 AND b IN ('p', 'q')"
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.pair (a, b, c) VALUES (47300, 'p', 1), (47300, 'q', 2)"
    );
    await runQuery(
      writer,
      'DELETE FROM mvcc_boot.indexed WHERE id >= 47400 AND id < 47520'
    );
  }

  before(async function () {
    writer = connect();
    await resync();
  });

  beforeEach(async function () {
    await resync();
  });

  after(async function () {
    await runQuery(
      writer,
      'DELETE FROM mvcc_boot.orders WHERE id >= 47300 AND id < 47310'
    );
    await runQuery(
      writer,
      "DELETE FROM mvcc_boot.pair WHERE a = 47300 AND b IN ('p', 'q')"
    );
    await runQuery(
      writer,
      'DELETE FROM mvcc_boot.indexed WHERE id >= 47400 AND id < 47520'
    );
    for (const session of sessions) {
      session.destroy();
    }
  });

  it('a concurrent update of a deleted row makes the explicit transaction fail', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      'DELETE FROM mvcc_boot.orders WHERE id >= 47300 AND id < 47302'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 99 WHERE id = 47301'
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await orderIds(), [47300, 47301, 47302, 47303]);
    assert.equal(await orderQty(47301), 99);
  });

  it('a concurrent update of a row that the WHERE excluded does not conflict', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      'DELETE FROM mvcc_boot.orders WHERE id >= 47300 AND id < 47304 AND qty > 2'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 50 WHERE id = 47300'
    );
    await runQuery(tx, 'COMMIT');
    assert.deepEqual(await orderIds(), [47300, 47301]);
    assert.equal(await orderQty(47300), 50);
  });

  it('a concurrent update of a joined row locked by the join makes the transaction fail', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      "DELETE t1 FROM mvcc_boot.orders t1 JOIN mvcc_boot.pair t2 ON t1.id = t2.a WHERE t2.b = 'p' AND t1.id >= 47300 AND t1.id < 47310"
    );
    await runQuery(
      writer,
      "UPDATE mvcc_boot.pair SET c = 99 WHERE a = 47300 AND b = 'p'"
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await orderIds(), [47300, 47301, 47302, 47303]);
  });

  it('a lower tx_id commit to a deleted row that lands after the DELETE makes the transaction fail', async function () {
    const early = connect();
    const tx = connect();
    await runQuery(early, 'BEGIN');
    await runQuery(
      early,
      'UPDATE mvcc_boot.orders SET qty = 80 WHERE id = 47301'
    );
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      'DELETE FROM mvcc_boot.orders WHERE id >= 47300 AND id < 47302 AND qty >= 2'
    );
    await runQuery(early, 'COMMIT');
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.equal(await orderQty(47301), 80);
    assert.deepEqual(await orderIds(), [47300, 47301, 47302, 47303]);
  });

  it('an explicit transaction deleting more than 100 indexed rows commits and leaves no index entries', async function () {
    await insertBulkIndexed(writer);
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      `DELETE FROM mvcc_boot.indexed WHERE id >= ${BULK_FIRST} AND id < ${BULK_END}`
    );
    await runQuery(tx, 'COMMIT');
    await assertBulkGone();
  });

  it('an autocommit delete of more than 100 indexed rows commits and leaves no index entries', async function () {
    await insertBulkIndexed(writer);
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.indexed WHERE id >= ${BULK_FIRST} AND id < ${BULK_END}`
    );
    await assertBulkGone();
  });

  it('an autocommit range delete of a few indexed rows leaves no index entries', async function () {
    await insertBulkIndexed(writer);
    const [result] = await runQuery(
      writer,
      `DELETE FROM mvcc_boot.indexed WHERE id >= ${BULK_FIRST + 58} AND id < ${BULK_FIRST + 63} AND tag = 'bulk'`
    );
    assert.equal(result?.affectedRows, 5);
    const left = await runQuery(
      writer,
      `SELECT id FROM mvcc_boot.indexed WHERE id >= ${BULK_FIRST + 57} AND id < ${BULK_FIRST + 64} ORDER BY id`
    );
    assert.deepEqual(
      left.map((row) => row.id),
      [BULK_FIRST + 57, BULK_FIRST + 63]
    );
    for (const sql of [
      `SELECT id FROM mvcc_boot.indexed WHERE code = ${BULK_FIRST + 60}`,
      "SELECT id FROM mvcc_boot.indexed WHERE nick = 'b60'",
      `SELECT id FROM mvcc_boot.indexed WHERE tag = 'bulk' AND id = ${BULK_FIRST + 60}`,
      `SELECT id FROM mvcc_boot.indexed WHERE score = ${60 % 7} AND id = ${BULK_FIRST + 60}`,
    ]) {
      assert.deepEqual(await runQuery(writer, sql), [], sql);
    }
  });

  it('an autocommit delete with no matches affects no rows', async function () {
    const [result] = await runQuery(
      writer,
      'DELETE FROM mvcc_boot.orders WHERE id >= 47300 AND id < 47310 AND qty > 100'
    );
    assert.equal(result?.affectedRows, 0);
    assert.deepEqual(await orderIds(), [47300, 47301, 47302, 47303]);
  });

  it('a row inserted earlier in the same transaction is deleted by the transaction', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47305, 'md_e', 5)"
    );
    await runQuery(
      tx,
      'DELETE FROM mvcc_boot.orders WHERE id >= 47305 AND id < 47306'
    );
    await runQuery(tx, 'COMMIT');
    assert.deepEqual(await orderIds(), [47300, 47301, 47302, 47303]);
  });

  async function assertBulkGone(): Promise<void> {
    const byPk = await runQuery(
      writer,
      `SELECT id FROM mvcc_boot.indexed WHERE id >= ${BULK_FIRST} AND id < ${BULK_END}`
    );
    assert.deepEqual(byPk, []);
    const byTag = await runQuery(
      writer,
      "SELECT id FROM mvcc_boot.indexed WHERE tag = 'bulk'"
    );
    assert.deepEqual(byTag, []);
    const byCode = await runQuery(
      writer,
      `SELECT id FROM mvcc_boot.indexed WHERE code = ${BULK_FIRST + 60}`
    );
    assert.deepEqual(byCode, []);
    const byNick = await runQuery(
      writer,
      "SELECT id FROM mvcc_boot.indexed WHERE nick = 'b60'"
    );
    assert.deepEqual(byNick, []);
    const byScore = await runQuery(
      writer,
      'SELECT id FROM mvcc_boot.indexed WHERE score = 3 AND id >= 47400 AND id < 47520'
    );
    assert.deepEqual(byScore, []);
  }
});
