import { assert } from 'chai';

import * as DynamoSQL from '../../src/callbacks';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';

type Row = Record<string, unknown>;

function runQuery(conn: Session, sql: string): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    const rows: Row[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: Row) => rows.push(row));
    q.on('end', () => resolve(rows));
  });
}

function connect(): Session {
  return DynamoSQL.createConnection({ namespace: testNamespace() }) as Session;
}

async function leaseKeys(observer: Session): Promise<Set<string>> {
  const rows = await runQuery(
    observer,
    'SELECT lease_key FROM performance_schema.mvcc_reader_leases'
  );
  return new Set(rows.map((row) => String(row.lease_key)));
}

async function newLeasesAfter(
  observer: Session,
  before: Set<string>
): Promise<string[]> {
  const current = await leaseKeys(observer);
  return [...current].filter((key) => !before.has(key));
}

async function waitForLeasesGone(
  observer: Session,
  keys: string[]
): Promise<void> {
  const deadline = Date.now() + 5000;
  let remaining = keys;
  while (remaining.length > 0) {
    const current = await leaseKeys(observer);
    remaining = remaining.filter((key) => current.has(key));
    if (remaining.length === 0) {
      return;
    }
    if (Date.now() > deadline) {
      assert.fail(`leases still present after 5 s: ${remaining.join(', ')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('mvcc reader lease', function () {
  let observer: Session;
  let writer: Session;

  before(async function () {
    observer = connect();
    writer = connect();
    await runQuery(
      writer,
      'DELETE FROM mvcc_boot.orders WHERE id IN (45000, 45001, 45002, 45003, 45100)'
    );
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (45000, 'lease_a', 1), (45001, 'lease_b', 2)"
    );
  });

  after(async function () {
    await runQuery(
      writer,
      'DELETE FROM mvcc_boot.orders WHERE id IN (45000, 45001, 45002, 45003, 45100)'
    );
    await runQuery(
      writer,
      "DELETE FROM mvcc_boot.pair WHERE a = 45000 AND b = 's'"
    );
    observer.destroy();
    writer.destroy();
  });

  it('a first read in BEGIN adds one lease that later statements reuse and COMMIT removes', async function () {
    const tx = connect();
    try {
      const before = await leaseKeys(observer);
      await runQuery(tx, 'BEGIN');
      await runQuery(tx, 'SELECT name FROM mvcc_boot.orders WHERE id = 45000');
      const added = await newLeasesAfter(observer, before);
      assert.isAtLeast(added.length, 1);

      await runQuery(tx, 'SELECT id FROM mvcc_boot.indexed WHERE id = 1');
      await runQuery(tx, 'SELECT a FROM mvcc_boot.pair WHERE a = 1');
      await runQuery(
        tx,
        'UPDATE mvcc_boot.orders SET qty = 1 WHERE id = 45000'
      );
      await runQuery(tx, 'COMMIT');
      await waitForLeasesGone(observer, added);
    } finally {
      tx.destroy();
    }
  });

  it('a first write in BEGIN adds a lease that ROLLBACK removes and leaves data unchanged', async function () {
    const tx = connect();
    try {
      const before = await leaseKeys(observer);
      await runQuery(tx, 'BEGIN');
      await runQuery(
        tx,
        'UPDATE mvcc_boot.orders SET qty = 50 WHERE id = 45000'
      );
      const added = await newLeasesAfter(observer, before);
      assert.isAtLeast(added.length, 1);

      await runQuery(tx, 'ROLLBACK');
      await waitForLeasesGone(observer, added);

      const rows = await runQuery(
        writer,
        'SELECT qty FROM mvcc_boot.orders WHERE id = 45000'
      );
      assert.equal(Number(rows[0]?.qty), 1);
    } finally {
      tx.destroy();
    }
  });

  it('a write in BEGIN is visible to the session and to others after COMMIT', async function () {
    const tx = connect();
    try {
      await runQuery(tx, 'BEGIN');
      await runQuery(
        tx,
        "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (45002, 'tx_new', 7)"
      );
      const inside = await runQuery(
        tx,
        'SELECT name, qty FROM mvcc_boot.orders WHERE id = 45002'
      );
      assert.equal(inside[0]?.name, 'tx_new');
      await runQuery(tx, 'COMMIT');

      const after = await runQuery(
        writer,
        'SELECT name, qty FROM mvcc_boot.orders WHERE id = 45002'
      );
      assert.equal(after[0]?.name, 'tx_new');
      assert.equal(Number(after[0]?.qty), 7);
    } finally {
      tx.destroy();
    }
  });

  it('a read in BEGIN keeps its snapshot until the transaction ends', async function () {
    const reader = connect();
    try {
      await runQuery(reader, 'BEGIN');
      const first = await runQuery(
        reader,
        'SELECT name FROM mvcc_boot.orders WHERE id = 45001'
      );
      assert.equal(first[0]?.name, 'lease_b');

      await runQuery(
        writer,
        "UPDATE mvcc_boot.orders SET name = 'lease_b2' WHERE id = 45001"
      );

      const during = await runQuery(
        reader,
        'SELECT name FROM mvcc_boot.orders WHERE id = 45001'
      );
      assert.equal(during[0]?.name, 'lease_b');

      await runQuery(reader, 'COMMIT');
      const later = await runQuery(
        reader,
        'SELECT name FROM mvcc_boot.orders WHERE id = 45001'
      );
      assert.equal(later[0]?.name, 'lease_b2');
    } finally {
      reader.destroy();
    }
  });

  it('two open transactions each add a lease and both leases are removed after COMMIT', async function () {
    const txA = connect();
    const txB = connect();
    try {
      const before = await leaseKeys(observer);
      await runQuery(txA, 'BEGIN');
      await runQuery(txA, 'SELECT qty FROM mvcc_boot.orders WHERE id = 45000');
      await runQuery(txB, 'BEGIN');
      await runQuery(txB, 'SELECT qty FROM mvcc_boot.orders WHERE id = 45001');
      const added = await newLeasesAfter(observer, before);
      assert.isAtLeast(added.length, 2);

      await runQuery(txA, 'COMMIT');
      await runQuery(txB, 'COMMIT');
      await waitForLeasesGone(observer, added);
    } finally {
      txA.destroy();
      txB.destroy();
    }
  });

  it('ending a session with an open transaction removes its lease', async function () {
    const tx = connect();
    const before = await leaseKeys(observer);
    await runQuery(tx, 'BEGIN');
    await runQuery(tx, 'SELECT name FROM mvcc_boot.orders WHERE id = 45000');
    const added = await newLeasesAfter(observer, before);
    assert.isAtLeast(added.length, 1);
    tx.destroy();
    await waitForLeasesGone(observer, added);
  });

  it('SELECT FOR UPDATE and FOR SHARE inside BEGIN return correct rows and take one lease', async function () {
    const tx = connect();
    try {
      await runQuery(
        writer,
        "UPDATE mvcc_boot.orders SET name = 'lease_b' WHERE id = 45001"
      );
      const before = await leaseKeys(observer);
      await runQuery(tx, 'BEGIN');
      const locked = await runQuery(
        tx,
        'SELECT name FROM mvcc_boot.orders WHERE id = 45000 FOR UPDATE'
      );
      assert.equal(locked[0]?.name, 'lease_a');
      const shared = await runQuery(
        tx,
        'SELECT name FROM mvcc_boot.orders WHERE id = 45001 FOR SHARE'
      );
      assert.equal(shared[0]?.name, 'lease_b');
      const added = await newLeasesAfter(observer, before);
      assert.isAtLeast(added.length, 1);
      await runQuery(tx, 'COMMIT');
      await waitForLeasesGone(observer, added);
    } finally {
      tx.destroy();
    }
  });

  it('INSERT ... SELECT and UPDATE ... WHERE inside BEGIN see their own writes and roll back cleanly', async function () {
    const tx = connect();
    try {
      await runQuery(tx, 'BEGIN');
      await runQuery(
        tx,
        'INSERT INTO mvcc_boot.orders (id, name, qty) SELECT id + 100, name, qty FROM mvcc_boot.orders WHERE id = 45000'
      );
      await runQuery(
        tx,
        'UPDATE mvcc_boot.orders SET qty = qty + 10 WHERE id = 45100'
      );
      const copied = await runQuery(
        tx,
        'SELECT name, qty FROM mvcc_boot.orders WHERE id = 45100'
      );
      assert.equal(copied[0]?.name, 'lease_a');
      assert.equal(Number(copied[0]?.qty), 11);
      await runQuery(tx, 'ROLLBACK');
    } finally {
      tx.destroy();
    }
  });

  it('autocommit SELECT, INSERT, UPDATE and DELETE add no lease', async function () {
    const before = await leaseKeys(observer);
    await runQuery(
      writer,
      "INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (45003, 'auto', 1)"
    );
    await runQuery(
      writer,
      'SELECT name FROM mvcc_boot.orders WHERE id = 45003'
    );
    await runQuery(
      writer,
      'UPDATE mvcc_boot.orders SET qty = 2 WHERE id = 45003'
    );
    await runQuery(writer, 'DELETE FROM mvcc_boot.orders WHERE id = 45003');
    const added = await newLeasesAfter(observer, before);
    assert.deepEqual(added, []);
  });

  it('BEGIN; SELECT 1; COMMIT adds no lease', async function () {
    const tx = connect();
    try {
      const before = await leaseKeys(observer);
      await runQuery(tx, 'BEGIN');
      const rows = await runQuery(tx, 'SELECT 1 AS one');
      assert.equal(Number(rows[0]?.one), 1);
      await runQuery(tx, 'COMMIT');
      const added = await newLeasesAfter(observer, before);
      assert.deepEqual(added, []);
    } finally {
      tx.destroy();
    }
  });

  it('one explicit transaction over several tables adds at most one lease', async function () {
    const tx = connect();
    try {
      await runQuery(
        writer,
        "DELETE FROM mvcc_boot.pair WHERE a = 45000 AND b = 's'"
      );
      const before = await leaseKeys(observer);
      await runQuery(tx, 'BEGIN');
      await runQuery(tx, 'SELECT name FROM mvcc_boot.orders WHERE id = 45000');
      const afterFirstRead = await newLeasesAfter(observer, before);
      assert.lengthOf(afterFirstRead, 1);

      await runQuery(tx, 'SELECT id FROM mvcc_boot.indexed WHERE id = 1');
      await runQuery(
        tx,
        'SELECT a, b FROM mvcc_boot.pair WHERE a = 1 ORDER BY b'
      );
      await runQuery(
        tx,
        'UPDATE mvcc_boot.orders SET qty = 3 WHERE id = 45000'
      );
      await runQuery(
        tx,
        "INSERT INTO mvcc_boot.pair (a, b, c) VALUES (45000, 's', 1)"
      );
      await runQuery(
        tx,
        "SELECT c FROM mvcc_boot.pair WHERE a = 45000 AND b = 's'"
      );
      await runQuery(tx, 'SELECT qty FROM mvcc_boot.orders WHERE id = 45000');
      await runQuery(tx, 'COMMIT');

      const added = await newLeasesAfter(observer, before);
      assert.isAtMost(added.length, 1);
      await waitForLeasesGone(observer, added);
    } finally {
      tx.destroy();
    }
  });
});
