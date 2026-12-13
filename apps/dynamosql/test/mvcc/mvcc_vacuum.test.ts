import { assert } from 'chai';
import { randomUUID } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import {
  MVCC_TABLES,
  allocateId,
  encodePayload,
  readAttr,
} from '../../src/lib/engine/mvcc/storage';
import { escapeIdentifier, escapeValue } from '../../src/tools/dynamodb_helper';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';
import type { SchemaCatalog } from '@dynamodb/mvcc-types';

type CatalogTable = SchemaCatalog['databases'][number]['tables'][number];

const DB = 'mvcc_vacuum_suite';
const DOMAIN = '__dynamosql_default';
const STALE_AGE_SECONDS = 3600;
const RETRY_PATTERN = /retry|conflict|schema/i;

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

async function runRetrying(
  conn: Session,
  sql: string
): Promise<Record<string, unknown>[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runQuery(conn, sql);
    } catch (err) {
      if (
        !(err instanceof Error && RETRY_PATTERN.test(err.message)) ||
        attempt >= 20
      ) {
        throw err;
      }
    }
  }
}

function num(item: ItemRecord | undefined, name: string): number {
  return readAttr(item, name, name, 'N');
}

function requireRow(rows: ItemRecord[], what: string): ItemRecord {
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`no row for ${what}`);
  }
  return row;
}

function ids(rows: Record<string, unknown>[]): number[] {
  return rows.map((row) => Number(row.id)).sort((a, b) => a - b);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

describe('mvcc vacuum', function () {
  this.timeout(120000);
  const namespace = testNamespace();
  const dynamo = createDynamoDB({ namespace, region: process.env.AWS_REGION });
  let conn: Session;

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

  async function highestTxId(): Promise<number> {
    return num(await stateRow(), 'highest_committed_tx_id');
  }

  async function floorTxId(): Promise<number> {
    return num(await stateRow(), 'none_uncommitted_below_tx_id');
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

  async function tableDef(name: string): Promise<CatalogTable> {
    const schemaId = num(await stateRow(), 'schema_id');
    const schema = requireRow(
      await dynamo.queryQL({
        sql: `SELECT * FROM "__mvcc_schema" WHERE tx_domain = '${DOMAIN}' AND schema_id = ${schemaId}`,
        consistent: true,
        limit: 1,
      }),
      `schema ${schemaId}`
    );
    const catalog = JSON.parse(
      zstdDecompressSync(
        readAttr(schema, 'schema', 'payload_zstd', 'B')
      ).toString('utf8')
    ) as SchemaCatalog;
    const table = catalog.databases
      .find((d) => d.name === DB)
      ?.tables.find((t) => t.name === name);
    if (table === undefined) {
      throw new Error(`catalog has no table ${DB}.${name}`);
    }
    return table;
  }

  function dynamoName(table: CatalogTable, column: string): string {
    const found = table.columns.find((c) => c.column_name === column);
    if (found === undefined) {
      throw new Error(`table ${table.name} has no column ${column}`);
    }
    return found.dynamodb_name;
  }

  async function physicalItems(table: CatalogTable): Promise<ItemRecord[]> {
    const names = [
      `_${table.dynamodb_table}`,
      ...table.indexes.flatMap((i) =>
        'dynamodb_table' in i ? [`_${i.dynamodb_table}`] : []
      ),
    ];
    const lists = await Promise.all(
      names.map((name) =>
        dynamo.queryQL({ sql: `SELECT * FROM "${name}"`, consistent: true })
      )
    );
    return lists.flat();
  }

  async function dataItems(table: CatalogTable): Promise<ItemRecord[]> {
    return dynamo.queryQL({
      sql: `SELECT * FROM "_${table.dynamodb_table}"`,
      consistent: true,
    });
  }

  async function putItem(table: string, item: ItemRecord): Promise<void> {
    await dynamo.transactionQL({
      list: [
        {
          sql: `INSERT INTO ${escapeIdentifier(table)} VALUE {${Object.keys(
            item
          )
            .map((name) => `${escapeValue(name)}: ?`)
            .join(', ')}}`,
          bound: Object.values(item),
        },
      ],
    });
  }

  async function putLease(key: string, head: number, expiresAt: number) {
    await putItem('__mvcc_reader_lease', {
      tx_domain: { S: DOMAIN },
      lease_key: { S: key },
      head_tx_id: { N: String(head) },
      expires_at: { N: String(expiresAt) },
    });
  }

  async function deleteLease(key: string): Promise<void> {
    await dynamo.transactionQL({
      list: [
        {
          sql: `DELETE FROM "__mvcc_reader_lease" WHERE tx_domain = ${escapeValue(DOMAIN)} AND lease_key = ${escapeValue(key)}`,
        },
      ],
    });
  }

  async function leaseExists(key: string): Promise<boolean> {
    const rows = await dynamo.queryQL({
      sql: `SELECT * FROM "__mvcc_reader_lease" WHERE tx_domain = '${DOMAIN}' AND lease_key = '${key}'`,
      consistent: true,
      limit: 1,
    });
    return rows.length > 0;
  }

  async function allocateFreshTx(
    lastAlive: number,
    parent: number,
    schemaId: number
  ): Promise<number> {
    return allocateId(
      { dynamodb: dynamo, session: conn },
      MVCC_TABLES.transaction,
      'tx_id',
      (id) => ({
        tx_domain: { S: DOMAIN },
        tx_id: { N: String(id) },
        tx_uuid: { S: randomUUID() },
        last_alive: { N: String(lastAlive) },
        parent_tx_id: { N: String(parent) },
        schema_id: { N: String(schemaId) },
        payload_zstd: { B: encodePayload({ overflow: false, changes: [] }) },
      })
    );
  }

  async function optimize(table: string): Promise<Record<string, unknown>[]> {
    return runQuery(conn, `OPTIMIZE TABLE ${DB}.${table}`);
  }

  async function settleAbandonedTransactions(): Promise<void> {
    const rows = await dynamo.queryQL({
      sql: `SELECT tx_id, last_alive FROM "__mvcc_transaction" WHERE tx_domain = '${DOMAIN}' AND invalidated IS MISSING`,
      consistent: true,
    });
    const staleAt = nowSeconds() - STALE_AGE_SECONDS;
    for (const row of rows) {
      if (num(row, 'last_alive') <= staleAt) {
        continue;
      }
      await dynamo.transactionQL({
        list: [
          {
            sql: `UPDATE "__mvcc_transaction" SET last_alive = ${staleAt} WHERE tx_domain = ${escapeValue(DOMAIN)} AND tx_id = ${num(row, 'tx_id')} AND invalidated IS MISSING`,
          },
        ],
      });
    }
    await runQuery(conn, `DROP TABLE IF EXISTS ${DB}.v_settle`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.v_settle (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    await optimize('v_settle');
  }

  it('OPTIMIZE after insert, delete, and reinsert cycles removes superseded versions and keeps visible rows', async function () {
    await settleAbandonedTransactions();
    await runQuery(conn, `DROP TABLE IF EXISTS ${DB}.v_cycle`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.v_cycle (id INT PRIMARY KEY, u INT, k INT, UNIQUE KEY uk (u), KEY ik (k)) ENGINE=mvcc`
    );
    const table = await tableDef('v_cycle');
    const idCol = dynamoName(table, 'id');
    const uCol = dynamoName(table, 'u');

    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (1, 10, 5)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_cycle WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (1, 10, 5)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_cycle WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (1, 10, 5)`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (2, 20, 5)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_cycle WHERE id = 2`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (3, 30, 5)`);

    async function visible() {
      return {
        all: ids(await runQuery(conn, `SELECT id FROM ${DB}.v_cycle`)),
        byPk: ids(
          await runQuery(conn, `SELECT id FROM ${DB}.v_cycle WHERE id = 1`)
        ),
        byUnique: ids(
          await runQuery(conn, `SELECT id FROM ${DB}.v_cycle WHERE u = 10`)
        ),
        byIndex: ids(
          await runQuery(conn, `SELECT id FROM ${DB}.v_cycle WHERE k = 5`)
        ),
      };
    }
    const before = await visible();
    const physicalBefore = await physicalItems(table);
    const idOneBefore = physicalBefore.filter(
      (r) => r[idCol]?.N === '1'
    ).length;
    const floorBefore = await floorTxId();

    const result = await optimize('v_cycle');
    assert.deepEqual(result, [
      {
        Table: `${DB}.v_cycle`,
        Op: 'optimize',
        Msg_type: 'status',
        Msg_text: 'OK',
      },
    ]);

    const floorAfter = await floorTxId();
    assert.isAbove(floorAfter, floorBefore);
    assert.isAtMost(floorAfter, await highestTxId());

    const physicalAfter = await physicalItems(table);
    assert.isBelow(
      physicalAfter.filter((r) => r[idCol]?.N === '1').length,
      idOneBefore
    );
    assert.equal(physicalAfter.filter((r) => r[idCol]?.N === '2').length, 0);
    assert.equal(physicalAfter.filter((r) => r[uCol]?.N === '20').length, 0);

    assert.deepEqual(await visible(), before);
    assert.deepEqual(before.all, [1, 3]);
  });

  it('running OPTIMIZE twice leaves the physical items and the floor unchanged', async function () {
    await runQuery(conn, `DROP TABLE IF EXISTS ${DB}.v_idem`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.v_idem (id INT PRIMARY KEY, v INT, KEY iv (v)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.v_idem VALUES (1, 1)`);
    await runQuery(conn, `INSERT INTO ${DB}.v_idem VALUES (2, 2)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_idem WHERE id = 2`);
    await runQuery(conn, `INSERT INTO ${DB}.v_idem VALUES (3, 3)`);
    const table = await tableDef('v_idem');

    await optimize('v_idem');
    async function snapshot() {
      return {
        floor: await floorTxId(),
        items: (await physicalItems(table))
          .map((r) => JSON.stringify(r))
          .sort(),
      };
    }
    const first = await snapshot();

    const second = await optimize('v_idem');
    assert.equal(second[0]?.Msg_text, 'OK');
    assert.deepEqual(await snapshot(), first);
  });

  it('a reader lease keeps the version visible at its head and caps the floor at the next commit', async function () {
    await settleAbandonedTransactions();
    await runQuery(conn, `DROP TABLE IF EXISTS ${DB}.v_lease`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.v_lease (id INT PRIMARY KEY, v INT) ENGINE=mvcc`
    );
    const table = await tableDef('v_lease');
    const idCol = dynamoName(table, 'id');

    await runQuery(conn, `INSERT INTO ${DB}.v_lease VALUES (1, 1)`);
    const leased = await headTxId();
    await runQuery(conn, `DELETE FROM ${DB}.v_lease WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_lease VALUES (1, 2)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_lease WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_lease VALUES (1, 3)`);

    const [nextRow] = await dynamo.queryQL({
      sql: `SELECT * FROM "__mvcc_transaction" WHERE tx_domain = '${DOMAIN}' AND tx_id > ${leased} ORDER BY tx_id ASC`,
      consistent: true,
      limit: 1,
    });
    const child = num(nextRow, 'tx_id');

    const leaseKey = randomUUID();
    await putLease(leaseKey, leased, nowSeconds() + 600);
    async function leasedVersions() {
      return (await dataItems(table)).filter(
        (r) => r[idCol]?.N === '1' && num(r, 'TX_ID') === leased
      ).length;
    }

    try {
      await optimize('v_lease');
      assert.isAtMost(await floorTxId(), child);
      assert.equal(await leasedVersions(), 1);

      await deleteLease(leaseKey);
      await optimize('v_lease');
      assert.equal(await leasedVersions(), 0);
    } finally {
      await deleteLease(leaseKey);
    }
  });

  it('an expired reader lease is deleted by OPTIMIZE', async function () {
    const leaseKey = randomUUID();
    await putLease(leaseKey, 0, nowSeconds() - 100);

    await optimize('v_lease');
    assert.isFalse(await leaseExists(leaseKey));
  });

  it('an uncommitted transaction with a stale heartbeat is fenced and its orphan row is removed', async function () {
    await settleAbandonedTransactions();
    await runQuery(conn, `DROP TABLE IF EXISTS ${DB}.v_stale`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.v_stale (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.v_stale VALUES (1, 'a')`);
    const table = await tableDef('v_stale');
    const vCol = dynamoName(table, 'v');
    const dataTable = `_${table.dynamodb_table}`;
    const parent = await headTxId();
    const schemaId = num(await stateRow(), 'schema_id');

    const staleTx = await allocateFreshTx(
      nowSeconds() - STALE_AGE_SECONDS,
      parent,
      schemaId
    );
    const [live] = (await dataItems(table)).filter(
      (r) => num(r, 'TX_ID') === parent
    );
    if (live === undefined) {
      throw new Error('no live row at head');
    }
    await putItem(dataTable, {
      ...live,
      TX_ID: { N: String(staleTx) },
      [vCol]: { S: 'orphan' },
    });

    for (let i = 0; (await highestTxId()) <= staleTx; i++) {
      await runQuery(
        conn,
        `INSERT INTO ${DB}.v_stale VALUES (${100 + i}, 'c')`
      );
    }

    await optimize('v_stale');

    assert.equal((await txRecord(staleTx)).invalidated?.BOOL, true);
    assert.equal(
      (await dataItems(table)).filter((r) => num(r, 'TX_ID') === staleTx)
        .length,
      0
    );
    assert.isAbove(await floorTxId(), staleTx);
  });

  it('a fresh uncommitted transaction is not fenced or cleaned, and it holds the floor at or below its id', async function () {
    await runQuery(conn, `INSERT INTO ${DB}.v_stale VALUES (5000, 'x')`);
    const table = await tableDef('v_stale');
    const vCol = dynamoName(table, 'v');
    const dataTable = `_${table.dynamodb_table}`;
    const parent = await headTxId();
    const schemaId = num(await stateRow(), 'schema_id');

    const freshTx = await allocateFreshTx(nowSeconds(), parent, schemaId);
    const [seed] = (await dataItems(table)).filter(
      (r) => num(r, 'TX_ID') === parent
    );
    if (seed === undefined) {
      throw new Error('no live row at head');
    }
    await putItem(dataTable, {
      ...seed,
      TX_ID: { N: String(freshTx) },
      [vCol]: { S: 'fresh-orphan' },
    });

    for (let i = 0; (await highestTxId()) <= freshTx; i++) {
      await runQuery(
        conn,
        `INSERT INTO ${DB}.v_stale VALUES (${10000 + i}, 'd')`
      );
    }

    await optimize('v_stale');

    assert.isUndefined((await txRecord(freshTx)).invalidated?.BOOL);
    assert.equal(
      (await dataItems(table)).filter((r) => num(r, 'TX_ID') === freshTx)
        .length,
      1
    );
    assert.isAtMost(await floorTxId(), freshTx);

    await dynamo.transactionQL({
      list: [
        {
          sql: `UPDATE "__mvcc_transaction" SET last_alive = ${nowSeconds() - STALE_AGE_SECONDS} WHERE tx_domain = ${escapeValue(DOMAIN)} AND tx_id = ${freshTx}`,
        },
      ],
    });
    await optimize('v_stale');
    assert.equal((await txRecord(freshTx)).invalidated?.BOOL, true);
  });

  it('concurrent OPTIMIZE calls with inserts, deletes, and reads leave the visible rows equal to the committed model', async function () {
    await runQuery(conn, `DROP TABLE IF EXISTS ${DB}.v_conc`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.v_conc (id INT PRIMARY KEY, n INT, KEY kn (n)) ENGINE=mvcc`
    );

    async function withConnection<T>(
      run: (c: Session) => Promise<T>
    ): Promise<T> {
      const connection = DynamoSQL.createConnection({ namespace }) as Session;
      try {
        return await run(connection);
      } finally {
        connection.destroy();
      }
    }

    const lowWriter = withConnection(async (c) => {
      for (let id = 1; id <= 20; id++) {
        await runRetrying(
          c,
          `INSERT INTO ${DB}.v_conc VALUES (${id}, ${id * 10})`
        );
      }
    });
    const highWriter = withConnection(async (c) => {
      for (let id = 21; id <= 40; id++) {
        await runRetrying(
          c,
          `INSERT INTO ${DB}.v_conc VALUES (${id}, ${id * 10})`
        );
      }
      for (let id = 22; id <= 40; id += 2) {
        await runRetrying(c, `DELETE FROM ${DB}.v_conc WHERE id = ${id}`);
      }
    });
    const reader = withConnection(async (c) => {
      for (let i = 0; i < 10; i++) {
        await runRetrying(c, `SELECT id FROM ${DB}.v_conc WHERE n = 50`);
        await runRetrying(c, `SELECT id FROM ${DB}.v_conc`);
      }
    });
    function optimizer() {
      return withConnection(async (c) => {
        for (let i = 0; i < 3; i++) {
          await runRetrying(c, `OPTIMIZE TABLE ${DB}.v_conc`);
        }
      });
    }

    await Promise.all([
      lowWriter,
      highWriter,
      reader,
      optimizer(),
      optimizer(),
    ]);

    const model: number[] = [];
    for (let id = 1; id <= 40; id++) {
      const deleted = id >= 22 && id % 2 === 0;
      if (!deleted) {
        model.push(id);
      }
    }
    assert.deepEqual(
      ids(await runQuery(conn, `SELECT id FROM ${DB}.v_conc`)),
      model
    );
  });

  it('OPTIMIZE on a table that does not exist returns the MySQL error rows', async function () {
    assert.deepEqual(await optimize('v_missing'), [
      {
        Table: `${DB}.v_missing`,
        Op: 'optimize',
        Msg_type: 'Error',
        Msg_text: `Table '${DB}.v_missing' doesn't exist`,
      },
      {
        Table: `${DB}.v_missing`,
        Op: 'optimize',
        Msg_type: 'status',
        Msg_text: 'Operation failed',
      },
    ]);
  });
});
