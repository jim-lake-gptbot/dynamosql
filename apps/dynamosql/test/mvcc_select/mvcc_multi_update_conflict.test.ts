import { assert } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';

type Row = Record<string, unknown>;

const DEADLOCK = 'ER_LOCK_DEADLOCK';
const FIRST = 47600;
const LAST = 47700;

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

describe('mvcc multi update conflicts', function () {
  const sessions: Session[] = [];
  let writer: Session;

  function connect(): Session {
    const session = DynamoSQL.createConnection({
      namespace: testNamespace(),
    }) as Session;
    sessions.push(session);
    return session;
  }

  async function orderIds(): Promise<unknown[]> {
    const rows = await runQuery(
      writer,
      `SELECT id FROM mvcc_boot.orders WHERE id >= ${FIRST} AND id < ${LAST} ORDER BY id`
    );
    return rows.map((row) => row.id);
  }

  async function orderQty(id: number): Promise<unknown> {
    const rows = await runQuery(
      writer,
      `SELECT qty FROM mvcc_boot.orders WHERE id = ${id}`
    );
    return rows[0]?.qty;
  }

  async function idsWhereCode(code: number): Promise<unknown[]> {
    const rows = await runQuery(
      writer,
      `SELECT id FROM mvcc_boot.indexed WHERE code = ${code} ORDER BY id`
    );
    return rows.map((row) => row.id);
  }

  async function resync(): Promise<void> {
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.orders WHERE id >= ${FIRST} AND id < ${LAST}`
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47600, 'mu_a', 1), (47601, 'mu_b', 2), (47602, 'mu_c', 3), (47603, 'mu_d', 4)"
    );
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.pair WHERE a >= ${FIRST} AND a < ${LAST}`
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.pair (a, b, c) VALUES (47600, 'p', 1), (47600, 'q', 2)"
    );
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.indexed WHERE id >= ${FIRST} AND id < ${LAST}`
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47622, 1, 'mc', 47622, 'mc2@x.io', 'mc2'), (47623, 2, 'mc', 47623, 'mc3@x.io', 'mc3')"
    );
  }

  before(function () {
    writer = connect();
  });

  beforeEach(async function () {
    await resync();
  });

  after(async function () {
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.orders WHERE id >= ${FIRST} AND id < ${LAST}`
    );
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.pair WHERE a >= ${FIRST} AND a < ${LAST}`
    );
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.indexed WHERE id >= ${FIRST} AND id < ${LAST}`
    );
    await runQuery(
      writer,
      'DELETE FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900'
    );
    for (const session of sessions) {
      session.destroy();
    }
  });

  it('a concurrent update of the old row makes the explicit PK-changing update fail', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      'UPDATE mvcc_boot.orders SET id = 47610 WHERE id = 47601'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 99 WHERE id = 47601'
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await orderIds(), [47600, 47601, 47602, 47603]);
    assert.equal(await orderQty(47601), 99);
  });

  it('a concurrent insert onto the new key makes the explicit PK-changing update fail', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      'UPDATE mvcc_boot.orders SET id = 47610 WHERE id = 47601'
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47610, 'mu_x', 5)"
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await orderIds(), [47600, 47601, 47602, 47603, 47610]);
  });

  it('a concurrent delete of a source row makes the explicit join PK-changing update fail', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      `UPDATE mvcc_boot.orders AS o JOIN mvcc_boot.pair AS p ON o.id = p.a SET o.id = o.id + 10 WHERE p.b = 'p' AND o.id >= ${FIRST} AND o.id < ${LAST}`
    );
    await runQuery(writer, 'DELETE FROM mvcc_boot.orders WHERE id = 47600');
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await orderIds(), [47601, 47602, 47603]);
  });

  it('a concurrent unique-index tuple from the writer makes the explicit PK-changing update fail', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      'UPDATE mvcc_boot.indexed SET id = 47625, code = 47625 WHERE id = 47622'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.indexed SET code = 47625 WHERE id = 47623'
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.deepEqual(await idsWhereCode(47625), [47623]);
    assert.deepEqual(await idsWhereCode(47622), [47622]);
  });

  it('a concurrent write to an unrelated row lets the explicit PK-changing update commit', async function () {
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      'UPDATE mvcc_boot.orders SET id = 47607 WHERE id = 47602'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 50 WHERE id = 47603'
    );
    await runQuery(tx, 'COMMIT');
    assert.deepEqual(await orderIds(), [47600, 47601, 47603, 47607]);
    assert.equal(await orderQty(47603), 50);
  });

  it('a concurrent write to one row of a large exact-key IN update makes COMMIT fail and keeps the writer value', async function () {
    const manyIds = Array.from({ length: 60 }, (_, i) => 47800 + i);
    const inList = manyIds.join(', ');
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900`
    );
    await runQuery(
      writer,
      `INSERT INTO mvcc_boot.many (id, grp) VALUES ${manyIds.map((id) => `(${id}, 0)`).join(', ')}`
    );
    const tx = connect();
    await runQuery(tx, 'BEGIN');
    await runQuery(
      tx,
      `UPDATE mvcc_boot.many SET grp = 5 WHERE id IN (${inList})`
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.many SET grp = 999 WHERE id = 47830'
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    const rows = await runQuery(
      writer,
      'SELECT id, grp FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900 ORDER BY id'
    );
    assert.deepEqual(
      rows.map((row) => row.grp),
      manyIds.map((id) => (id === 47830 ? 999 : 0))
    );
  });
});
