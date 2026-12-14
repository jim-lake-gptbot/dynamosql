import { assert } from 'chai';
import { zstdDecompressSync } from 'node:zlib';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import {
  indexColumnsFor,
  primaryColumnsOf,
} from '../../src/lib/engine/mvcc/catalog';
import { readAttr } from '../../src/lib/engine/mvcc/storage';
import { decodeDecimalCoefficient } from '../../src/lib/engine/mvcc/values';
import { createIndexEncoder } from '@dynamosql/mvcc-index-encode';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';
import type { SchemaCatalog } from '@dynamodb/mvcc-types';

const DB = 'mvcc_insert_suite';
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

function requireKey(keys: Map<number, Buffer>, id: number): Buffer {
  const key = keys.get(id);
  if (key === undefined) {
    throw new Error(`no index key for id ${id}`);
  }
  return key;
}

function requireRow(rows: ItemRecord[], what: string): ItemRecord {
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`no row for ${what}`);
  }
  return row;
}

function decodeZstdJson(bytes: Uint8Array): unknown {
  return JSON.parse(zstdDecompressSync(bytes).toString('utf8'));
}

describe('mvcc INSERT', function () {
  this.timeout(120000);
  const namespace = testNamespace();
  const dynamo = createDynamoDB({ namespace, region: process.env.AWS_REGION });
  let conn: Conn;

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = DynamoSQL.createConnection({ namespace }) as Session;
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
  });

  after(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    try {
      await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    } finally {
      conn.destroy();
    }
  });

  async function readCatalog(): Promise<SchemaCatalog> {
    const state = await stateRow();
    const schemaId = num(state, 'schema_id');
    const schema = requireRow(
      await dynamo.queryQL({
        sql: `SELECT * FROM "__mvcc_schema" WHERE tx_domain = '${DOMAIN}' AND schema_id = ${schemaId}`,
        consistent: true,
        limit: 1,
      }),
      `schema ${schemaId}`
    );
    return decodeZstdJson(
      readAttr(schema, 'schema', 'payload_zstd', 'B')
    ) as SchemaCatalog;
  }

  async function tableDef(name: string) {
    const catalog = await readCatalog();
    const table = catalog.databases
      .find((d) => d.name === DB)
      ?.tables.find((t) => t.name === name);
    if (table === undefined) {
      throw new Error(`catalog has no table ${DB}.${name}`);
    }
    return table;
  }

  async function stateRow(): Promise<ItemRecord> {
    return requireRow(
      await dynamo.queryQL({
        sql: `SELECT * FROM "__mvcc_state" WHERE tx_domain = '${DOMAIN}'`,
        consistent: true,
        limit: 1,
      }),
      'state'
    );
  }

  async function headTxId(): Promise<number> {
    return num(await stateRow(), 'head_tx_id');
  }

  async function txRecord(tx: number): Promise<ItemRecord> {
    return requireRow(
      await dynamo.queryQL({
        sql: `SELECT * FROM "__mvcc_transaction" WHERE tx_domain = '${DOMAIN}' AND tx_id = ${tx}`,
        consistent: true,
        limit: 1,
      }),
      `transaction ${tx}`
    );
  }

  async function physicalRows(physical: string): Promise<ItemRecord[]> {
    return dynamo.queryQL({
      sql: `SELECT * FROM "${physical}"`,
      consistent: true,
    });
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

  it('one INSERT writes one physical row with native types and a matching transaction payload', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.wide (i INT, b BIGINT, v VARCHAR(20), t TEXT, vb VARBINARY(8), d DOUBLE, dc DECIMAL(10,2), dt DATETIME(3), j JSON, n INT NULL, dflt INT DEFAULT 7) ENGINE=mvcc`
    );
    const table = await tableDef('wide');
    function dn(column: string): string {
      return (
        table.columns.find((c) => c.column_name === column)?.dynamodb_name ?? ''
      );
    }
    const prevHead = await headTxId();
    const schemaBefore = num(await stateRow(), 'schema_id');

    await runQuery(
      conn,
      `INSERT INTO ${DB}.wide (i, b, v, t, vb, d, dc, dt, j) VALUES (42, 5, 'abc  ', 'text value', X'ff00', 1.5, 12.34, '2024-01-02 03:04:05.123', '{"a": 1}')`
    );

    const tx = await headTxId();
    assert.isAbove(tx, prevHead);
    const rows = await physicalRows(`_${table.dynamodb_table}`);
    assert.lengthOf(rows, 1);
    const row = rows[0];
    assert.isDefined(row);
    if (row === undefined) {
      return;
    }
    assert.equal(num(row, 'TX_ID'), tx);
    assert.isAbove(num(row, 'DB_ROW_ID'), 0);
    assert.deepEqual(row[dn('i')], { N: '42' });
    assert.deepEqual(row[dn('b')], { N: '5' });
    assert.deepEqual(row[dn('v')], { S: 'abc  ' });
    assert.deepEqual(row[dn('t')], { S: 'text value' });
    assert.equal(
      Buffer.from(readAttr(row, 'wide', dn('vb'), 'B')).toString('hex'),
      'ff00'
    );
    assert.deepEqual(row[dn('d')], { N: '1.5' });
    assert.deepEqual(row[dn('dc')], { N: '12.34' });
    assert.deepEqual(row[dn('dt')], {
      N: String(Date.UTC(2024, 0, 2, 3, 4, 5, 123) * 1000),
    });
    assert.deepEqual(decodeZstdJson(readAttr(row, 'wide', dn('j'), 'B')), {
      a: 1,
    });
    assert.deepEqual(row[dn('n')], { NULL: true });
    assert.deepEqual(row[dn('dflt')], { N: '7' });
    assert.deepEqual(
      Object.keys(row).sort(),
      [
        'DB_ROW_ID',
        'TX_ID',
        ...table.columns.map((c) => c.dynamodb_name),
      ].sort()
    );

    const state = await stateRow();
    assert.equal(num(state, 'head_tx_id'), tx);
    assert.equal(num(state, 'highest_committed_tx_id'), tx);
    assert.equal(num(state, 'parent_tx_id'), prevHead);
    assert.equal(num(state, 'schema_id'), schemaBefore);

    const record = await txRecord(tx);
    assert.equal(num(record, 'parent_tx_id'), prevHead);
    assert.isString(record.tx_uuid?.S);
    assert.equal(num(record, 'schema_id'), schemaBefore);
    const payload = decodeZstdJson(
      readAttr(record, 'tx', 'payload_zstd', 'B')
    ) as {
      overflow: boolean;
      changes: {
        kind: string;
        table_uuid: string;
        dynamodb_table: string;
        pk: Record<string, number>;
        values: Record<string, unknown>;
      }[];
    };
    assert.isFalse(payload.overflow);
    assert.lengthOf(payload.changes, 1);
    const change = payload.changes[0];
    assert.isDefined(change);
    if (change === undefined) {
      return;
    }
    assert.equal(change.kind, 'insert');
    assert.equal(change.table_uuid, table.table_uuid);
    assert.equal(change.dynamodb_table, table.dynamodb_table);
    assert.deepEqual(change.pk, { DB_ROW_ID: num(row, 'DB_ROW_ID') });
    assert.deepEqual(change.values[dn('i')], 42);
    assert.deepEqual(change.values[dn('v')], 'abc  ');
    assert.deepEqual(change.values[dn('vb')], {
      base64: Buffer.from([0xff, 0]).toString('base64'),
    });
    assert.isNull(change.values[dn('n')]);
    assert.deepEqual(change.values[dn('dflt')], 7);
    assert.deepEqual(
      change.values[dn('dt')],
      Date.UTC(2024, 0, 2, 3, 4, 5, 123) * 1000
    );
    assert.deepEqual(
      decodeZstdJson(
        Buffer.from(
          (change.values[dn('j')] as { base64: string }).base64,
          'base64'
        )
      ),
      { a: 1 }
    );
  });

  it('sequential inserts produce increasing tx ids, a parent chain back to CREATE, and unique increasing DB_ROW_IDs', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.seq (v INT) ENGINE=mvcc`);
    const createTx = await headTxId();
    for (let i = 1; i <= 3; i++) {
      await runQuery(conn, `INSERT INTO ${DB}.seq (v) VALUES (${i})`);
    }
    const head = await headTxId();
    const chain = await chainFrom(head, createTx);
    assert.lengthOf(chain, 3);
    const ascending = [...chain].reverse();
    for (let i = 1; i < ascending.length; i++) {
      assert.isAbove(ascending[i] ?? 0, ascending[i - 1] ?? 0);
    }
    const table = await tableDef('seq');
    const rows = await physicalRows(`_${table.dynamodb_table}`);
    assert.lengthOf(rows, 3);
    const byTx = [...rows].sort((a, b) => num(a, 'TX_ID') - num(b, 'TX_ID'));
    assert.deepEqual(
      byTx.map((r) => num(r, 'TX_ID')),
      ascending
    );
    assert.equal(new Set(byTx.map((r) => num(r, 'DB_ROW_ID'))).size, 3);
  });

  it('insert right after CREATE TABLE and a second insert in the same process take only the single-transaction path', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.opt (v INT) ENGINE=mvcc`);
    const session = DynamoSQL.createConnection({ namespace }) as Session;
    try {
      await runQuery(session, `INSERT INTO ${DB}.opt (v) VALUES (0)`);
      const dynamodb = session.dynamodb;
      const calls = { queryQL: 0, transactionQL: 0 };
      const originalQuery = dynamodb.queryQL;
      const originalTransaction = dynamodb.transactionQL;
      dynamodb.queryQL = ((...args: unknown[]) => {
        calls.queryQL++;
        return Reflect.apply(originalQuery, dynamodb, args);
      }) as typeof dynamodb.queryQL;
      dynamodb.transactionQL = ((...args: unknown[]) => {
        calls.transactionQL++;
        return Reflect.apply(originalTransaction, dynamodb, args);
      }) as typeof dynamodb.transactionQL;
      try {
        for (let i = 1; i <= 2; i++) {
          calls.queryQL = 0;
          calls.transactionQL = 0;
          await runQuery(session, `INSERT INTO ${DB}.opt (v) VALUES (${i})`);
          assert.equal(calls.transactionQL, 1, `insert ${i} transactions`);
          assert.equal(calls.queryQL, 0, `insert ${i} state reads`);
        }
      } finally {
        dynamodb.queryQL = originalQuery;
        dynamodb.transactionQL = originalTransaction;
      }
    } finally {
      session.destroy();
    }
  });

  it('a stale cached snapshot recovers from a competing commit and keeps every transaction in the chain', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.stale (v INT) ENGINE=mvcc`);
    const createTx = await headTxId();
    const first = DynamoSQL.createConnection({ namespace }) as Session;
    const second = DynamoSQL.createConnection({ namespace }) as Session;
    try {
      await runQuery(first, `INSERT INTO ${DB}.stale (v) VALUES (1)`);
      await runQuery(second, `INSERT INTO ${DB}.stale (v) VALUES (2)`);
      await runQuery(first, `INSERT INTO ${DB}.stale (v) VALUES (3)`);
    } finally {
      first.destroy();
      second.destroy();
    }
    const head = await headTxId();
    const chain = await chainFrom(head, createTx);
    assert.lengthOf(chain, 3);
    const table = await tableDef('stale');
    const rows = await physicalRows(`_${table.dynamodb_table}`);
    assert.lengthOf(rows, 3);
    assert.sameMembers(
      rows.map((r) => num(r, 'TX_ID')),
      chain
    );
  });

  it('eight concurrent inserts from separate connections all succeed and form a linear chain', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.conc (v INT) ENGINE=mvcc`);
    const createTx = await headTxId();
    const sessions = Array.from(
      { length: 8 },
      () => DynamoSQL.createConnection({ namespace }) as Session
    );
    try {
      await Promise.all(
        sessions.map((s, i) =>
          runQuery(s, `INSERT INTO ${DB}.conc (v) VALUES (${i})`)
        )
      );
    } finally {
      for (const s of sessions) {
        s.destroy();
      }
    }
    const head = await headTxId();
    const chain = await chainFrom(head, createTx);
    assert.lengthOf(chain, 8);
    const table = await tableDef('conc');
    const rows = await physicalRows(`_${table.dynamodb_table}`);
    assert.lengthOf(rows, 8);
    assert.equal(new Set(rows.map((r) => num(r, 'TX_ID'))).size, 8);
    assert.equal(new Set(rows.map((r) => num(r, 'DB_ROW_ID'))).size, 8);
    assert.sameMembers(
      rows.map((r) => num(r, 'TX_ID')),
      chain
    );
  });

  it('BIGINT above 2^53 and BIGINT UNSIGNED / DECIMAL max values are stored exactly', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.big (b BIGINT, u BIGINT UNSIGNED, dc DECIMAL(30,0)) ENGINE=mvcc`
    );
    const digits = '123456789012345678901234567890';
    await runQuery(
      conn,
      `INSERT INTO ${DB}.big (b, u, dc) VALUES (9007199254740993, 18446744073709551615, '${digits}')`
    );
    const table = await tableDef('big');
    const rows = await physicalRows(`_${table.dynamodb_table}`);
    const row = requireRow(rows, 'big');
    assert.deepEqual(row[table.columns[0]?.dynamodb_name ?? ''], {
      N: '9007199254740993',
    });
    assert.deepEqual(row[table.columns[1]?.dynamodb_name ?? ''], {
      N: '18446744073709551615',
    });
    assert.equal(
      decodeDecimalCoefficient(
        readAttr(
          row,
          table.dynamodb_table,
          table.columns[2]?.dynamodb_name ?? '',
          'B'
        )
      ).toString(),
      digits
    );
    const record = await txRecord(num(row, 'TX_ID'));
    const text = zstdDecompressSync(
      readAttr(record, 'tx', 'payload_zstd', 'B')
    ).toString('utf8');
    assert.include(text, '9007199254740993');
    assert.include(text, '18446744073709551615');
    const payload = decodeZstdJson(
      readAttr(record, 'tx', 'payload_zstd', 'B')
    ) as { changes: { values: Record<string, { base64: string }> }[] };
    const dcBytes =
      payload.changes[0]?.values[table.columns[2]?.dynamodb_name ?? ''];
    assert.equal(
      decodeDecimalCoefficient(
        Buffer.from(dcBytes?.base64 ?? '', 'base64')
      ).toString(),
      digits
    );
  });

  async function insertError(sql: string): Promise<unknown> {
    return errorCode(conn, sql);
  }

  async function physicalItems(name: string): Promise<ItemRecord[]> {
    return physicalRows(`_${name}`);
  }

  async function indexTable(table: string, name: string): Promise<string> {
    const index = (await tableDef(table)).indexes.find(
      (i) => i.index_name === name
    );
    if (index === undefined || !('index_uuid' in index)) {
      throw new Error(`no secondary index ${name} on ${table}`);
    }
    return index.dynamodb_table;
  }

  it('declared single-column INT primary key uses the column value as the data partition key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.pk_int (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=mvcc`
    );
    const table = await tableDef('pk_int');
    await runQuery(
      conn,
      `INSERT INTO ${DB}.pk_int (id, v) VALUES (7, 'seven')`
    );
    const rows = await physicalItems(table.dynamodb_table);
    const row = requireRow(rows, 'pk_int');
    assert.lengthOf(rows, 1);
    assert.deepEqual(row.id, { N: '7' });
    assert.equal(num(row, 'TX_ID'), await headTxId());
    assert.deepEqual(row.v, { S: 'seven' });
    const found = await dynamo.queryQL({
      sql: `SELECT * FROM "_${table.dynamodb_table}" WHERE id = ?`,
      bound: [{ N: '7' }],
      consistent: true,
    });
    assert.lengthOf(found, 1);
  });

  it('declared composite primary key stores a B DB_ROW_KEY equal to the HASH encoder output', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.pk_comp (a INT, b VARCHAR(5), c INT, PRIMARY KEY (a, b)) ENGINE=mvcc`
    );
    const table = await tableDef('pk_comp');
    await runQuery(
      conn,
      `INSERT INTO ${DB}.pk_comp (a, b, c) VALUES (1, 'x', 9)`
    );
    const row = requireRow(
      await physicalItems(table.dynamodb_table),
      'pk_comp'
    );
    const key = row.DB_ROW_KEY;
    assert.isDefined(key?.B);
    assert.isAbove(key?.B?.length ?? 0, 0);
    const encoder: (values: unknown[]) => Buffer = createIndexEncoder({
      indexType: 'HASH',
      columns: indexColumnsFor(primaryColumnsOf(table)),
    }) as never;
    const expected = encoder([1, 'x']);
    assert.equal(
      Buffer.from(key?.B ?? []).toString('hex'),
      expected.toString('hex')
    );
  });

  it('declared VARCHAR case-insensitive primary key rejects a case variant as a duplicate', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.pk_ci (code VARCHAR(10) COLLATE utf8mb4_0900_ai_ci PRIMARY KEY, n INT) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.pk_ci (code, n) VALUES ('Abc', 1)`);
    assert.equal(
      await insertError(`INSERT INTO ${DB}.pk_ci (code, n) VALUES ('abc', 2)`),
      'ER_DUP_ENTRY'
    );
    await runQuery(conn, `INSERT INTO ${DB}.pk_ci (code, n) VALUES ('abd', 3)`);
    const table = await tableDef('pk_ci');
    assert.lengthOf(await physicalItems(table.dynamodb_table), 2);
  });

  it('duplicate declared primary key fails with ER_DUP_ENTRY and writes nothing', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.pk_dup (id INT PRIMARY KEY, v INT) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.pk_dup (id, v) VALUES (1, 10)`);
    const before = await headTxId();
    assert.equal(
      await insertError(`INSERT INTO ${DB}.pk_dup (id, v) VALUES (1, 20)`),
      'ER_DUP_ENTRY'
    );
    assert.equal(await headTxId(), before);
    const table = await tableDef('pk_dup');
    const rows = await physicalItems(table.dynamodb_table);
    assert.lengthOf(rows, 1);
    assert.deepEqual(requireRow(rows, 'pk_dup').v, { N: '10' });
  });

  it('BTREE secondary index writes one ALL-partition item with TX_ID, target key, and user values', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.bt (id INT PRIMARY KEY, v INT, KEY kv (v)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.bt (id, v) VALUES (4, 40)`);
    const tx = await headTxId();
    const items = await physicalItems(await indexTable('bt', 'kv'));
    assert.lengthOf(items, 1);
    const item = requireRow(items, 'bt index');
    assert.deepEqual(item.INDEX_PARTITION, { S: 'ALL' });
    assert.equal(num(item, 'TX_ID'), tx);
    assert.deepEqual(item.id, { N: '4' });
    assert.deepEqual(item.v, { N: '40' });
    assert.isDefined(item.INDEX_TX_ID?.B);
    const encoder = createIndexEncoder({
      indexType: 'BTREE',
      columns: [{ mysqlType: 'INT' }],
    });
    assert.equal(
      Buffer.from(item.INDEX_TX_ID?.B ?? []).toString('hex'),
      encoder([40] as never, tx, 0).toString('hex')
    );
  });

  it('HASH secondary index on a NOT NULL column uses the column as its partition key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.hs_direct (id INT PRIMARY KEY, v INT NOT NULL, UNIQUE KEY hk (v) USING HASH) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.hs_direct (id, v) VALUES (1, 5)`);
    const items = await physicalItems(await indexTable('hs_direct', 'hk'));
    assert.lengthOf(items, 1);
    const item = requireRow(items, 'hs_direct index');
    assert.deepEqual(item.v, { N: '5' });
    assert.equal(num(item, 'TX_ID'), await headTxId());
    assert.deepEqual(item.id, { N: '1' });
  });

  it('HASH secondary index on a VARCHAR column uses a derived INDEX_KEY partition key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.hs_derived (id INT PRIMARY KEY, v VARCHAR(100) NOT NULL, UNIQUE KEY hk (v) USING HASH) ENGINE=mvcc`
    );
    await runQuery(
      conn,
      `INSERT INTO ${DB}.hs_derived (id, v) VALUES (2, 'hello')`
    );
    const items = await physicalItems(await indexTable('hs_derived', 'hk'));
    assert.lengthOf(items, 1);
    const item = requireRow(items, 'hs_derived index');
    assert.isDefined(item.INDEX_KEY);
    assert.deepEqual(item.v, { S: 'hello' });
    assert.deepEqual(item.id, { N: '2' });
  });

  it('UNIQUE secondary index rejects a live duplicate with ER_DUP_ENTRY', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.uq (id INT PRIMARY KEY, v INT, UNIQUE KEY uv (v)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.uq (id, v) VALUES (1, 100)`);
    assert.equal(
      await insertError(`INSERT INTO ${DB}.uq (id, v) VALUES (2, 100)`),
      'ER_DUP_ENTRY'
    );
    await runQuery(conn, `INSERT INTO ${DB}.uq (id, v) VALUES (3, 101)`);
    const table = await tableDef('uq');
    assert.lengthOf(await physicalItems(table.dynamodb_table), 2);
    assert.lengthOf(await physicalItems(await indexTable('uq', 'uv')), 2);
  });

  it('nullable indexed column with NULL writes an index item with a NULL user value', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.nul (id INT PRIMARY KEY, v INT NULL, KEY kv (v)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.nul (id, v) VALUES (1, NULL)`);
    const items = await physicalItems(await indexTable('nul', 'kv'));
    assert.lengthOf(items, 1);
    const item = requireRow(items, 'nul index');
    assert.deepEqual(item.v, { NULL: true });
    assert.deepEqual(item.id, { N: '1' });
  });

  it('multiple secondary indexes in one insert write one item each and share one transaction', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.multi (id INT PRIMARY KEY, a INT, b VARCHAR(10), KEY ka (a), UNIQUE KEY kb (b) USING HASH) ENGINE=mvcc`
    );
    await runQuery(
      conn,
      `INSERT INTO ${DB}.multi (id, a, b) VALUES (9, 3, 'xy')`
    );
    const tx = await headTxId();
    const record = await txRecord(tx);
    const payload = decodeZstdJson(
      readAttr(record, 'tx', 'payload_zstd', 'B')
    ) as { changes: unknown[] };
    assert.lengthOf(payload.changes, 3);
    for (const name of ['ka', 'kb']) {
      const items = await physicalItems(await indexTable('multi', name));
      assert.lengthOf(items, 1);
      assert.equal(num(requireRow(items, name), 'TX_ID'), tx);
    }
  });

  it('two rows with NULL in a UNIQUE BTREE column both insert', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.ubn (id INT PRIMARY KEY, v INT NULL, UNIQUE KEY uv (v)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.ubn (id, v) VALUES (1, NULL)`);
    await runQuery(conn, `INSERT INTO ${DB}.ubn (id, v) VALUES (2, NULL)`);
    assert.lengthOf(
      await physicalItems((await tableDef('ubn')).dynamodb_table),
      2
    );
    assert.lengthOf(await physicalItems(await indexTable('ubn', 'uv')), 2);
  });

  it('two rows with NULL in a UNIQUE HASH column both insert', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.unh (id INT PRIMARY KEY, v VARCHAR(10) NULL, UNIQUE KEY uv (v) USING HASH) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.unh (id, v) VALUES (1, NULL)`);
    await runQuery(conn, `INSERT INTO ${DB}.unh (id, v) VALUES (2, NULL)`);
    assert.lengthOf(
      await physicalItems((await tableDef('unh')).dynamodb_table),
      2
    );
    assert.lengthOf(await physicalItems(await indexTable('unh', 'uv')), 2);
  });

  const uniqueHashCases = [
    {
      what: 'a NOT NULL INT direct key',
      table: 'uh_int',
      columns: 'v INT NOT NULL',
      key: '(v)',
      first: '100',
      duplicate: '100',
      distinct: '101',
    },
    {
      what: 'a case-insensitive VARCHAR derived key',
      table: 'uh_ci',
      columns: 'v VARCHAR(100) NOT NULL',
      key: '(v)',
      first: "'Alpha'",
      duplicate: "'ALPHA'",
      distinct: "'Alpha '",
    },
    {
      what: 'a binary-collation VARCHAR direct key',
      table: 'uh_bin',
      columns: 'v VARCHAR(4) COLLATE ascii_bin NOT NULL',
      key: '(v)',
      first: "'ab'",
      duplicate: "'ab'",
      distinct: "'AB'",
    },
    {
      what: 'a composite digest key',
      table: 'uh_comp',
      columns: 'v INT NOT NULL, w VARCHAR(10) NOT NULL',
      key: '(v, w)',
      first: "7, 'x'",
      duplicate: "7, 'X'",
      distinct: "7, 'y'",
    },
    {
      what: 'a nullable column holding non-NULL values',
      table: 'uh_null',
      columns: 'v INT NULL',
      key: '(v)',
      first: '5',
      duplicate: '5',
      distinct: '6',
    },
  ];

  for (const c of uniqueHashCases) {
    it(`UNIQUE HASH index on ${c.what} rejects a duplicate with ER_DUP_ENTRY and accepts a distinct value`, async function () {
      const names = c.key.slice(1, -1);
      await runQuery(
        conn,
        `CREATE TABLE ${DB}.${c.table} (id INT PRIMARY KEY, ${c.columns}, UNIQUE KEY uv ${c.key} USING HASH) ENGINE=mvcc`
      );
      const index = (await tableDef(c.table)).indexes.find(
        (i) => i.index_name === 'uv'
      );
      assert.equal(
        index !== undefined && 'index_uuid' in index
          ? index.index_type
          : undefined,
        'HASH'
      );
      await runQuery(
        conn,
        `INSERT INTO ${DB}.${c.table} (id, ${names}) VALUES (1, ${c.first})`
      );
      assert.equal(
        await insertError(
          `INSERT INTO ${DB}.${c.table} (id, ${names}) VALUES (2, ${c.duplicate})`
        ),
        'ER_DUP_ENTRY'
      );
      await runQuery(
        conn,
        `INSERT INTO ${DB}.${c.table} (id, ${names}) VALUES (3, ${c.distinct})`
      );
      assert.lengthOf(
        await physicalItems((await tableDef(c.table)).dynamodb_table),
        2
      );
      assert.lengthOf(await physicalItems(await indexTable(c.table, 'uv')), 2);
    });
  }

  it('UNIQUE HASH index rejects a duplicate in a later statement after other commits', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.uh_later (id INT PRIMARY KEY, v INT NOT NULL, UNIQUE KEY uv (v) USING HASH) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.uh_later (id, v) VALUES (1, 10)`);
    await runQuery(conn, `INSERT INTO ${DB}.uh_later (id, v) VALUES (2, 20)`);
    await runQuery(conn, `INSERT INTO ${DB}.uh_later (id, v) VALUES (3, 30)`);
    assert.equal(
      await insertError(`INSERT INTO ${DB}.uh_later (id, v) VALUES (4, 10)`),
      'ER_DUP_ENTRY'
    );
  });

  it('BTREE index keys sort in SQL order for each encoded column type', async function () {
    const columns = [
      {
        name: 'dt',
        def: 'DATE',
        values: ['1970-01-01', '2024-02-29', '9999-12-31'],
      },
      {
        name: 'dtm',
        def: 'DATETIME(3)',
        values: [
          '1969-12-31 23:59:59.999',
          '2024-01-02 03:04:05.123',
          '2024-01-02 03:04:05.124',
        ],
      },
      {
        name: 'ts',
        def: 'TIMESTAMP(6)',
        values: [
          '2000-01-01 00:00:00.000001',
          '2000-01-01 00:00:00.000002',
          '2038-01-19 03:14:07.000000',
        ],
      },
      {
        name: 'tm',
        def: 'TIME(3)',
        values: ['-838:59:58.000', '00:00:01.500', '838:59:58.000'],
      },
      { name: 'yr', def: 'YEAR', values: ['1901', '2000', '2155'] },
      {
        name: 'bi',
        def: 'BIGINT',
        values: ['-9007199254740993', '-1', '9007199254740993'],
      },
      {
        name: 'bit60',
        def: 'BIT(60)',
        values: ['1', '2', '1152921504606846975'],
      },
      {
        name: 'dec15',
        def: 'DECIMAL(15,3)',
        values: ['-12.500', '0.001', '999999999999.999'],
      },
      {
        name: 'dec20',
        def: 'DECIMAL(20,2)',
        values: ['-123456789012345678.90', '-0.01', '123456789012345678.90'],
      },
      {
        name: 'dbl',
        def: 'DOUBLE',
        values: ['-1e300', '-1.5', '0', '1.5', '1e300'],
      },
      {
        name: 'dbl_tiny',
        def: 'DOUBLE',
        values: ['-1e-200', '1e-200', '2e-200'],
      },
    ];
    const tableName = 'ordcols';
    const defs = columns.map((c) => `${c.name} ${c.def}`).join(', ');
    const keys = columns.map((c) => `KEY k_${c.name} (${c.name})`).join(', ');
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.${tableName} (id INT PRIMARY KEY, ${defs}, ${keys}) ENGINE=mvcc`
    );
    const rowCount = Math.max(...columns.map((c) => c.values.length));
    for (let i = 0; i < rowCount; i++) {
      const names = ['id', ...columns.map((c) => c.name)].join(', ');
      const vals = [
        String(i + 1),
        ...columns.map((c) => {
          const v = c.values[i];
          if (v === undefined) {
            return 'NULL';
          }
          return c.def.startsWith('BIT') ? v : `'${v}'`;
        }),
      ].join(', ');
      await runQuery(
        conn,
        `INSERT INTO ${DB}.${tableName} (${names}) VALUES (${vals})`
      );
    }
    for (const c of columns) {
      const items = await physicalItems(
        await indexTable(tableName, `k_${c.name}`)
      );
      const sorted = items
        .map((item) => ({ id: num(item, 'id'), key: item.INDEX_TX_ID?.B }))
        .sort((a, b) =>
          Buffer.compare(Buffer.from(a.key ?? []), Buffer.from(b.key ?? []))
        )
        .map((entry) => entry.id)
        .filter((id) => id <= c.values.length);
      assert.deepEqual(
        sorted,
        c.values.map((_, i) => i + 1),
        c.name
      );
    }
  });

  it('DATETIME(6) values one microsecond apart near 9999-12-31 get strictly ordered index keys', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.dtus (id INT PRIMARY KEY, d DATETIME(6), KEY kd (d)) ENGINE=mvcc`
    );
    await runQuery(
      conn,
      `INSERT INTO ${DB}.dtus (id, d) VALUES (1, '9999-12-31 23:59:59.999998')`
    );
    await runQuery(
      conn,
      `INSERT INTO ${DB}.dtus (id, d) VALUES (2, '9999-12-31 23:59:59.999999')`
    );
    const items = await physicalItems(await indexTable('dtus', 'kd'));
    const keys = new Map(
      items.map((item) => [
        num(item, 'id'),
        Buffer.from(item.INDEX_TX_ID?.B ?? []),
      ])
    );
    assert.equal(keys.size, 2);
    assert.isBelow(Buffer.compare(requireKey(keys, 1), requireKey(keys, 2)), 0);
  });

  it('insert into a missing table fails with ER_NO_SUCH_TABLE', async function () {
    assert.equal(
      await errorCode(conn, `INSERT INTO ${DB}.no_such_table (v) VALUES (1)`),
      'ER_NO_SUCH_TABLE'
    );
  });

  it('strict-mode insert omitting a NOT NULL column without default fails with ER_NO_DEFAULT_FOR_FIELD', async function () {
    const strict = DynamoSQL.createConnection({ namespace }) as Session;
    try {
      await runQuery(strict, `SET SESSION sql_mode = 'STRICT_TRANS_TABLES'`);
      await runQuery(
        strict,
        `CREATE TABLE ${DB}.nn (a INT NOT NULL, b INT) ENGINE=mvcc`
      );
      assert.equal(
        await errorCode(strict, `INSERT INTO ${DB}.nn (b) VALUES (1)`),
        'ER_NO_DEFAULT_FOR_FIELD'
      );
    } finally {
      strict.destroy();
    }
  });

  it('insert after DROP TABLE fails with ER_NO_SUCH_TABLE', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.dropped (v INT) ENGINE=mvcc`);
    await runQuery(conn, `INSERT INTO ${DB}.dropped (v) VALUES (1)`);
    await runQuery(conn, `DROP TABLE ${DB}.dropped`);
    assert.equal(
      await errorCode(conn, `INSERT INTO ${DB}.dropped (v) VALUES (2)`),
      'ER_NO_SUCH_TABLE'
    );
  });
});
