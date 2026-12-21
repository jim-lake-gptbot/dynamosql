import { assert } from 'chai';
import { zstdDecompressSync } from 'node:zlib';
import { setTimeout } from 'node:timers/promises';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { MVCC_TABLES, readAttr } from '../../src/lib/engine/mvcc/storage';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';
import type { SchemaCatalog } from '@dynamodb/mvcc-types';

const DB = 'mvcc_ddl_concurrent';
const DROP_DB = 'mvcc_ddl_concurrent_drop';
const DOMAIN = '__dynamosql_default';

type Conn = Session;

function runQuery(conn: Conn, sql: string): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: Record<string, unknown>) => rows.push(row));
    q.on('end', () => resolve(rows));
  });
}

async function errorCode(conn: Conn, sql: string): Promise<unknown> {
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

function requireItem(item: ItemRecord | undefined, what: string): ItemRecord {
  if (item === undefined) {
    throw new Error(`no row for ${what}`);
  }
  return item;
}

function decodeZstdJson(bytes: Uint8Array): unknown {
  return JSON.parse(zstdDecompressSync(bytes).toString('utf8'));
}

function settledNames(results: PromiseSettledResult<unknown>[]): {
  fulfilled: number;
  rejected: PromiseRejectedResult[];
} {
  const rejected = results.filter(
    (r): r is PromiseRejectedResult => r.status === 'rejected'
  );
  return { fulfilled: results.length - rejected.length, rejected };
}

describe('mvcc concurrent DDL', function () {
  this.timeout(120000);
  const namespace = testNamespace();
  const dynamo = createDynamoDB({ namespace, region: process.env.AWS_REGION });
  const signal = new AbortController().signal;
  let conn: Conn;

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = DynamoSQL.createConnection({ namespace }) as Session;
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DROP_DB}`);
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DROP_DB}`);
  });

  after(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    try {
      await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
      await runQuery(conn, `DROP DATABASE IF EXISTS ${DROP_DB}`);
    } finally {
      conn.destroy();
    }
  });

  async function readCatalog(): Promise<SchemaCatalog> {
    const state = await stateRow();
    const schemaId = num(state, 'schema_id');
    const schema = requireItem(
      await dynamo.getItem(
        {
          table: MVCC_TABLES.schema,
          key: { tx_domain: { S: DOMAIN }, schema_id: { N: String(schemaId) } },
          consistent: true,
        },
        signal
      ),
      `schema ${schemaId}`
    );
    return decodeZstdJson(
      readAttr(schema, 'schema', 'payload_zstd', 'B')
    ) as SchemaCatalog;
  }

  async function stateRow(): Promise<ItemRecord> {
    return requireItem(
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

  async function headTxId(): Promise<number> {
    return num(await stateRow(), 'head_tx_id');
  }

  async function txRecord(tx: number): Promise<ItemRecord> {
    return requireItem(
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

  async function chainFrom(head: number, stopAt: number): Promise<number[]> {
    const txs: number[] = [];
    let cursor = head;
    while (cursor !== stopAt) {
      assert.notEqual(cursor, 0, 'chain reached genesis before the stop tx');
      txs.push(cursor);
      cursor = num(await txRecord(cursor), 'parent_tx_id');
    }
    return txs;
  }

  async function catalogTableNames(database: string): Promise<string[]> {
    const catalog = await readCatalog();
    return (
      catalog.databases
        .find((d) => d.name === database)
        ?.tables.map((t) => t.name) ?? []
    );
  }

  async function catalogPhysicalNames(): Promise<Set<string>> {
    const catalog = await readCatalog();
    const names = new Set<string>();
    for (const db of catalog.databases) {
      for (const table of db.tables) {
        names.add(`_${table.dynamodb_table}`);
        for (const index of table.indexes) {
          if ('index_uuid' in index) {
            names.add(`_${index.dynamodb_table}`);
          }
        }
      }
    }
    return names;
  }

  async function orphanPhysicalTables(before: Set<string>): Promise<string[]> {
    const referenced = await catalogPhysicalNames();
    const current = await dynamo.getTableList(signal);
    const orphans: string[] = [];
    for (const name of current) {
      if (name.startsWith('_') && !before.has(name) && !referenced.has(name)) {
        const desc = await dynamo.getTable(name, signal);
        if (desc.Table?.TableStatus !== 'DELETING') {
          orphans.push(name);
        }
      }
    }
    return orphans;
  }

  async function waitForNoOrphans(before: Set<string>): Promise<void> {
    let orphans: string[] = [];
    for (let i = 0; i < 240; i++) {
      orphans = await orphanPhysicalTables(before);
      if (orphans.length === 0) {
        return;
      }
      await setTimeout(250);
    }
    throw new Error(`orphan physical tables remain: ${orphans.join(', ')}`);
  }

  async function namespaceTables(): Promise<Set<string>> {
    return new Set(await dynamo.getTableList(signal));
  }

  async function freshCount(sql: string): Promise<unknown> {
    const session = DynamoSQL.createConnection({ namespace }) as Session;
    try {
      return await errorCode(session, sql);
    } finally {
      session.destroy();
    }
  }

  it('concurrent CREATE TABLE of two different tables from two sessions both succeed and form a linear chain', async function () {
    const prevHead = await headTxId();
    const sessions = [
      DynamoSQL.createConnection({ namespace }) as Session,
      DynamoSQL.createConnection({ namespace }) as Session,
    ];
    try {
      const results = await Promise.allSettled([
        runQuery(
          sessions[0] as Session,
          `CREATE TABLE ${DB}.cc_a (v INT) ENGINE=mvcc`
        ),
        runQuery(
          sessions[1] as Session,
          `CREATE TABLE ${DB}.cc_b (v INT) ENGINE=mvcc`
        ),
      ]);
      const { rejected } = settledNames(results);
      assert.lengthOf(
        rejected,
        0,
        rejected.map((r) => String(r.reason)).join('; ')
      );
    } finally {
      for (const s of sessions) {
        s.destroy();
      }
    }
    const names = await catalogTableNames(DB);
    assert.include(names, 'cc_a');
    assert.include(names, 'cc_b');
    assert.equal(await freshCount(`SELECT COUNT(*) FROM ${DB}.cc_a`), null);
    assert.equal(await freshCount(`SELECT COUNT(*) FROM ${DB}.cc_b`), null);

    const head = await headTxId();
    const chain = await chainFrom(head, prevHead);
    assert.lengthOf(chain, 2);
    assert.equal(new Set(chain).size, 2);
    const kinds: string[] = [];
    for (const tx of chain) {
      const payload = decodeZstdJson(
        readAttr(await txRecord(tx), 'tx', 'payload_zstd', 'B')
      ) as { changes: { kind: string }[] };
      kinds.push(...payload.changes.map((c) => c.kind));
    }
    assert.deepEqual(kinds.sort(), ['create_table', 'create_table']);
  });

  it('concurrent CREATE TABLE of a new table and DROP TABLE of an existing table both succeed', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.cd_old (v INT) ENGINE=mvcc`);
    const sessions = [
      DynamoSQL.createConnection({ namespace }) as Session,
      DynamoSQL.createConnection({ namespace }) as Session,
    ];
    try {
      const results = await Promise.allSettled([
        runQuery(
          sessions[0] as Session,
          `CREATE TABLE ${DB}.cd_new (v INT) ENGINE=mvcc`
        ),
        runQuery(sessions[1] as Session, `DROP TABLE ${DB}.cd_old`),
      ]);
      const { rejected } = settledNames(results);
      assert.lengthOf(
        rejected,
        0,
        rejected.map((r) => String(r.reason)).join('; ')
      );
    } finally {
      for (const s of sessions) {
        s.destroy();
      }
    }
    const names = await catalogTableNames(DB);
    assert.include(names, 'cd_new');
    assert.notInclude(names, 'cd_old');
    assert.equal(await freshCount(`SELECT COUNT(*) FROM ${DB}.cd_new`), null);
    assert.equal(
      await freshCount(`SELECT COUNT(*) FROM ${DB}.cd_old`),
      'ER_NO_SUCH_TABLE'
    );
  });

  it('eight concurrent creates and drops on disjoint tables all succeed with the correct final catalog', async function () {
    for (let i = 0; i < 4; i++) {
      await runQuery(
        conn,
        `CREATE TABLE ${DB}.mx_drop_${i} (v INT) ENGINE=mvcc`
      );
    }
    const sessions = Array.from(
      { length: 8 },
      () => DynamoSQL.createConnection({ namespace }) as Session
    );
    try {
      const results = await Promise.allSettled(
        sessions.map((s, i) =>
          runQuery(
            s,
            i < 4
              ? `CREATE TABLE ${DB}.mx_new_${i} (v INT) ENGINE=mvcc`
              : `DROP TABLE ${DB}.mx_drop_${i - 4}`
          )
        )
      );
      const { rejected } = settledNames(results);
      assert.lengthOf(
        rejected,
        0,
        rejected.map((r) => String(r.reason)).join('; ')
      );
    } finally {
      for (const s of sessions) {
        s.destroy();
      }
    }
    const names = await catalogTableNames(DB);
    for (let i = 0; i < 4; i++) {
      assert.include(names, `mx_new_${i}`);
      assert.notInclude(names, `mx_drop_${i}`);
    }
  });

  it('two concurrent CREATE TABLE of the same name: exactly one succeeds and the loser leaves no physical table', async function () {
    const before = await namespaceTables();
    const sessions = [
      DynamoSQL.createConnection({ namespace }) as Session,
      DynamoSQL.createConnection({ namespace }) as Session,
    ];
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([
        runQuery(
          sessions[0] as Session,
          `CREATE TABLE ${DB}.same_name (v INT) ENGINE=mvcc`
        ),
        runQuery(
          sessions[1] as Session,
          `CREATE TABLE ${DB}.same_name (v INT) ENGINE=mvcc`
        ),
      ]);
    } finally {
      for (const s of sessions) {
        s.destroy();
      }
    }
    const { fulfilled, rejected } = settledNames(results);
    assert.equal(fulfilled, 1);
    assert.lengthOf(rejected, 1);
    assert.instanceOf(rejected[0]?.reason, Error);

    const names = await catalogTableNames(DB);
    assert.equal(names.filter((n) => n === 'same_name').length, 1);
    await waitForNoOrphans(before);
    const catalogTable = (await readCatalog()).databases
      .find((d) => d.name === DB)
      ?.tables.find((t) => t.name === 'same_name');
    assert.isDefined(catalogTable);
    const physical = await namespaceTables();
    assert.isTrue(physical.has(`_${catalogTable?.dynamodb_table ?? ''}`));
  });

  it('two concurrent DROP TABLE of the same table: exactly one succeeds and the other rejects', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.dup_drop (v INT) ENGINE=mvcc`);
    const sessions = [
      DynamoSQL.createConnection({ namespace }) as Session,
      DynamoSQL.createConnection({ namespace }) as Session,
    ];
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([
        runQuery(sessions[0] as Session, `DROP TABLE ${DB}.dup_drop`),
        runQuery(sessions[1] as Session, `DROP TABLE ${DB}.dup_drop`),
      ]);
    } finally {
      for (const s of sessions) {
        s.destroy();
      }
    }
    const { fulfilled, rejected } = settledNames(results);
    assert.equal(fulfilled, 1);
    assert.lengthOf(rejected, 1);
    assert.notInclude(await catalogTableNames(DB), 'dup_drop');
  });

  it('CREATE TABLE racing DROP DATABASE of the same database settles without deadlock and leaves no orphan physical table', async function () {
    await runQuery(conn, `CREATE TABLE ${DROP_DB}.seed (v INT) ENGINE=mvcc`);
    const before = await namespaceTables();
    const creator = DynamoSQL.createConnection({ namespace }) as Session;
    const dropper = DynamoSQL.createConnection({ namespace }) as Session;
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([
        runQuery(creator, `CREATE TABLE ${DROP_DB}.racer (v INT) ENGINE=mvcc`),
        runQuery(dropper, `DROP DATABASE ${DROP_DB}`),
      ]);
    } finally {
      creator.destroy();
      dropper.destroy();
    }
    const [createResult] = results;
    assert.equal(results.length, 2);
    if (createResult?.status === 'fulfilled') {
      assert.include(await catalogTableNames(DROP_DB), 'racer');
    } else {
      assert.instanceOf(createResult?.reason, Error);
      assert.notInclude(await catalogTableNames(DROP_DB), 'racer');
    }
    await waitForNoOrphans(before);
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DROP_DB}`);
  });
});
