import { assert } from 'chai';
import { zstdDecompressSync } from 'node:zlib';
import { setTimeout } from 'node:timers/promises';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { MVCC_TABLES } from '../../src/lib/engine/mvcc/storage';
import { txReader } from '../helpers/mvcc_tx_reader';
import { testNamespace } from '../test_namespace';

const DB = 'mvcc_lifecycle_db';
const DB_OTHER = 'mvcc_lifecycle_other';
const TABLE = 'lifecycle_t';

interface CatalogTable {
  name: string;
  table_uuid: string;
  dynamodb_table: string;
  indexes: {
    index_name: string;
    index_uuid?: string;
    index_type?: 'BTREE' | 'HASH';
    unique?: boolean;
    columns: string[];
    dynamodb_name?: string;
    dynamodb_table: string;
  }[];
}

interface Catalog {
  schema_id: number;
  databases: { name: string; tables: CatalogTable[] }[];
}

type Conn = ReturnType<typeof DynamoSQL.createConnection>;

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

function sortByName<T extends { AttributeName?: string }>(defs: T[]): T[] {
  return [...defs].sort((a, b) =>
    (a.AttributeName ?? '') < (b.AttributeName ?? '') ? -1 : 1
  );
}

function requireIndex(
  table: CatalogTable,
  name: string
): CatalogTable['indexes'][number] {
  const found = table.indexes.find((i) => i.index_name === name);
  if (found === undefined) {
    throw new Error(`table ${table.name} has no index ${name}`);
  }
  return found;
}

function attr(item: Record<string, any> | undefined, name: string): string {
  return String(item?.[name]?.N ?? item?.[name]?.S ?? '');
}

function requireTable(
  catalog: Catalog,
  db: string,
  table: string
): CatalogTable {
  const found = catalog.databases
    .find((d) => d.name === db)
    ?.tables.find((t) => t.name === table);
  if (found === undefined) {
    throw new Error(`catalog has no table ${db}.${table}`);
  }
  return found;
}

describe('mvcc CREATE TABLE and DROP TABLE', function () {
  this.timeout(120000);
  const namespace = testNamespace();
  const dynamo = createDynamoDB({ namespace, region: process.env.AWS_REGION });
  const signal = new AbortController().signal;
  const { headTxId, txRecord, txPayload } = txReader(dynamo, signal);
  let conn: Conn;

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = DynamoSQL.createConnection({ namespace });
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DB_OTHER}`);
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
  });

  after(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    try {
      await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
      await runQuery(conn, `DROP DATABASE IF EXISTS ${DB_OTHER}`);
    } finally {
      conn.destroy();
    }
  });

  async function readCatalog(): Promise<Catalog> {
    const state = await dynamo.getItem(
      {
        table: MVCC_TABLES.state,
        key: { tx_domain: { S: '__dynamosql_default' } },
        consistent: true,
      },
      signal
    );
    const schemaId = attr(state, 'schema_id');
    const schema = await dynamo.getItem(
      {
        table: MVCC_TABLES.schema,
        key: {
          tx_domain: { S: '__dynamosql_default' },
          schema_id: { N: schemaId },
        },
        consistent: true,
      },
      signal
    );
    const bytes = schema?.payload_zstd?.B;
    if (bytes === undefined) {
      throw new Error(`schema ${schemaId} is missing`);
    }
    return JSON.parse(zstdDecompressSync(bytes).toString('utf8')) as Catalog;
  }

  async function waitForDeleted(name: string): Promise<void> {
    for (let i = 0; i < 480; i++) {
      if (!(await tableExists(name))) {
        return;
      }
      await setTimeout(250);
    }
    throw new Error(`table ${name} was not deleted`);
  }

  async function tableExists(name: string): Promise<boolean> {
    try {
      await dynamo.getTable(name, signal);
      return true;
    } catch (err) {
      if (err instanceof Error && err.message === 'resource_not_found') {
        return false;
      }
      throw err;
    }
  }

  function findTable(catalog: Catalog, db: string, table: string) {
    return catalog.databases
      .find((d) => d.name === db)
      ?.tables.find((t) => t.name === table);
  }

  it('system tables exist and state head is at genesis or later', async function () {
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
    for (const name of [
      '__mvcc_state',
      '__mvcc_transaction',
      '__mvcc_schema',
      '__mvcc_reader_lease',
      '__mvcc_tx_transaction_spill_D',
      '__mvcc_auto_increment_D',
    ]) {
      assert.isTrue(await tableExists(name), name);
    }
    assert.isAtLeast(await headTxId(), 0);
  });

  it('single int PK gets a direct N data key and the catalog lists it', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.int_pk (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=mvcc`
    );
    const table = requireTable(await readCatalog(), DB, 'int_pk');
    const physical = `_${table.dynamodb_table}`;
    assert.isTrue(await tableExists(physical));
    const desc = await dynamo.getTable(physical, signal);
    const keys = desc.Table?.KeySchema ?? [];
    const defs = desc.Table?.AttributeDefinitions ?? [];
    assert.deepEqual(keys, [
      { AttributeName: 'id', KeyType: 'HASH' },
      { AttributeName: 'TX_ID', KeyType: 'RANGE' },
    ]);
    assert.deepEqual(sortByName(defs), [
      { AttributeName: 'TX_ID', AttributeType: 'N' },
      { AttributeName: 'id', AttributeType: 'N' },
    ]);
    await runQuery(conn, `DROP TABLE ${DB}.int_pk`);
    await waitForDeleted(physical);
    assert.isFalse(await tableExists(physical));
  });

  it('varchar PK with 40 canonical bytes under a _bin collation gets a DB_ROW_KEY B partition key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.varchar_pk (code VARCHAR(10) COLLATE utf8mb4_0900_bin, n INT, PRIMARY KEY (code)) ENGINE=mvcc`
    );
    const table = requireTable(await readCatalog(), DB, 'varchar_pk');
    const physical = `_${table.dynamodb_table}`;
    const desc = await dynamo.getTable(physical, signal);
    assert.deepEqual(desc.Table?.KeySchema, [
      { AttributeName: 'DB_ROW_KEY', KeyType: 'HASH' },
      { AttributeName: 'TX_ID', KeyType: 'RANGE' },
    ]);
    assert.deepEqual(sortByName(desc.Table?.AttributeDefinitions ?? []), [
      { AttributeName: 'DB_ROW_KEY', AttributeType: 'B' },
      { AttributeName: 'TX_ID', AttributeType: 'N' },
    ]);
    await runQuery(conn, `DROP TABLE ${DB}.varchar_pk`);
    await waitForDeleted(physical);
    assert.isFalse(await tableExists(physical));
  });

  it('composite PK uses the DB_ROW_KEY B attribute', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.composite_pk (a INT, b VARCHAR(5), c INT, PRIMARY KEY (a, b)) ENGINE=mvcc`
    );
    const table = requireTable(await readCatalog(), DB, 'composite_pk');
    const physical = `_${table.dynamodb_table}`;
    const desc = await dynamo.getTable(physical, signal);
    assert.deepEqual(desc.Table?.KeySchema, [
      { AttributeName: 'DB_ROW_KEY', KeyType: 'HASH' },
      { AttributeName: 'TX_ID', KeyType: 'RANGE' },
    ]);
    assert.deepEqual(sortByName(desc.Table?.AttributeDefinitions ?? []), [
      { AttributeName: 'DB_ROW_KEY', AttributeType: 'B' },
      { AttributeName: 'TX_ID', AttributeType: 'N' },
    ]);
    await runQuery(conn, `DROP TABLE ${DB}.composite_pk`);
    await waitForDeleted(physical);
    assert.isFalse(await tableExists(physical));
  });

  it('table without PK uses DB_ROW_ID N and the catalog records it as the PRIMARY columns', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.no_pk (v INT) ENGINE=mvcc`);
    const table = requireTable(await readCatalog(), DB, 'no_pk');
    const primary = table.indexes.find((i) => i.index_name === 'PRIMARY');
    assert.deepEqual(primary?.columns, ['DB_ROW_ID']);
    const physical = `_${table.dynamodb_table}`;
    const desc = await dynamo.getTable(physical, signal);
    assert.deepEqual(desc.Table?.KeySchema, [
      { AttributeName: 'DB_ROW_ID', KeyType: 'HASH' },
      { AttributeName: 'TX_ID', KeyType: 'RANGE' },
    ]);
    assert.deepEqual(sortByName(desc.Table?.AttributeDefinitions ?? []), [
      { AttributeName: 'DB_ROW_ID', AttributeType: 'N' },
      { AttributeName: 'TX_ID', AttributeType: 'N' },
    ]);
    await runQuery(conn, `DROP TABLE ${DB}.no_pk`);
    await waitForDeleted(physical);
    assert.isFalse(await tableExists(physical));
  });

  it('UNIQUE KEY creates a BTREE index table with INDEX_PARTITION and INDEX_TX_ID keys and a catalog entry', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.btree_uk (id INT PRIMARY KEY, v INT, UNIQUE KEY uk_v (v)) ENGINE=mvcc`
    );
    const table = requireTable(await readCatalog(), DB, 'btree_uk');
    const index = requireIndex(table, 'uk_v');
    assert.isTrue(index.unique);
    assert.equal(index.index_type, 'BTREE');
    assert.deepEqual(index.columns, ['v']);
    const indexPhysical = `_${index.dynamodb_table}`;
    assert.isTrue(await tableExists(indexPhysical));
    const desc = await dynamo.getTable(indexPhysical, signal);
    assert.deepEqual(desc.Table?.KeySchema, [
      { AttributeName: 'INDEX_PARTITION', KeyType: 'HASH' },
      { AttributeName: 'INDEX_TX_ID', KeyType: 'RANGE' },
    ]);
    assert.deepEqual(sortByName(desc.Table?.AttributeDefinitions ?? []), [
      { AttributeName: 'INDEX_PARTITION', AttributeType: 'S' },
      { AttributeName: 'INDEX_TX_ID', AttributeType: 'B' },
    ]);
    await runQuery(conn, `DROP TABLE ${DB}.btree_uk`);
    await waitForDeleted(indexPhysical);
    assert.isFalse(await tableExists(indexPhysical));
  });

  it('KEY USING HASH on a NOT NULL INT gives a direct N partition key and an INDEX_TX_ID B sort key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.hash_direct (id INT PRIMARY KEY, v INT NOT NULL, KEY hk (v) USING HASH) ENGINE=mvcc`
    );
    const table = requireTable(await readCatalog(), DB, 'hash_direct');
    const index = requireIndex(table, 'hk');
    assert.equal(index.index_type, 'HASH');
    assert.isFalse(index.unique);
    const indexPhysical = `_${index.dynamodb_table}`;
    const desc = await dynamo.getTable(indexPhysical, signal);
    assert.deepEqual(desc.Table?.KeySchema, [
      { AttributeName: 'v', KeyType: 'HASH' },
      { AttributeName: 'INDEX_TX_ID', KeyType: 'RANGE' },
    ]);
    assert.deepEqual(sortByName(desc.Table?.AttributeDefinitions ?? []), [
      { AttributeName: 'INDEX_TX_ID', AttributeType: 'B' },
      { AttributeName: 'v', AttributeType: 'N' },
    ]);
    await runQuery(conn, `DROP TABLE ${DB}.hash_direct`);
    await waitForDeleted(indexPhysical);
  });

  it('UNIQUE KEY USING HASH on a nullable column or a composite key gives an INDEX_KEY B partition key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.hash_derived (id INT PRIMARY KEY, v INT, w INT NOT NULL, UNIQUE KEY hn (v) USING HASH, UNIQUE KEY hc (v, w) USING HASH) ENGINE=mvcc`
    );
    const table = requireTable(await readCatalog(), DB, 'hash_derived');
    const physicals = ['hn', 'hc'].map((name) => {
      const index = requireIndex(table, name);
      assert.equal(index.index_type, 'HASH');
      return `_${index.dynamodb_table}`;
    });
    for (const physical of physicals) {
      const desc = await dynamo.getTable(physical, signal);
      assert.deepEqual(desc.Table?.KeySchema, [
        { AttributeName: 'INDEX_KEY', KeyType: 'HASH' },
        { AttributeName: 'TX_ID', KeyType: 'RANGE' },
      ]);
      assert.deepEqual(sortByName(desc.Table?.AttributeDefinitions ?? []), [
        { AttributeName: 'INDEX_KEY', AttributeType: 'B' },
        { AttributeName: 'TX_ID', AttributeType: 'N' },
      ]);
    }
    await runQuery(conn, `DROP TABLE ${DB}.hash_derived`);
    for (const physical of physicals) {
      await waitForDeleted(physical);
    }
  });

  it('KEY USING HASH on a JSON column is rejected with ER_JSON_USED_AS_KEY', async function () {
    assert.equal(
      await errorCode(
        conn,
        `CREATE TABLE ${DB}.hash_json (id INT PRIMARY KEY, j JSON NOT NULL, KEY hj (j) USING HASH) ENGINE=mvcc`
      ),
      'ER_JSON_USED_AS_KEY'
    );
    assert.isUndefined(findTable(await readCatalog(), DB, 'hash_json'));
  });

  it('a key on a column that does not exist is rejected with ER_KEY_COLUMN_DOES_NOT_EXITS', async function () {
    assert.equal(
      await errorCode(
        conn,
        `CREATE TABLE ${DB}.bad_key (id INT PRIMARY KEY, UNIQUE KEY uk_missing (no_such_col)) ENGINE=mvcc`
      ),
      'ER_KEY_COLUMN_DOES_NOT_EXITS'
    );
    assert.isUndefined(findTable(await readCatalog(), DB, 'bad_key'));
  });

  it('DROP TABLE removes the physical tables of its secondary indexes', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.drop_idx (id INT PRIMARY KEY, v INT, UNIQUE KEY uk_v (v), KEY hk (v) USING HASH) ENGINE=mvcc`
    );
    const table = requireTable(await readCatalog(), DB, 'drop_idx');
    const physicals = table.indexes
      .filter((i) => i.index_name !== 'PRIMARY')
      .map((i) => `_${i.dynamodb_table}`);
    assert.equal(physicals.length, 2);
    for (const physical of physicals) {
      assert.isTrue(await tableExists(physical));
    }
    await runQuery(conn, `DROP TABLE ${DB}.drop_idx`);
    for (const physical of physicals) {
      await waitForDeleted(physical);
      assert.isFalse(await tableExists(physical));
    }
  });

  it('SHOW INDEX lists secondary indexes with their uniqueness', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.show_idx (id INT PRIMARY KEY, v INT NOT NULL, UNIQUE KEY uk_v (v), KEY hk (v) USING HASH) ENGINE=mvcc`
    );
    const rows = await runQuery(conn, `SHOW INDEX FROM ${DB}.show_idx`);
    const byName = new Map(rows.map((row) => [String(row.Key_name), row]));
    assert.equal(Number(byName.get('uk_v')?.Non_unique), 0);
    assert.equal(Number(byName.get('hk')?.Non_unique), 1);
    assert.isTrue(byName.has('PRIMARY'));
    await runQuery(conn, `DROP TABLE ${DB}.show_idx`);
  });

  it('column types are reported as MySQL reports them in information_schema', async function () {
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.types_t (a INT, b BOOL, c DEC(8,2), d DOUBLE, e REAL, f VARCHAR(10), g CHAR(3), h VARBINARY(4), i DATETIME(3), j JSON, k BIGINT UNSIGNED, l DATE, m TIME(2), n YEAR, o FLOAT, p BLOB, q NUMERIC(5,1), r BIT(3), s DOUBLE PRECISION, t CHARACTER VARYING(4), u BOOLEAN) ENGINE=mvcc`
    );
    const rows = await runQuery(
      conn,
      `SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.columns WHERE table_schema = '${DB}' AND table_name = 'types_t'`
    );
    const actual = new Map(
      rows.map((row) => [
        String(row.COLUMN_NAME),
        String(row.DATA_TYPE).toLowerCase(),
      ])
    );
    assert.deepEqual(Object.fromEntries(actual), {
      a: 'int',
      b: 'tinyint',
      c: 'decimal',
      d: 'double',
      e: 'double',
      f: 'varchar',
      g: 'char',
      h: 'varbinary',
      i: 'datetime',
      j: 'json',
      k: 'bigint',
      l: 'date',
      m: 'time',
      n: 'year',
      o: 'float',
      p: 'blob',
      q: 'decimal',
      r: 'bit',
      s: 'double',
      t: 'varchar',
      u: 'tinyint',
    });
    await runQuery(conn, `DROP TABLE ${DB}.types_t`);
  });

  it('CREATE TABLE IF NOT EXISTS on an existing table leaves the catalog unchanged', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const before = requireTable(await readCatalog(), DB, TABLE);
    await runQuery(
      conn,
      `CREATE TABLE IF NOT EXISTS ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const after = requireTable(await readCatalog(), DB, TABLE);
    assert.equal(after.table_uuid, before.table_uuid);
    await runQuery(conn, `DROP TABLE ${DB}.${TABLE}`);
  });

  it('CREATE TABLE on an existing name fails with ER_TABLE_EXISTS_ERROR', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const code = await errorCode(
      conn,
      `CREATE TABLE ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    assert.equal(code, 'ER_TABLE_EXISTS_ERROR');
    await runQuery(conn, `DROP TABLE ${DB}.${TABLE}`);
  });

  it('DROP TABLE on a missing table fails with ER_BAD_TABLE_ERROR', async function () {
    const code = await errorCode(conn, `DROP TABLE ${DB}.never_created`);
    assert.equal(code, 'ER_BAD_TABLE_ERROR');
  });

  it('DROP TABLE IF EXISTS on a missing table succeeds', async function () {
    await runQuery(conn, `DROP TABLE IF EXISTS ${DB}.never_created`);
  });

  it('CREATE TABLE in a missing database fails with ER_BAD_DB_ERROR', async function () {
    const code = await errorCode(
      conn,
      `CREATE TABLE mvcc_no_such_db.t (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    assert.equal(code, 'ER_BAD_DB_ERROR');
  });

  it('create, drop, and recreate with the same name use a new physical table each time', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const first = requireTable(await readCatalog(), DB, TABLE);
    const firstPhysical = `_${first.dynamodb_table}`;
    const headBefore = await headTxId();
    await runQuery(conn, `DROP TABLE ${DB}.${TABLE}`);
    await waitForDeleted(firstPhysical);
    assert.isFalse(await tableExists(firstPhysical));
    assert.isAbove(await headTxId(), headBefore);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const second = requireTable(await readCatalog(), DB, TABLE);
    assert.notEqual(second.table_uuid, first.table_uuid);
    assert.notEqual(second.dynamodb_table, first.dynamodb_table);
    assert.isTrue(await tableExists(`_${second.dynamodb_table}`));
    await runQuery(conn, `DROP TABLE ${DB}.${TABLE}`);
  });

  it('DDL advances the state head and the catalog lists a table only while it exists', async function () {
    const before = await headTxId();
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const afterCreate = await headTxId();
    assert.isAbove(afterCreate, before);
    assert.isDefined(findTable(await readCatalog(), DB, TABLE));
    await runQuery(conn, `DROP TABLE ${DB}.${TABLE}`);
    assert.isAbove(await headTxId(), afterCreate);
    assert.isUndefined(findTable(await readCatalog(), DB, TABLE));
  });

  it('dropping the last table in a database removes the database entry', async function () {
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB_OTHER}`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB_OTHER}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    await runQuery(conn, `DROP TABLE ${DB_OTHER}.${TABLE}`);
    const catalog = await readCatalog();
    assert.isUndefined(catalog.databases.find((d) => d.name === DB_OTHER));
  });

  it('concurrent CREATE TABLE in one database from two sessions both commit', async function () {
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
    const other = DynamoSQL.createConnection({ namespace });
    const headBefore = await headTxId();
    async function timed(c: Conn, sql: string) {
      const start = Date.now();
      await runQuery(c, sql);
      return { start, end: Date.now() };
    }
    try {
      const [a, b] = await Promise.all([
        timed(
          conn,
          `CREATE TABLE ${DB}.reorder_a (id INT PRIMARY KEY) ENGINE=mvcc`
        ),
        timed(
          other,
          `CREATE TABLE ${DB}.reorder_b (id INT PRIMARY KEY) ENGINE=mvcc`
        ),
      ]);
      assert.isTrue(
        a.start < b.end && b.start < a.end,
        'statements did not overlap'
      );
      const catalog = await readCatalog();
      requireTable(catalog, DB, 'reorder_a');
      requireTable(catalog, DB, 'reorder_b');
      const headAfter = await headTxId();
      const chain: number[] = [];
      let cursor = headAfter;
      while (cursor !== 0 && cursor !== headBefore && chain.length < 10) {
        chain.push(cursor);
        const row = await dynamo.getItem(
          {
            table: MVCC_TABLES.transaction,
            key: {
              tx_domain: { S: '__dynamosql_default' },
              tx_id: { N: String(cursor) },
            },
            projection: '#parent',
            names: { '#parent': 'parent_tx_id' },
            consistent: true,
          },
          signal
        );
        cursor = Number(attr(row, 'parent_tx_id'));
      }
      assert.equal(
        cursor,
        headBefore,
        'head chain does not reach the starting head'
      );
      assert.equal(chain.length, 2);
    } finally {
      other.destroy();
      await runQuery(
        conn,
        `DROP TABLE IF EXISTS ${DB}.reorder_a, ${DB}.reorder_b`
      );
    }
  });

  it('tables in two databases are catalogued separately', async function () {
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB_OTHER}`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    await runQuery(
      conn,
      `CREATE TABLE ${DB_OTHER}.${TABLE} (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const catalog = await readCatalog();
    const first = requireTable(catalog, DB, TABLE);
    const second = requireTable(catalog, DB_OTHER, TABLE);
    assert.notEqual(first.table_uuid, second.table_uuid);
    assert.notEqual(first.dynamodb_table, second.dynamodb_table);
    const headBefore = await headTxId();
    await runQuery(conn, `DROP TABLE ${DB}.${TABLE}, ${DB_OTHER}.${TABLE}`);
    const headAfter = await headTxId();
    assert.notEqual(headAfter, headBefore);
    const parent = Number(attr(await txRecord(headAfter), 'parent_tx_id'));
    assert.equal(parent, headBefore, 'one transaction was added by the DROP');
    const payload = await txPayload(headAfter);
    assert.isFalse(payload.overflow);
    for (const table of [first, second]) {
      assert.isTrue(
        payload.changes.some(
          (c) =>
            c.kind === 'retire_table' &&
            c.table_uuid === table.table_uuid &&
            c.dynamodb_table === table.dynamodb_table
        ),
        `retire_table intent for ${table.dynamodb_table}`
      );
    }
    const after = await readCatalog();
    assert.isUndefined(findTable(after, DB, TABLE));
    assert.isUndefined(findTable(after, DB_OTHER, TABLE));
  });
});
