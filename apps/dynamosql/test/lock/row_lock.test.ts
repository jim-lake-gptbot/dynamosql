import { assert } from 'chai';
import * as DynamoSQL from '../../src/callbacks';
import type { PoolConnection } from '../../src/types';
import { testNamespace } from '../test_namespace';
import { addUnitTest } from '../unit_helper';

type Row = Record<string, unknown>;
type Lib = typeof DynamoSQL;
type Config = Record<string, unknown>;
type Outcome = { rows: Row[] } | { errno: number };
type Finish = 'COMMIT' | 'ROLLBACK';

const NOWAIT = 3572;
const LOCK_WAIT_TIMEOUT = 1205;
const DEADLOCK = 1213;

function run(conn: PoolConnection, sql: string): Promise<Row[]> {
  return new Promise<Row[]>((resolve, reject) => {
    const rows: Row[] = [];
    const q = conn.query(sql, []);
    q.on('result', (row: Row) => {
      rows.push(row);
    });
    q.on('error', reject);
    q.on('end', () => {
      resolve(rows);
    });
  });
}

async function attempt(conn: PoolConnection, sql: string): Promise<Outcome> {
  try {
    return { rows: await run(conn, sql) };
  } catch (err) {
    return { errno: (err as { errno?: number }).errno ?? -1 };
  }
}

function errnoOf(outcome: Outcome): number | null {
  return 'errno' in outcome ? outcome.errno : null;
}

function valuesOf(outcome: Outcome, column: string): number[] {
  if ('errno' in outcome) {
    throw new Error(`statement failed with errno ${outcome.errno}`);
  }
  return outcome.rows.map((row) => Number(row[column]));
}

function startBlocked(conn: PoolConnection, sql: string) {
  const state = { done: false };
  const outcome = attempt(conn, sql).then((result) => {
    state.done = true;
    return result;
  });
  return { outcome, state };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function engineOf(config: Config): string {
  return 'namespace' in config ? 'ENGINE=MEMORY' : 'ENGINE=InnoDB';
}

async function openSession(lib: Lib, config: Config): Promise<PoolConnection> {
  const conn = lib.createConnection(config);
  await run(conn, 'SET SESSION innodb_lock_wait_timeout = 1');
  await run(conn, "SET SESSION transaction_isolation = 'READ-COMMITTED'");
  return conn;
}

async function setup(
  lib: Lib,
  config: Config,
  db: string
): Promise<PoolConnection> {
  const admin = await openSession(lib, config);
  await run(admin, `DROP DATABASE IF EXISTS ${db}`);
  await run(admin, `CREATE DATABASE ${db}`);
  await run(
    admin,
    `CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT, KEY ix_v (v)) ${engineOf(config)}`
  );
  await run(admin, `INSERT INTO ${db}.t VALUES (1, 10), (2, 20), (3, 30)`);
  return admin;
}

async function resetRow(
  admin: PoolConnection,
  db: string,
  id: number,
  v: number
): Promise<void> {
  await run(admin, `DELETE FROM ${db}.t WHERE id = ${id}`);
  await run(admin, `INSERT INTO ${db}.t VALUES (${id}, ${v})`);
}

async function cleanup(
  db: string,
  admin: PoolConnection,
  sessions: PoolConnection[]
): Promise<void> {
  for (const conn of sessions) {
    await run(conn, 'ROLLBACK');
    conn.destroy();
  }
  await run(admin, `DROP DATABASE IF EXISTS ${db}`);
  admin.destroy();
}

async function valueOfRow(
  admin: PoolConnection,
  db: string,
  where: string
): Promise<number[]> {
  return valuesOf(
    await attempt(admin, `SELECT v FROM ${db}.t WHERE ${where}`),
    'v'
  );
}

async function forUpdateBlocks(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_for_update_blocks';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const waiter = await openSession(lib, config);
  const blockers: {
    sql: string;
    reads: boolean;
    after: Record<Finish, number[]>;
  }[] = [
    {
      sql: `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`,
      reads: true,
      after: { COMMIT: [99], ROLLBACK: [10] },
    },
    {
      sql: `SELECT v FROM ${db}.t WHERE id = 1 FOR SHARE`,
      reads: true,
      after: { COMMIT: [99], ROLLBACK: [10] },
    },
    {
      sql: `UPDATE ${db}.t SET v = v + 1 WHERE id = 1`,
      reads: false,
      after: { COMMIT: [100], ROLLBACK: [11] },
    },
    {
      sql: `DELETE FROM ${db}.t WHERE id = 1`,
      reads: false,
      after: { COMMIT: [], ROLLBACK: [] },
    },
  ];
  try {
    for (const finish of ['COMMIT', 'ROLLBACK'] as const) {
      for (const blocker of blockers) {
        await resetRow(admin, db, 1, 10);
        await run(holder, 'START TRANSACTION');
        await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
        const blocked = startBlocked(waiter, blocker.sql);
        await sleep(50);
        assert.isFalse(blocked.state.done, blocker.sql);
        await run(holder, `UPDATE ${db}.t SET v = 99 WHERE id = 1`);
        await run(holder, finish);
        const expected = blocker.after[finish];
        const outcome = await blocked.outcome;
        if (blocker.reads) {
          assert.deepEqual(valuesOf(outcome, 'v'), expected, blocker.sql);
        } else {
          assert.isNull(errnoOf(outcome), blocker.sql);
        }
        assert.deepEqual(
          await valueOfRow(admin, db, 'id = 1'),
          expected,
          `${blocker.sql} after ${finish}`
        );
      }
    }
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function forShareCoexist(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_for_share';
  const admin = await setup(lib, config, db);
  const a = await openSession(lib, config);
  const b = await openSession(lib, config);
  const writer = await openSession(lib, config);
  try {
    await run(a, 'START TRANSACTION');
    assert.deepEqual(
      valuesOf(
        await attempt(a, `SELECT v FROM ${db}.t WHERE id = 1 FOR SHARE`),
        'v'
      ),
      [10]
    );
    await run(b, 'START TRANSACTION');
    assert.deepEqual(
      valuesOf(
        await attempt(b, `SELECT v FROM ${db}.t WHERE id = 1 FOR SHARE`),
        'v'
      ),
      [10]
    );
    const blocked = startBlocked(
      writer,
      `UPDATE ${db}.t SET v = 11 WHERE id = 1`
    );
    await sleep(50);
    assert.isFalse(blocked.state.done);
    await run(a, 'COMMIT');
    await sleep(50);
    assert.isFalse(blocked.state.done);
    await run(b, 'COMMIT');
    assert.isNull(errnoOf(await blocked.outcome));
    assert.deepEqual(await valueOfRow(admin, db, 'id = 1'), [11]);
  } finally {
    await cleanup(db, admin, [a, b, writer]);
  }
}

async function rereadAfterChange(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_reread';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const waiter = await openSession(lib, config);
  const byId = `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`;
  const scenarios = [
    {
      holderLock: `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`,
      holderChange: `UPDATE ${db}.t SET v = 99 WHERE id = 1`,
      waiterRead: byId,
      expected: [99],
    },
    {
      holderLock: `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`,
      holderChange: `DELETE FROM ${db}.t WHERE id = 1`,
      waiterRead: byId,
      expected: [],
    },
    {
      holderLock: `SELECT v FROM ${db}.t WHERE v = 10 FOR UPDATE`,
      holderChange: `UPDATE ${db}.t SET v = 11 WHERE id = 1`,
      waiterRead: `SELECT v FROM ${db}.t WHERE v = 10 FOR UPDATE`,
      expected: [],
    },
  ];
  try {
    for (const scenario of scenarios) {
      await resetRow(admin, db, 1, 10);
      await run(holder, 'START TRANSACTION');
      await run(holder, scenario.holderLock);
      const blocked = startBlocked(waiter, scenario.waiterRead);
      await sleep(50);
      assert.isFalse(blocked.state.done, scenario.waiterRead);
      await run(holder, scenario.holderChange);
      await run(holder, 'COMMIT');
      assert.deepEqual(
        valuesOf(await blocked.outcome, 'v'),
        scenario.expected,
        scenario.holderChange
      );
    }
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function plainSelectNotBlocked(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_plain_read';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const reader = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    assert.deepEqual(
      valuesOf(
        await attempt(reader, `SELECT v FROM ${db}.t WHERE id = 1`),
        'v'
      ),
      [10]
    );
    await run(holder, 'ROLLBACK');
  } finally {
    await cleanup(db, admin, [holder, reader]);
  }
}

async function nowaitScenario(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_nowait';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const waiter = await openSession(lib, config);
  const third = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    assert.equal(
      errnoOf(
        await attempt(
          waiter,
          `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE NOWAIT`
        )
      ),
      NOWAIT
    );
    assert.deepEqual(
      valuesOf(
        await attempt(
          waiter,
          `SELECT v FROM ${db}.t WHERE id = 2 FOR UPDATE NOWAIT`
        ),
        'v'
      ),
      [20]
    );
    await run(holder, 'COMMIT');
    assert.deepEqual(
      valuesOf(
        await attempt(
          third,
          `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE NOWAIT`
        ),
        'v'
      ),
      [10]
    );
  } finally {
    await cleanup(db, admin, [holder, waiter, third]);
  }
}

async function skipLocked(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_skip';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const skipper = await openSession(lib, config);
  const w1 = await openSession(lib, config);
  const w2 = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT id FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    assert.deepEqual(
      valuesOf(
        await attempt(
          skipper,
          `SELECT id FROM ${db}.t ORDER BY id FOR UPDATE SKIP LOCKED`
        ),
        'id'
      ),
      [2, 3]
    );
    assert.deepEqual(
      valuesOf(
        await attempt(
          skipper,
          `SELECT id FROM ${db}.t ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`
        ),
        'id'
      ),
      [2]
    );
    assert.deepEqual(
      valuesOf(
        await attempt(
          skipper,
          `SELECT id FROM ${db}.t WHERE id = 1 FOR UPDATE SKIP LOCKED`
        ),
        'id'
      ),
      []
    );
    await run(holder, 'ROLLBACK');
    await run(w1, 'START TRANSACTION');
    await run(w2, 'START TRANSACTION');
    const queueSql = `SELECT id FROM ${db}.t ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    const [first, second] = await Promise.all([
      attempt(w1, queueSql),
      attempt(w2, queueSql),
    ]);
    assert.deepEqual(
      [valuesOf(first, 'id')[0], valuesOf(second, 'id')[0]].sort(),
      [1, 2]
    );
  } finally {
    await cleanup(db, admin, [holder, skipper, w1, w2]);
  }
}

async function lockWaitTimeout(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_timeout';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const waiter = await openSession(lib, config);
  const third = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    await run(waiter, 'START TRANSACTION');
    assert.deepEqual(
      valuesOf(
        await attempt(waiter, `SELECT v FROM ${db}.t WHERE id = 2 FOR UPDATE`),
        'v'
      ),
      [20]
    );
    assert.equal(
      errnoOf(
        await attempt(waiter, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`)
      ),
      LOCK_WAIT_TIMEOUT
    );
    assert.equal(
      errnoOf(
        await attempt(
          third,
          `SELECT v FROM ${db}.t WHERE id = 2 FOR UPDATE NOWAIT`
        )
      ),
      NOWAIT
    );
    await run(waiter, 'COMMIT');
    await run(holder, 'COMMIT');
  } finally {
    await cleanup(db, admin, [holder, waiter, third]);
  }
}

async function deadlock(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_deadlock';
  const admin = await setup(lib, config, db);
  const a = await openSession(lib, config);
  const b = await openSession(lib, config);
  try {
    await run(a, 'START TRANSACTION');
    await run(a, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    await run(b, 'START TRANSACTION');
    await run(b, `SELECT v FROM ${db}.t WHERE id = 2 FOR UPDATE`);
    const aPending = startBlocked(
      a,
      `SELECT v FROM ${db}.t WHERE id = 2 FOR UPDATE`
    );
    await sleep(50);
    assert.isFalse(aPending.state.done);
    const bPending = startBlocked(
      b,
      `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`
    );
    const [aErrno, bErrno] = [
      errnoOf(await aPending.outcome),
      errnoOf(await bPending.outcome),
    ];
    assert.sameMembers([aErrno, bErrno], [DEADLOCK, null]);
    const [victim, survivor] = aErrno === DEADLOCK ? [a, b] : [b, a];
    await run(victim, 'ROLLBACK');
    await run(survivor, 'COMMIT');
  } finally {
    await cleanup(db, admin, [a, b]);
  }
}

async function autocommitNoLock(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_autocommit';
  const admin = await setup(lib, config, db);
  const a = await openSession(lib, config);
  const b = await openSession(lib, config);
  try {
    assert.deepEqual(
      valuesOf(
        await attempt(a, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`),
        'v'
      ),
      [10]
    );
    assert.deepEqual(
      valuesOf(
        await attempt(
          b,
          `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE NOWAIT`
        ),
        'v'
      ),
      [10]
    );
  } finally {
    await cleanup(db, admin, [a, b]);
  }
}

async function releaseOnRollbackToggleClose(
  lib: Lib,
  config: Config
): Promise<void> {
  const db = 'rl_release';
  const admin = await setup(lib, config, db);
  const probe = await openSession(lib, config);
  const rolled = await openSession(lib, config);
  const toggled = await openSession(lib, config);
  const closed = await openSession(lib, config);
  const nowaitId1 = `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE NOWAIT`;
  try {
    await run(rolled, 'START TRANSACTION');
    await run(rolled, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    await run(rolled, 'ROLLBACK');
    assert.isNull(errnoOf(await attempt(probe, nowaitId1)));

    await run(toggled, 'SET autocommit = 0');
    await run(toggled, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    assert.equal(errnoOf(await attempt(probe, nowaitId1)), NOWAIT);
    await run(toggled, 'SET autocommit = 1');
    assert.isNull(errnoOf(await attempt(probe, nowaitId1)));

    await run(closed, 'START TRANSACTION');
    await run(closed, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    closed.destroy();
    let released = false;
    for (let i = 0; i < 100 && !released; i++) {
      released = errnoOf(await attempt(probe, nowaitId1)) === null;
      if (!released) {
        await sleep(50);
      }
    }
    assert.isTrue(released);
  } finally {
    await cleanup(db, admin, [probe, rolled, toggled]);
  }
}

async function readOnlyReleasesAtCommit(
  lib: Lib,
  config: Config
): Promise<void> {
  const db = 'rl_readonly';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  const nowaitId1 = `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE NOWAIT`;
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    assert.equal(errnoOf(await attempt(probe, nowaitId1)), NOWAIT);
    await run(holder, 'COMMIT');
    assert.isNull(errnoOf(await attempt(probe, nowaitId1)));
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function reentrant(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_reentrant';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 FOR SHARE`);
    await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    await run(holder, `UPDATE ${db}.t SET v = v + 1 WHERE id = 1`);
    assert.equal(
      errnoOf(
        await attempt(
          probe,
          `SELECT v FROM ${db}.t WHERE id = 1 FOR SHARE NOWAIT`
        )
      ),
      NOWAIT
    );
    await run(holder, 'COMMIT');
    assert.deepEqual(
      valuesOf(
        await attempt(
          probe,
          `SELECT v FROM ${db}.t WHERE id = 1 FOR SHARE NOWAIT`
        ),
        'v'
      ),
      [11]
    );
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function differentRows(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_rows';
  const admin = await setup(lib, config, db);
  const a = await openSession(lib, config);
  const b = await openSession(lib, config);
  try {
    await run(a, 'START TRANSACTION');
    await run(a, `SELECT v FROM ${db}.t WHERE id = 1 FOR UPDATE`);
    assert.deepEqual(
      valuesOf(
        await attempt(
          b,
          `SELECT v FROM ${db}.t WHERE id = 2 FOR UPDATE NOWAIT`
        ),
        'v'
      ),
      [20]
    );
    await run(a, `UPDATE ${db}.t SET v = 101 WHERE id = 1`);
    await run(b, 'START TRANSACTION');
    await run(b, `UPDATE ${db}.t SET v = 202 WHERE id = 2`);
    await run(a, 'COMMIT');
    await run(b, 'COMMIT');
    assert.deepEqual(
      valuesOf(
        await attempt(
          admin,
          `SELECT v FROM ${db}.t WHERE id IN (1, 2) ORDER BY id`
        ),
        'v'
      ),
      [101, 202]
    );
  } finally {
    await cleanup(db, admin, [a, b]);
  }
}

async function joinOfUpdateAndShare(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_join';
  const admin = await setup(lib, config, db);
  await run(
    admin,
    `CREATE TABLE ${db}.a (id INT PRIMARY KEY, v INT) ${engineOf(config)}`
  );
  await run(
    admin,
    `CREATE TABLE ${db}.b (id INT PRIMARY KEY, v INT) ${engineOf(config)}`
  );
  await run(admin, `INSERT INTO ${db}.a VALUES (1, 10), (2, 20)`);
  await run(admin, `INSERT INTO ${db}.b VALUES (1, 100), (2, 200)`);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(
      holder,
      `SELECT a.id, b.v FROM ${db}.a a JOIN ${db}.b b ON a.id = b.id FOR UPDATE OF a`
    );
    assert.deepEqual(
      valuesOf(
        await attempt(
          probe,
          `SELECT v FROM ${db}.b WHERE id = 1 FOR UPDATE NOWAIT`
        ),
        'v'
      ),
      [100]
    );
    assert.equal(
      errnoOf(
        await attempt(
          probe,
          `SELECT v FROM ${db}.a WHERE id = 1 FOR UPDATE NOWAIT`
        )
      ),
      NOWAIT
    );
    await run(holder, 'COMMIT');

    await run(holder, 'START TRANSACTION');
    await run(
      holder,
      `SELECT a.id, b.id FROM ${db}.a a JOIN ${db}.b b ON a.id = b.id FOR UPDATE OF a FOR SHARE OF b`
    );
    assert.deepEqual(
      valuesOf(
        await attempt(
          probe,
          `SELECT id FROM ${db}.b WHERE id = 1 FOR SHARE NOWAIT`
        ),
        'id'
      ),
      [1]
    );
    assert.equal(
      errnoOf(
        await attempt(
          probe,
          `SELECT id FROM ${db}.b WHERE id = 1 FOR UPDATE NOWAIT`
        )
      ),
      NOWAIT
    );
    await run(holder, 'COMMIT');
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function setupFive(
  lib: Lib,
  config: Config,
  db: string
): Promise<PoolConnection> {
  const admin = await openSession(lib, config);
  await run(admin, `DROP DATABASE IF EXISTS ${db}`);
  await run(admin, `CREATE DATABASE ${db}`);
  await run(
    admin,
    `CREATE TABLE ${db}.t (id INT PRIMARY KEY, a INT, b INT, KEY ix_a (a)) ${engineOf(config)}`
  );
  await run(
    admin,
    `INSERT INTO ${db}.t VALUES (1, 10, 100), (2, 20, 200), (3, 30, 300), (4, 40, 400), (5, 50, 500)`
  );
  return admin;
}

async function nowaitErrnos(
  probe: PoolConnection,
  db: string
): Promise<(number | null)[]> {
  const errnos: (number | null)[] = [];
  for (const id of [1, 2, 3, 4, 5]) {
    errnos.push(
      errnoOf(
        await attempt(
          probe,
          `SELECT id FROM ${db}.t WHERE id = ${id} FOR UPDATE NOWAIT`
        )
      )
    );
  }
  return errnos;
}

async function holdAndProbe(
  holder: PoolConnection,
  probe: PoolConnection,
  db: string,
  lockSqls: string[],
  expected: (number | null)[]
): Promise<void> {
  await run(holder, 'START TRANSACTION');
  for (const sql of lockSqls) {
    await run(holder, sql);
  }
  assert.deepEqual(
    await nowaitErrnos(probe, db),
    expected,
    lockSqls.join('; ')
  );
  await run(holder, 'ROLLBACK');
}

async function readCommittedRelease(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_rc';
  const admin = await setupFive(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  const skipper = await openSession(lib, config);
  const none: (number | null)[] = [null, null, null, null, null];
  const only3: (number | null)[] = [null, null, NOWAIT, null, null];
  try {
    await run(holder, 'START TRANSACTION');
    assert.deepEqual(
      valuesOf(
        await attempt(
          holder,
          `SELECT id FROM ${db}.t WHERE b = 300 FOR UPDATE`
        ),
        'id'
      ),
      [3]
    );
    assert.deepEqual(
      valuesOf(
        await attempt(
          skipper,
          `SELECT id FROM ${db}.t ORDER BY id FOR UPDATE SKIP LOCKED`
        ),
        'id'
      ),
      [1, 2, 4, 5]
    );
    assert.deepEqual(await nowaitErrnos(probe, db), only3);
    await run(holder, 'ROLLBACK');

    await holdAndProbe(
      holder,
      probe,
      db,
      [`SELECT id FROM ${db}.t WHERE b = 300 FOR UPDATE`],
      only3
    );
    await holdAndProbe(
      holder,
      probe,
      db,
      [`UPDATE ${db}.t SET b = b WHERE b = 300`],
      only3
    );
    await holdAndProbe(
      holder,
      probe,
      db,
      [`DELETE FROM ${db}.t WHERE b = 300`],
      only3
    );
    await holdAndProbe(
      holder,
      probe,
      db,
      [`SELECT id FROM ${db}.t WHERE b = 300 FOR SHARE`],
      only3
    );
    await holdAndProbe(
      holder,
      probe,
      db,
      [`SELECT id FROM ${db}.t WHERE b = 999 FOR UPDATE`],
      none
    );
    await holdAndProbe(
      holder,
      probe,
      db,
      [`SELECT id FROM ${db}.t WHERE b > 100 LIMIT 2 FOR UPDATE`],
      [null, NOWAIT, NOWAIT, null, null]
    );
    await holdAndProbe(
      holder,
      probe,
      db,
      [`SELECT id FROM ${db}.t WHERE b >= 200 LIMIT 1 OFFSET 2 FOR UPDATE`],
      [null, null, null, NOWAIT, null]
    );
    await run(skipper, 'START TRANSACTION');
    await run(skipper, `SELECT id FROM ${db}.t WHERE id = 2 FOR UPDATE`);
    await run(holder, 'START TRANSACTION');
    assert.deepEqual(
      valuesOf(
        await attempt(
          holder,
          `SELECT id FROM ${db}.t WHERE b >= 100 ORDER BY id LIMIT 2 OFFSET 1 FOR UPDATE SKIP LOCKED`
        ),
        'id'
      ),
      [3, 4]
    );
    await run(skipper, 'ROLLBACK');
    assert.deepEqual(await nowaitErrnos(probe, db), [
      null,
      null,
      NOWAIT,
      NOWAIT,
      null,
    ]);
    await run(holder, 'ROLLBACK');
    await holdAndProbe(
      holder,
      probe,
      db,
      [
        `SELECT id FROM ${db}.t WHERE id = 1 FOR UPDATE`,
        `SELECT id FROM ${db}.t WHERE b = 300 FOR UPDATE`,
      ],
      [NOWAIT, null, NOWAIT, null, null]
    );
  } finally {
    await cleanup(db, admin, [holder, probe, skipper]);
  }
}

type Table = 't' | 'u' | 'g';

const ROW_IDS: Record<Table, number[]> = {
  t: [1, 2, 3, 4, 5],
  u: [1, 2, 3, 4],
  g: [1, 2, 3, 4, 5],
};

async function setupTables(
  lib: Lib,
  config: Config,
  db: string
): Promise<PoolConnection> {
  const admin = await setupFive(lib, config, db);
  await run(
    admin,
    `CREATE TABLE ${db}.u (id INT PRIMARY KEY, t_id INT, c INT) ${engineOf(config)}`
  );
  await run(
    admin,
    `INSERT INTO ${db}.u VALUES (1, 1, 1), (2, 2, 2), (3, 3, 3), (4, 4, 4)`
  );
  await run(
    admin,
    `CREATE TABLE ${db}.g (id INT PRIMARY KEY, grp INT, v INT) ${engineOf(config)}`
  );
  await run(
    admin,
    `INSERT INTO ${db}.g VALUES (1, 1, 10), (2, 1, 20), (3, 2, 30), (4, 2, 40), (5, 3, 50)`
  );
  return admin;
}

async function expectLocked(
  holder: PoolConnection,
  probe: PoolConnection,
  db: string,
  lockSql: string,
  locked: Partial<Record<Table, number[]>>
): Promise<void> {
  await run(holder, 'START TRANSACTION');
  await run(holder, lockSql);
  for (const table of Object.keys(ROW_IDS) as Table[]) {
    const ids = ROW_IDS[table];
    const held = locked[table] ?? [];
    const expected: (number | null)[] = [];
    const actual: (number | null)[] = [];
    for (const id of ids) {
      expected.push(held.includes(id) ? NOWAIT : null);
      actual.push(
        errnoOf(
          await attempt(
            probe,
            `SELECT id FROM ${db}.${table} WHERE id = ${id} FOR UPDATE NOWAIT`
          )
        )
      );
    }
    assert.deepEqual(actual, expected, `${lockSql} (${table})`);
  }
  await run(holder, 'ROLLBACK');
}

function pairsOf(
  outcome: Outcome,
  left: string,
  right: string
): [number, number][] {
  if ('errno' in outcome) {
    throw new Error(`statement failed with errno ${outcome.errno}`);
  }
  return outcome.rows
    .map((row): [number, number] => [Number(row[left]), Number(row[right])])
    .sort(([x], [y]) => x - y);
}

async function aggregateLocks(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_agg';
  const admin = await setupTables(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  try {
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT DISTINCT a FROM ${db}.t WHERE b >= 300 FOR UPDATE`,
      { t: [3, 4, 5] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT grp, SUM(v) FROM ${db}.g WHERE v >= 20 GROUP BY grp FOR UPDATE`,
      { g: [2, 3, 4, 5] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT grp, SUM(v) AS s FROM ${db}.g WHERE v >= 20 GROUP BY grp HAVING s > 50 FOR UPDATE`,
      { g: [2, 3, 4, 5] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT COUNT(*) FROM ${db}.t WHERE b >= 300 FOR UPDATE`,
      { t: [3, 4, 5] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT MAX(b) FROM ${db}.t WHERE b < 400 FOR UPDATE`,
      { t: [1, 2, 3] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT id, SUM(v) OVER (PARTITION BY grp) AS s FROM ${db}.g WHERE v >= 20 FOR UPDATE`,
      { g: [2, 3, 4, 5] }
    );
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function skipLockedGrouping(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_skip_group';
  const admin = await setupTables(lib, config, db);
  const blocker = await openSession(lib, config);
  const skipper = await openSession(lib, config);
  try {
    await run(blocker, 'START TRANSACTION');
    await run(blocker, `SELECT id FROM ${db}.g WHERE id = 2 FOR UPDATE`);
    assert.deepEqual(
      pairsOf(
        await attempt(
          skipper,
          `SELECT grp, SUM(v) AS s FROM ${db}.g GROUP BY grp FOR UPDATE SKIP LOCKED`
        ),
        'grp',
        's'
      ),
      [
        [1, 10],
        [2, 70],
        [3, 50],
      ]
    );
    await run(blocker, 'ROLLBACK');

    await run(blocker, 'START TRANSACTION');
    await run(blocker, `SELECT id FROM ${db}.g WHERE id IN (1, 2) FOR UPDATE`);
    assert.deepEqual(
      valuesOf(
        await attempt(
          skipper,
          `SELECT DISTINCT grp FROM ${db}.g FOR UPDATE SKIP LOCKED`
        ),
        'grp'
      ).sort((x, y) => x - y),
      [2, 3]
    );
    await run(blocker, 'ROLLBACK');

    await run(blocker, 'START TRANSACTION');
    await run(blocker, `SELECT id FROM ${db}.g WHERE id = 3 FOR UPDATE`);
    assert.deepEqual(
      pairsOf(
        await attempt(
          skipper,
          `SELECT id, SUM(v) OVER (PARTITION BY grp) AS s FROM ${db}.g WHERE v >= 20 FOR UPDATE SKIP LOCKED`
        ),
        'id',
        's'
      ),
      [
        [2, 20],
        [4, 40],
        [5, 50],
      ]
    );
    await run(blocker, 'ROLLBACK');
  } finally {
    await cleanup(db, admin, [blocker, skipper]);
  }
}

async function unionCteDerivedLocks(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_compose';
  const admin = await setupTables(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  try {
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT id FROM ${db}.t WHERE b = 200 UNION SELECT t_id FROM ${db}.u WHERE c = 4 FOR UPDATE`,
      { u: [4] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `(SELECT id FROM ${db}.t WHERE b = 200 FOR UPDATE) UNION (SELECT t_id FROM ${db}.u WHERE c = 4 FOR UPDATE)`,
      { t: [2], u: [4] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT * FROM (SELECT * FROM ${db}.t WHERE b >= 300) d WHERE d.b < 500 FOR UPDATE`,
      {}
    );
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function subqueryLocks(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_subquery';
  const admin = await setupTables(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  try {
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT * FROM ${db}.t WHERE id IN (SELECT t_id FROM ${db}.u WHERE c >= 3) FOR UPDATE`,
      { t: [3, 4] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT * FROM ${db}.t WHERE EXISTS (SELECT 1 FROM ${db}.u WHERE c = 2) FOR UPDATE`,
      { t: [1, 2, 3, 4, 5] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT * FROM ${db}.t WHERE b = (SELECT MAX(c) * 100 FROM ${db}.u) FOR UPDATE`,
      { t: [4] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT * FROM ${db}.t WHERE id IN (SELECT t_id FROM ${db}.u WHERE c >= 3 FOR UPDATE)`,
      { u: [3, 4] }
    );
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function dmlLocks(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_dml';
  const admin = await setupTables(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  try {
    await expectLocked(
      holder,
      probe,
      db,
      `UPDATE ${db}.t t JOIN ${db}.u u ON u.t_id = t.id SET t.a = t.a WHERE u.c = 2`,
      { t: [2], u: [2] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `DELETE ${db}.t FROM ${db}.t JOIN ${db}.u u ON u.t_id = ${db}.t.id WHERE u.c = 2`,
      { t: [2], u: [2] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `DELETE FROM ${db}.t WHERE id IN (SELECT t_id FROM ${db}.u WHERE c = 2)`,
      { t: [2], u: [2] }
    );
    await expectLocked(
      holder,
      probe,
      db,
      `INSERT INTO ${db}.u (id, t_id, c) SELECT 100 + id, id, 0 FROM ${db}.t WHERE b = 300`,
      {}
    );
    await run(holder, 'START TRANSACTION');
    await run(
      holder,
      `INSERT INTO ${db}.u (id, t_id, c) SELECT 100 + id, id, 0 FROM ${db}.t WHERE b = 300`
    );
    const blocked = startBlocked(
      probe,
      `INSERT INTO ${db}.u VALUES (103, 3, 0)`
    );
    await sleep(50);
    assert.isFalse(blocked.state.done, 'insert of the new row waits');
    await run(holder, 'ROLLBACK');
    assert.isNull(errnoOf(await blocked.outcome));
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function leftJoinLocks(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_left';
  const admin = await setupTables(lib, config, db);
  const holder = await openSession(lib, config);
  const probe = await openSession(lib, config);
  try {
    await expectLocked(
      holder,
      probe,
      db,
      `SELECT t.id, u.id FROM ${db}.t t LEFT JOIN ${db}.u u ON u.t_id = t.id AND u.c = 99 WHERE t.b <= 300 FOR UPDATE`,
      { t: [1, 2, 3] }
    );
  } finally {
    await cleanup(db, admin, [holder, probe]);
  }
}

async function ddlWaitsForRowLocks(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_ddl_waits';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const ddl = await openSession(lib, config);
  const changes = [
    `DROP TABLE ${db}.t`,
    `ALTER TABLE ${db}.t ADD COLUMN w INT`,
  ];
  try {
    for (const lock of ['FOR UPDATE', 'FOR SHARE']) {
      for (const change of changes) {
        await run(admin, `DROP TABLE IF EXISTS ${db}.t`);
        await run(
          admin,
          `CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ${engineOf(config)}`
        );
        await run(admin, `INSERT INTO ${db}.t VALUES (1, 10)`);
        await run(holder, 'START TRANSACTION');
        await run(holder, `SELECT v FROM ${db}.t WHERE id = 1 ${lock}`);
        const blocked = startBlocked(ddl, change);
        await sleep(50);
        assert.isFalse(blocked.state.done, `${change} after ${lock}`);
        await run(holder, 'COMMIT');
        assert.isNull(
          errnoOf(await blocked.outcome),
          `${change} after ${lock}`
        );
      }
    }
  } finally {
    await cleanup(db, admin, [holder, ddl]);
  }
}

async function unlockedReadRace(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_race';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const waiter = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `UPDATE ${db}.t SET v = 2 WHERE id = 1`);
    await run(waiter, 'START TRANSACTION');
    const blocked = startBlocked(
      waiter,
      `SELECT id, v FROM ${db}.t WHERE id = 1 AND SLEEP(0.2) = 0 FOR UPDATE`
    );
    await sleep(50);
    await run(holder, 'COMMIT');
    assert.deepEqual(valuesOf(await blocked.outcome, 'v'), [2]);
    await run(waiter, 'COMMIT');
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function unlockedUpdateRace(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_race_update';
  const admin = await setup(lib, config, db);
  const holder = await openSession(lib, config);
  const waiter = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `UPDATE ${db}.t SET v = 2 WHERE id = 1`);
    await run(waiter, 'START TRANSACTION');
    const blocked = startBlocked(
      waiter,
      `UPDATE ${db}.t SET v = v + 1 WHERE id = 1 AND SLEEP(0.2) = 0`
    );
    await sleep(50);
    await run(holder, 'COMMIT');
    assert.isNull(errnoOf(await blocked.outcome), 'UPDATE after race');
    await run(waiter, 'COMMIT');
    assert.deepEqual(await valueOfRow(admin, db, 'id = 1'), [3]);
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function ddlWaitsForJoinedShare(lib: Lib, config: Config): Promise<void> {
  const db = 'rl_ddl_join';
  const admin = await setup(lib, config, db);
  await run(
    admin,
    `CREATE TABLE ${db}.u (id INT PRIMARY KEY, t_id INT, c INT) ${engineOf(config)}`
  );
  await run(admin, `INSERT INTO ${db}.u VALUES (1, 1, 2), (2, 2, 1)`);
  const holder = await openSession(lib, config);
  const ddl = await openSession(lib, config);
  try {
    await run(holder, 'START TRANSACTION');
    await run(
      holder,
      `UPDATE ${db}.t JOIN ${db}.u ON t.id = u.t_id SET t.v = t.v WHERE u.c = 2`
    );
    const blocked = startBlocked(ddl, `ALTER TABLE ${db}.u ADD COLUMN z INT`);
    await sleep(50);
    assert.isFalse(blocked.state.done, 'ALTER TABLE u after joined UPDATE');
    await run(holder, 'COMMIT');
    assert.isNull(errnoOf(await blocked.outcome), 'ALTER TABLE u after COMMIT');
  } finally {
    await cleanup(db, admin, [holder, ddl]);
  }
}

const scenarios: {
  name: string;
  run: (lib: Lib, config: Config) => Promise<void>;
}[] = [
  {
    name: 'FOR UPDATE blocks FOR UPDATE, FOR SHARE, UPDATE and DELETE on the same row',
    run: forUpdateBlocks,
  },
  {
    name: 'FOR SHARE locks coexist and block UPDATE until every share holder commits',
    run: forShareCoexist,
  },
  {
    name: 'blocked FOR UPDATE rereads the row after the holder changes it',
    run: rereadAfterChange,
  },
  {
    name: 'DROP TABLE and ALTER TABLE wait for row locks held by another transaction, and proceed after COMMIT',
    run: ddlWaitsForRowLocks,
  },
  {
    name: 'an unlocked read that races a COMMIT is redone under the lock, for SELECT FOR UPDATE',
    run: unlockedReadRace,
  },
  {
    name: 'an UPDATE that races a COMMIT is redone under the lock and keeps the holder change',
    run: unlockedUpdateRace,
  },
  {
    name: 'ALTER TABLE waits for share locks taken by an UPDATE ... JOIN on the altered table',
    run: ddlWaitsForJoinedShare,
  },
  {
    name: 'FOR UPDATE does not block a plain SELECT in another session',
    run: plainSelectNotBlocked,
  },
  {
    name: 'NOWAIT fails on a locked row and succeeds on an unlocked row',
    run: nowaitScenario,
  },
  {
    name: 'SKIP LOCKED skips locked rows, honors LIMIT, and returns nothing for a locked PK',
    run: skipLocked,
  },
  {
    name: 'a lock wait timeout gives 1205 and keeps the waiting transaction open',
    run: lockWaitTimeout,
  },
  {
    name: 'a deadlock fails exactly one pending request with 1213',
    run: deadlock,
  },
  {
    name: 'an autocommit locking read holds no lock after the statement',
    run: autocommitNoLock,
  },
  {
    name: 'locks are released on ROLLBACK, on SET autocommit = 1, and on connection close',
    run: releaseOnRollbackToggleClose,
  },
  {
    name: 'a read-only locking transaction releases its locks at COMMIT',
    run: readOnlyReleasesAtCommit,
  },
  {
    name: 'FOR SHARE, FOR UPDATE and UPDATE on one row in one transaction all succeed',
    run: reentrant,
  },
  {
    name: 'locks on different rows do not block each other',
    run: differentRows,
  },
  {
    name: 'FOR UPDATE OF and FOR SHARE OF lock only the named table in a join',
    run: joinOfUpdateAndShare,
  },
  {
    name: 'READ-COMMITTED keeps only matching rows locked and keeps locks held before the statement',
    run: readCommittedRelease,
  },
  {
    name: 'GROUP BY, HAVING, DISTINCT, aggregates and window functions lock every WHERE-matching row',
    run: aggregateLocks,
  },
  {
    name: 'SKIP LOCKED drops locked rows before GROUP BY, DISTINCT and window functions see them',
    run: skipLockedGrouping,
  },
  {
    name: 'a trailing FOR UPDATE on UNION locks only the last SELECT, and CTEs and derived tables lock nothing',
    run: unionCteDerivedLocks,
  },
  {
    name: 'subqueries in WHERE lock the rows they reach, and a locking clause inside a subquery locks only its rows',
    run: subqueryLocks,
  },
  {
    name: 'multi-table UPDATE and DELETE lock the target rows X and the other table rows S, and INSERT ... SELECT locks only new rows',
    run: dmlLocks,
  },
  {
    name: 'a LEFT JOIN with no partner locks the outer row and no inner row',
    run: leftJoinLocks,
  },
];

describe('Record locks on primary key and unique equality', function () {
  this.timeout(15000);

  addUnitTest('row lock scenarios run concurrently', async (lib, config) => {
    const settled = await Promise.allSettled(
      scenarios.map((scenario) =>
        scenario.run(lib, config).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(`${scenario.name}: ${message}`);
        })
      )
    );
    const failures = settled.flatMap((result) => {
      if (result.status === 'fulfilled') {
        return [];
      }
      return result.reason instanceof Error
        ? [result.reason.message]
        : [String(result.reason)];
    });
    if (failures.length > 0) {
      throw new Error(
        `${failures.length} of ${scenarios.length} row lock scenarios failed:\n${failures.join('\n')}`
      );
    }
  });
});

const RULE_CONFIG = {
  namespace: testNamespace(),
  decimalNumbers: true,
  dynamoDBClientConfig: process.env.DYNAMO_NULL === '1' ? null : undefined,
};

async function ruleSetup(db: string): Promise<PoolConnection> {
  const admin = await openSession(DynamoSQL, RULE_CONFIG);
  await run(admin, `DROP DATABASE IF EXISTS ${db}`);
  await run(admin, `CREATE DATABASE ${db}`);
  await run(
    admin,
    `CREATE TABLE ${db}.t (id INT PRIMARY KEY, a INT, b INT) ENGINE=MEMORY`
  );
  await run(
    admin,
    `INSERT INTO ${db}.t VALUES (1, 10, 100), (2, 20, 200), (3, 30, 300), (4, 40, 400), (5, 50, 500)`
  );
  await run(
    admin,
    `CREATE TABLE ${db}.u (id INT PRIMARY KEY, t_id INT, c INT) ENGINE=MEMORY`
  );
  await run(
    admin,
    `INSERT INTO ${db}.u VALUES (1, 1, 1), (2, 2, 2), (3, 3, 3), (4, 4, 4)`
  );
  return admin;
}

async function lockedIds(
  db: string,
  table: string,
  ids: number[]
): Promise<number[]> {
  const probe = await openSession(DynamoSQL, RULE_CONFIG);
  try {
    const locked: number[] = [];
    for (const id of ids) {
      await run(probe, 'START TRANSACTION');
      const outcome = await attempt(
        probe,
        `SELECT id FROM ${db}.${table} WHERE id = ${id} FOR UPDATE NOWAIT`
      );
      await run(probe, 'ROLLBACK');
      if (errnoOf(outcome) === NOWAIT) {
        locked.push(id);
      }
    }
    return locked;
  } finally {
    probe.destroy();
  }
}

async function nonMatchingRowDoesNotBlock(): Promise<void> {
  const db = 'rl_rule_nomatch';
  const admin = await ruleSetup(db);
  const holder = await openSession(DynamoSQL, RULE_CONFIG);
  const waiter = await openSession(DynamoSQL, RULE_CONFIG);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT id FROM ${db}.t WHERE id = 3 FOR UPDATE`);
    const statements: [string, string][] = [
      [`SELECT id FROM ${db}.t WHERE b = 200 FOR UPDATE`, 'id'],
      [`SELECT id FROM ${db}.t WHERE b = 200 FOR SHARE`, 'id'],
      [
        `SELECT t.id FROM ${db}.t JOIN ${db}.u ON u.t_id = t.id WHERE u.c = 2 FOR UPDATE`,
        'id',
      ],
    ];
    for (const [sql, column] of statements) {
      await run(waiter, 'START TRANSACTION');
      const pending = startBlocked(waiter, sql);
      await sleep(50);
      assert.isTrue(
        pending.state.done,
        `${sql} waited on a row that fails its WHERE`
      );
      assert.deepEqual(valuesOf(await pending.outcome, column), [2], sql);
      await run(waiter, 'ROLLBACK');
    }
    await run(waiter, 'START TRANSACTION');
    const deleting = startBlocked(waiter, `DELETE FROM ${db}.t WHERE b = 200`);
    await sleep(50);
    assert.isTrue(
      deleting.state.done,
      'DELETE waited on a row that fails its WHERE'
    );
    assert.isNull(errnoOf(await deleting.outcome));
    await run(waiter, 'ROLLBACK');
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function waitReruns(): Promise<void> {
  const db = 'rl_rule_rerun';
  const admin = await ruleSetup(db);
  const holder = await openSession(DynamoSQL, RULE_CONFIG);
  const waiter = await openSession(DynamoSQL, RULE_CONFIG);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `UPDATE ${db}.t SET b = 50 WHERE id = 2`);
    await run(waiter, 'START TRANSACTION');
    const pending = startBlocked(
      waiter,
      `SELECT id, b FROM ${db}.t WHERE b >= 200 ORDER BY b LIMIT 1 FOR UPDATE`
    );
    await sleep(50);
    assert.isFalse(pending.state.done);
    await run(holder, 'COMMIT');
    const outcome = await pending.outcome;
    assert.deepEqual(valuesOf(outcome, 'id'), [3]);
    assert.deepEqual(await lockedIds(db, 't', [1, 2, 3, 4, 5]), [3]);
    await run(waiter, 'COMMIT');
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function failedNowaitReleases(): Promise<void> {
  const db = 'rl_rule_nowait';
  const admin = await ruleSetup(db);
  const holder = await openSession(DynamoSQL, RULE_CONFIG);
  const waiter = await openSession(DynamoSQL, RULE_CONFIG);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT id FROM ${db}.t WHERE id = 4 FOR UPDATE`);
    await run(waiter, 'START TRANSACTION');
    await run(waiter, `SELECT id FROM ${db}.t WHERE id = 5 FOR UPDATE`);
    const outcome = await attempt(
      waiter,
      `SELECT id FROM ${db}.t ORDER BY id FOR UPDATE NOWAIT`
    );
    assert.equal(errnoOf(outcome), NOWAIT);
    assert.deepEqual(await lockedIds(db, 't', [1, 2, 3, 4, 5]), [4, 5]);
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function twoTableWait(): Promise<void> {
  const db = 'rl_rule_two_table';
  const admin = await ruleSetup(db);
  const holder = await openSession(DynamoSQL, RULE_CONFIG);
  const waiter = await openSession(DynamoSQL, RULE_CONFIG);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `UPDATE ${db}.u SET c = 9 WHERE id = 2`);
    await run(waiter, 'START TRANSACTION');
    const pending = startBlocked(
      waiter,
      `SELECT t.id FROM ${db}.t JOIN ${db}.u ON u.t_id = t.id WHERE t.b <= 300 FOR UPDATE OF t FOR SHARE OF u`
    );
    await sleep(50);
    assert.isFalse(pending.state.done);
    assert.deepEqual(
      await lockedIds(db, 't', [1, 2, 3, 4, 5]),
      [],
      'waiting statement holds no locks'
    );
    await run(holder, 'COMMIT');
    assert.deepEqual(valuesOf(await pending.outcome, 'id'), [1, 2, 3]);
    assert.deepEqual(await lockedIds(db, 't', [1, 2, 3, 4, 5]), [1, 2, 3]);
    await run(waiter, 'COMMIT');
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function waitReturnsUnchangedRow(): Promise<void> {
  const db = 'rl_rule_unchanged';
  const admin = await ruleSetup(db);
  const holder = await openSession(DynamoSQL, RULE_CONFIG);
  const waiter = await openSession(DynamoSQL, RULE_CONFIG);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT id FROM ${db}.t WHERE id = 2 FOR UPDATE`);
    await run(waiter, 'START TRANSACTION');
    const pending = startBlocked(
      waiter,
      `SELECT id, b FROM ${db}.t WHERE id = 2 FOR UPDATE`
    );
    await sleep(50);
    assert.isFalse(pending.state.done);
    await run(holder, 'COMMIT');
    assert.deepEqual(valuesOf(await pending.outcome, 'b'), [200]);
    assert.deepEqual(await lockedIds(db, 't', [2]), [2]);
    await run(waiter, 'COMMIT');
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

async function waitRereadsChangedRow(): Promise<void> {
  const db = 'rl_rule_changed';
  const admin = await ruleSetup(db);
  const holder = await openSession(DynamoSQL, RULE_CONFIG);
  const waiter = await openSession(DynamoSQL, RULE_CONFIG);
  try {
    await run(holder, 'START TRANSACTION');
    await run(holder, `SELECT id FROM ${db}.t WHERE id = 2 FOR UPDATE`);
    await run(holder, `UPDATE ${db}.t SET b = 999 WHERE id = 2`);
    await run(waiter, 'START TRANSACTION');
    const pending = startBlocked(
      waiter,
      `SELECT id FROM ${db}.t WHERE b = 200 FOR UPDATE`
    );
    await sleep(50);
    assert.isFalse(pending.state.done);
    await run(holder, 'COMMIT');
    assert.deepEqual(valuesOf(await pending.outcome, 'id'), []);
    assert.deepEqual(await lockedIds(db, 't', [2]), []);
    await run(waiter, 'COMMIT');
  } finally {
    await cleanup(db, admin, [holder, waiter]);
  }
}

describe('Row lock rule where DynamoSQL deliberately differs from InnoDB', function () {
  this.timeout(15000);

  it(
    'a locked row that fails the WHERE blocks no FOR UPDATE, FOR SHARE, join, or DELETE',
    nonMatchingRowDoesNotBlock
  );
  it(
    'a wait-mode locking read re-runs after the wait and keeps only its result rows locked',
    waitReruns
  );
  it(
    'a wait-mode locking read keeps a waited-on row that the holder did not change',
    waitReturnsUnchangedRow
  );
  it(
    'a wait-mode locking read re-reads a waited-on row that the holder changed',
    waitRereadsChangedRow
  );
  it(
    'a failed NOWAIT statement releases the locks it took and keeps earlier ones',
    failedNowaitReleases
  );
  it(
    'a wait-mode read locks every table at once, holding nothing while it waits',
    twoTableWait
  );
});
