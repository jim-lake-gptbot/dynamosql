import { assert } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';

type Row = Record<string, unknown>;

const DEADLOCK = 'ER_LOCK_DEADLOCK';
const ORDER_IDS = '46000, 46001, 46002, 46003, 46009';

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

describe('mvcc locking read conflicts', function () {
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

  async function scratchExists(): Promise<boolean> {
    const rows = await runQuery(
      writer,
      'SELECT id FROM mvcc_boot.orders WHERE id = 46009'
    );
    return rows.length > 0;
  }

  async function resync(): Promise<void> {
    await runQuery(
      writer,
      `DELETE FROM mvcc_boot.orders WHERE id IN (${ORDER_IDS})`
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (46000, 'rc_a', 1), (46001, 'rc_b', 9), (46002, 'rc_c', 3), (46003, 'rc_d', 4)"
    );
    await runQuery(
      writer,
      "DELETE FROM mvcc_boot.tags WHERE code IN ('rc1', 'rc2')"
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.tags (code, label) VALUES ('rc1', 'one'), ('rc2', 'two')"
    );
    await runQuery(
      writer,
      "DELETE FROM mvcc_boot.pair WHERE a = 46000 AND b IN ('p', 'q')"
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.pair (a, b, c) VALUES (46000, 'p', 1), (46000, 'q', 2)"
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
      `DELETE FROM mvcc_boot.orders WHERE id IN (${ORDER_IDS})`
    );
    await runQuery(
      writer,
      "DELETE FROM mvcc_boot.tags WHERE code IN ('rc1', 'rc2')"
    );
    await runQuery(
      writer,
      "DELETE FROM mvcc_boot.pair WHERE a = 46000 AND b IN ('p', 'q')"
    );
    for (const session of sessions) {
      session.destroy();
    }
  });

  async function lockedThenWrite(tx: Session, lockSql: string): Promise<Row[]> {
    await runQuery(tx, 'BEGIN');
    const rows = await runQuery(tx, lockSql);
    await runQuery(
      tx,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (46009, 'rc_scratch', 0)"
    );
    return rows;
  }

  it('FOR UPDATE point read conflicts with a concurrent update of that row', async function () {
    const tx = connect();
    const rows = await lockedThenWrite(
      tx,
      'SELECT qty FROM mvcc_boot.orders WHERE id = 46000 FOR UPDATE'
    );
    assert.deepEqual(rows, [{ qty: 1 }]);
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 100 WHERE id = 46000'
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.equal(await orderQty(46000), 100);
    assert.isFalse(await scratchExists());
  });

  it('FOR SHARE range read conflicts with a concurrent delete of a row that passed WHERE', async function () {
    const tx = connect();
    const rows = await lockedThenWrite(
      tx,
      'SELECT id FROM mvcc_boot.orders WHERE id BETWEEN 46000 AND 46003 AND qty > 2 ORDER BY id FOR SHARE'
    );
    assert.deepEqual(rows, [{ id: 46001 }, { id: 46002 }, { id: 46003 }]);
    await runQuery(writer, 'DELETE FROM mvcc_boot.orders WHERE id = 46002');
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.isFalse(await scratchExists());
  });

  it('a concurrent update of a row the WHERE filtered out does not conflict', async function () {
    const tx = connect();
    await lockedThenWrite(
      tx,
      'SELECT id FROM mvcc_boot.orders WHERE id BETWEEN 46000 AND 46003 AND qty > 2 FOR UPDATE'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 50 WHERE id = 46000'
    );
    await runQuery(tx, 'COMMIT');
    assert.equal(await orderQty(46000), 50);
    assert.isTrue(await scratchExists());
  });

  it('a concurrent update of a row beyond LIMIT does not conflict', async function () {
    const tx = connect();
    const rows = await lockedThenWrite(
      tx,
      'SELECT id FROM mvcc_boot.orders WHERE id BETWEEN 46000 AND 46003 ORDER BY id LIMIT 1 FOR UPDATE'
    );
    assert.deepEqual(rows, [{ id: 46000 }]);
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 60 WHERE id = 46003'
    );
    await runQuery(tx, 'COMMIT');
    assert.equal(await orderQty(46003), 60);
    assert.isTrue(await scratchExists());
  });

  it('a plain SELECT records nothing and commits after a concurrent update', async function () {
    const tx = connect();
    await lockedThenWrite(
      tx,
      'SELECT qty FROM mvcc_boot.orders WHERE id = 46000'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 70 WHERE id = 46000'
    );
    await runQuery(tx, 'COMMIT');
    assert.equal(await orderQty(46000), 70);
    assert.isTrue(await scratchExists());
  });

  it('a string primary key read FOR UPDATE conflicts with a concurrent update', async function () {
    const tx = connect();
    const rows = await lockedThenWrite(
      tx,
      "SELECT label FROM mvcc_boot.tags WHERE code IN ('rc1', 'rc2') ORDER BY code FOR UPDATE"
    );
    assert.deepEqual(rows, [{ label: 'one' }, { label: 'two' }]);
    await runQuery(
      writer,
      "UPDATE mvcc_boot.tags SET label = 'changed' WHERE code = 'rc2'"
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.isFalse(await scratchExists());
  });

  it('a composite primary key read FOR UPDATE conflicts with a concurrent update', async function () {
    const tx = connect();
    const rows = await lockedThenWrite(
      tx,
      'SELECT b, c FROM mvcc_boot.pair WHERE a = 46000 ORDER BY b FOR UPDATE'
    );
    assert.deepEqual(rows, [
      { b: 'p', c: 1 },
      { b: 'q', c: 2 },
    ]);
    await runQuery(
      writer,
      "UPDATE mvcc_boot.pair SET c = 99 WHERE a = 46000 AND b = 'q'"
    );
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.isFalse(await scratchExists());
  });

  it('a lower tx_id commit that lands after the locking read conflicts', async function () {
    const early = connect();
    const tx = connect();
    await runQuery(early, 'BEGIN');
    await runQuery(
      early,
      'UPDATE mvcc_boot.orders SET qty = 80 WHERE id = 46001'
    );
    const rows = await lockedThenWrite(
      tx,
      'SELECT qty FROM mvcc_boot.orders WHERE id = 46001 FOR UPDATE'
    );
    assert.deepEqual(rows, [{ qty: 9 }]);
    await runQuery(early, 'COMMIT');
    assert.equal(await errorCode(tx, 'COMMIT'), DEADLOCK);
    assert.equal(await orderQty(46001), 80);
    assert.isFalse(await scratchExists());
  });

  it('a lower tx_id commit to an unlocked row does not conflict', async function () {
    const early = connect();
    const tx = connect();
    await runQuery(early, 'BEGIN');
    await runQuery(
      early,
      'UPDATE mvcc_boot.orders SET qty = 81 WHERE id = 46002'
    );
    await lockedThenWrite(
      tx,
      'SELECT qty FROM mvcc_boot.orders WHERE id = 46001 FOR UPDATE'
    );
    await runQuery(early, 'COMMIT');
    await runQuery(tx, 'COMMIT');
    assert.equal(await orderQty(46002), 81);
    assert.isTrue(await scratchExists());
  });
});
